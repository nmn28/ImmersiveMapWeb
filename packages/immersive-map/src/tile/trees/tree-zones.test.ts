// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The trees by the land: the kinds a tile stands, and what a frame draws of
// them (the Swift `TreeZonesTests` and `TreeRenderSubsystemTests`).

import { describe, expect, test } from "vitest";
import zonesDataURL from "../../../assets/tree_zones.imtz?url&inline";
import acaciaDataURL from "../../../assets/tree_acacia.immtree?url&inline";
import broadleafDataURL from "../../../assets/tree_broadleaf.immtree?url&inline";
import coniferDataURL from "../../../assets/tree_conifer.immtree?url&inline";
import palmDataURL from "../../../assets/tree_palm.immtree?url&inline";
import umbrellaPineDataURL from "../../../assets/tree_umbrella_pine.immtree?url&inline";
import { ImmersiveMapProjection } from "../../geo/immersive-map-projection.ts";
import type { FrameContext } from "../../render/frame-engine.ts";
import { themeTreePalette, type TreeKind, treeKinds } from "../../style/theme.ts";
import { daySettings } from "../../testing/day-settings.ts";
import { makeFakeDevice, makeFakePass } from "../../testing/fake-gpu.ts";
import type { PlaceTile } from "../placement/place-tile.ts";
import type { FlatResidentTile } from "../drawers/flat-map-surface-drawer.ts";
import { StandingPipelines, TREE_TILE_SLOT_BYTES, TreeTileUniformLayout } from "../pipelines/standing-pipelines.ts";
import type { StandingFrame, StandingFrameState } from "../subsystems/standing-frame.ts";
import { TreeSubsystem } from "../subsystems/tree-subsystem.ts";
import { quartersAll } from "../tile-quarters.ts";
import type { Tile } from "../tile.ts";
import { arenaSlots, type GpuTile } from "../store/tile-gpu.ts";
import { TreeModelContents } from "./tree-model.ts";
import type { TreeModelMesh, TreeModelStore } from "./tree-model-store.ts";
import { treeStands, TreeZones } from "./tree-zones.ts";

const bytesOf = (dataURL: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(dataURL.slice(dataURL.indexOf(",") + 1)), (c) => c.charCodeAt(0));
const models: Record<TreeKind, Uint8Array<ArrayBuffer>> = {
  broadleaf: bytesOf(broadleafDataURL),
  palm: bytesOf(palmDataURL),
  conifer: bytesOf(coniferDataURL),
  umbrellaPine: bytesOf(umbrellaPineDataURL),
  acacia: bytesOf(acaciaDataURL),
};
const zones = TreeZones.read(bytesOf(zonesDataURL))!;

/** The tile of zoom 14 over a place. */
function tileAt(latitude: number, longitude: number): Tile {
  const r = (latitude * Math.PI) / 180;
  return { z: 14, x: Math.floor(((longitude + 180) / 360) * 2 ** 14), y: Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * 2 ** 14) };
}

/** The first tile eastwards along the latitudes that two kinds share. */
const shared = ((): Tile => {
  for (let latitude = -20; latitude <= 20; latitude += 2) {
    for (let longitude = -180; longitude < 180; longitude += 1) {
      const tile = tileAt(latitude, longitude);
      if (zones.stands(tile).length === 2) return tile;
    }
  }
  throw new Error("no tile is shared");
})();
const moscow = tileAt(55.75, 37.6);

describe("TreeZones", () => {
  test("a tile's kind is its land's", () => {
    const kinds = (latitude: number, longitude: number) => treeStands(zones, tileAt(latitude, longitude)).map((s) => s.kind);
    expect(kinds(66, 27), "the taiga of Finland").toEqual(["conifer"]);
    expect(kinds(41.9, 12.5), "Rome").toEqual(["umbrellaPine"]);
    expect(treeStands(zones, shared).map((s) => s.share), "two kinds take a side each").toEqual([1, 2]);
  });

  test("without a table every tile stands the broadleaf, and bytes that are none are refused", () => {
    expect(treeStands(undefined, shared)).toEqual([{ kind: "broadleaf", share: 0 }]);
    expect(TreeZones.read(new Uint8Array([1, 2, 3]))).toBeUndefined();
  });
});

const textRunCounts = { glyphRunCount: 0, poiIconRunCount: 0, routeShieldRunCount: 0 };

/** A map tile with `count` trees and nothing else. */
function treeTile(device: GPUDevice, count: number): GpuTile {
  const slots = arenaSlots(textRunCounts);
  const spans = slots.map(({ kind }) => (kind === "treeInstances" ? { byteOffset: 0, byteCount: count * 16, elementCount: count, indexWidth: 4 } : { byteOffset: 0, byteCount: 0, elementCount: 0, indexWidth: 4 }));
  return { buffer: device.createBuffer({ label: "arena", size: count * 16, usage: 0 }), treeBytes: new Uint8Array(count * 16), meta: { spans, textRunCounts, treeQuarterStarts: [] } } as unknown as GpuTile;
}

function drawTrees(tile: Tile, options: { landed?: readonly TreeKind[]; zoom?: number; isEnabled?: boolean } = {}) {
  const { landed = treeKinds, zoom = 17, isEnabled = true } = options;
  const { device, writes } = makeFakeDevice();
  const meshes = new Map<TreeKind, TreeModelMesh>(landed.map((kind) => [kind, { contents: TreeModelContents.read(models[kind].slice().buffer), buffer: device.createBuffer({ label: kind, size: 4, usage: 0 }) }]));
  const pipelines = new StandingPipelines({ device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 4 }, device.createBindGroupLayout({ entries: [] }));
  const placement = { placeIn: { tile, worldWrap: 0 }, resident: { tile, gpu: treeTile(device, 40) }, quarters: quartersAll } as unknown as PlaceTile<FlatResidentTile>;
  const [x, y, size] = ImmersiveMapProjection.flatTileOriginAndSize(tile.x, tile.y, tile.z, 0, [0, 0], 1);
  const projectionView = new Float64Array([1 / size, 0, 0, 0, 0, 1 / size, 0, 0, 0, 0, 0, 0, -(x + size / 2) / size, -(y + size / 2) / size, 0.5, 1]);
  const state: StandingFrameState = { visibleTiles: [], centerWorldMercator: [0.5, 0.5], groundPlacements: [], treePlacements: [placement], renderSurfaceMode: "flat", flatRenderState: { pan: [0, 0], renderMapSize: 1 }, timeSeconds: 0, projectionView };
  const theme = daySettings.data.mapStyle.theme;
  const frame = { bindGroup: () => ({}), treeFrameBuffer: { label: "frame" } } as unknown as StandingFrame;
  const trees = new TreeSubsystem(
    device,
    pipelines,
    frame,
    { meshes, zones } as unknown as TreeModelStore,
    () => ({ ...daySettings.data.scene.trees, isEnabled }),
    () => 0,
    () => daySettings.data.scene.light,
    (kind) => themeTreePalette(theme, kind),
    () => state,
    { sources: () => new Uint32Array(0), treesOffBuildings: () => undefined } as unknown as ConstructorParameters<typeof TreeSubsystem>[9],
  );
  const context = { planningZoom: zoom } as unknown as FrameContext;
  trees.update(context);
  trees.prepareGPU();
  const passes = (["buildingExtrusion", "groundShadowMask", "flatMapRoads"] as const).map((layer) => {
    const { pass, draws } = makeFakePass();
    trees.encode(layer, pass);
    return draws;
  });
  const uniforms = writes.find((w) => w.buffer.label === "tree tiles")?.data;
  return { world: passes[0]!, shadows: passes[1]!, roads: passes[2]!, uniforms, meshes };
}

describe("TreeSubsystem", () => {
  test("a tile of one kind draws its trees once, of that kind's model", () => {
    const [stand] = zones.stands(moscow);
    const { world } = drawTrees(moscow);
    expect(world).toHaveLength(1);
    expect(world[0]).toMatchObject({ pipeline: "trees", instanceCount: 40, dynamicOffset: 0 });
    expect(world[0]!.indexBuffer.label).toBe(stand!.kind);
  });

  test("a shared tile draws twice, each kind from a slot of its own", () => {
    const { world, uniforms, meshes } = drawTrees(shared);
    expect(world.map((d) => d.dynamicOffset)).toEqual([0, TREE_TILE_SLOT_BYTES]);
    const kinds = world.map((d) => d.indexBuffer.label as TreeKind);
    expect(new Set(kinds)).toEqual(new Set(zones.stands(shared).map((s) => s.kind)));
    const shares = new Map(zones.stands(shared).map((s) => [s.kind, s.share]));
    const view = new DataView(uniforms!);
    const L = TreeTileUniformLayout;
    kinds.forEach((kind, i) => {
      const at = i * TREE_TILE_SLOT_BYTES;
      expect(view.getUint32(at + L.share, true)).toBe(shares.get(kind));
      expect(view.getFloat32(at + L.heightScale, true), "by its own model's height").toBeCloseTo(1 / meshes.get(kind)!.contents.heightMetres, 6);
    });
    const crown = (i: number) => [0, 4, 8].map((c) => view.getFloat32(i * TREE_TILE_SLOT_BYTES + L.crownColor + c, true));
    expect(crown(0), "in its own colours").not.toEqual(crown(1));
  });

  test("the shadows are the same models laid into the ground shadow mask, and nothing in the roads' layer", () => {
    const { world, shadows, roads } = drawTrees(shared);
    expect(shadows).toEqual(world.map((draw) => ({ ...draw, pipeline: "tree shadows" })));
    expect(roads).toEqual([]);
  });

  test("a kind whose model has not landed is not drawn, and the other is", () => {
    const [first, second] = zones.stands(shared);
    const { world } = drawTrees(shared, { landed: [second!.kind] });
    expect(world.map((d) => d.indexBuffer.label)).toEqual([second!.kind]);
    expect(drawTrees(moscow, { landed: [first!.kind === zones.stands(moscow)[0]!.kind ? second!.kind : first!.kind] }).world).toEqual([]);
  });

  test("under zoom 14 or switched off there are none", () => {
    expect(drawTrees(moscow, { zoom: 13.9 }).world).toEqual([]);
    expect(drawTrees(moscow, { isEnabled: false }).shadows).toEqual([]);
  });
});
