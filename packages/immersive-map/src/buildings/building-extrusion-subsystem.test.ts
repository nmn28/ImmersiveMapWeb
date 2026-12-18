// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The buildings' subsystem over real building tiles and a device that draws
// nothing: what stands, what lies flat, what casts and what the models leave
// out, from zoom 13 on.

import { beforeAll, describe, expect, test } from "vitest";
import type { ExtrusionSettings } from "../configuration/scene-settings.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { DrawParameters } from "../render/core/draw-parameters.ts";
import { SceneModelFrameState } from "../render/core/scene-model-frame-state.ts";
import type { FrameContext } from "../render/frame-engine.ts";
import type { VersionedTileStore } from "../tile/loading/versioned/versioned-tile-store.ts";
import type { VisibleTile } from "../tile/placement/place-tile.ts";
import { StandingPipelines } from "../tile/pipelines/standing-pipelines.ts";
import type { StandingFrame, StandingFrameState } from "../tile/subsystems/standing-frame.ts";
import { type Tile, tileKey } from "../tile/tile.ts";
import { daySettings } from "../testing/day-settings.ts";
import { makeTestParser, prepareBuildings, type TestBuilding } from "../testing/building-tiles.ts";
import { makeFakeDevice, makeFakePass } from "../testing/fake-gpu.ts";
import type { TileParser } from "../wasm/worker_wasm/worker_wasm.js";
import { BuildingExtrusionSubsystem } from "./building-extrusion-subsystem.ts";
import { BuildingTile } from "./building-tile.ts";

let parser: TileParser;
beforeAll(async () => {
  parser = await makeTestParser();
});

const buildings: TestBuilding[] = [
  { id: 41, at: [600, 600], side: 400, height: 90, model: "tower" },
  { id: 42, at: [2600, 2600], side: 300, height: 12 },
];
const tile13: Tile = { z: 13, x: 5353, y: 3502 };
const tile14: Tile = { z: 14, x: 10706, y: 7004 };
const tile15: Tile = { z: 15, x: 21412, y: 14008 };
const lookingAt = (tile: Tile): VisibleTile[] => [{ tile, worldWrap: 0 }];

function makeScene(tiles: readonly Tile[], options: Partial<ExtrusionSettings> = {}) {
  const { device, buffers } = makeFakeDevice();
  const loaded = new Map(tiles.map((tile) => [tileKey(tile), BuildingTile.make(device, tile, prepareBuildings(parser, tile, buildings))!]));
  const store = {
    contents: (wanted: readonly Tile[]) => ({
      ready: wanted.flatMap((tile) => loaded.get(tileKey(tile)) ?? []),
      pending: wanted.filter((tile) => !loaded.has(tileKey(tile))),
    }),
    heldContents: (tile: Tile) => loaded.get(tileKey(tile)),
    drawableTiles: () => [...loaded.values()].map((t) => t.tile),
    isKnownEmpty: () => false,
  } as unknown as VersionedTileStore<BuildingTile>;
  const pipelines = new StandingPipelines({ device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 1 }, device.createBindGroupLayout({ entries: [] }));
  const models = new SceneModelFrameState();
  let extrusion: ExtrusionSettings = { ...daySettings.data.scene.extrusion, ...options };
  let source: VersionedTileStore<BuildingTile> | undefined = store;
  let state!: StandingFrameState;
  const frame = { bindGroup: () => ({}), shadows: { frameState: undefined } } as unknown as StandingFrame;
  const subsystem = new BuildingExtrusionSubsystem(device, pipelines, frame, () => extrusion, () => state, () => source, models);
  const context = { planningZoom: 0, drawParameters: new DrawParameters(device, "test") } as unknown as FrameContext;
  return {
    subsystem,
    models,
    buffers,
    loaded,
    removeSource: () => void (source = undefined),
    change: (next: Partial<ExtrusionSettings>) => void (extrusion = { ...extrusion, ...next }),
    /** One frame looking at `visibleTiles`. */
    update(visibleTiles: VisibleTile[], planningZoom: number, timeSeconds: number): void {
      // A camera that sees the whole of the tiles from straight above.
      const { tile } = visibleTiles[0]!;
      const [x, y, size] = ImmersiveMapProjection.flatTileOriginAndSize(tile.x, tile.y, tile.z, 0, [0, 0], 1);
      const projectionView = new Float64Array([1 / size, 0, 0, 0, 0, 1 / size, 0, 0, 0, 0, 0, 0, -(x + size / 2) / size, -(y + size / 2) / size, 0.5, 1]);
      state = { visibleTiles, centerWorldMercator: [0.6, 0.3], groundPlacements: [], treePlacements: [], renderSurfaceMode: "flat", flatRenderState: { pan: [0, 0], renderMapSize: 1 }, timeSeconds, projectionView };
      subsystem.update({ ...context, planningZoom });
    },
    draw() {
      const { pass, draws } = makeFakePass();
      const encoder = { beginComputePass: () => ({ setPipeline: () => undefined, setBindGroup: () => undefined, dispatchWorkgroups: () => undefined, end: () => undefined }) };
      subsystem.prepareGPU(context, encoder as unknown as GPUCommandEncoder);
      subsystem.encode("buildingExtrusion", pass, context);
      return draws;
    },
  };
}

describe("BuildingExtrusionSubsystem", () => {
  test.each([
    [13, tile13],
    [14, tile14],
    [15.5, tile15],
  ] as const)("at zoom %d the buildings stand and cast, and go with their shadow in the frame their model draws", (zoom, tile) => {
    const scene = makeScene([tile]);
    scene.update(lookingAt(tile), zoom, 0);
    const whole = scene.draw();
    expect(whole).toHaveLength(1);
    expect(scene.subsystem.standing.map((s) => s.placeIn)).toEqual(lookingAt(tile));
    const [caster] = scene.subsystem.casters;
    expect(caster).toMatchObject({ resident: scene.loaded.get(tileKey(tile)), riseStep: 1 });

    scene.update(lookingAt(tile), zoom, 1);
    // The model tiles update after the buildings, in the same frame.
    scene.models.drawnModelIDs = new Set(["tower"]);
    expect(scene.subsystem.casters[0]!.resident, "another caster").not.toBe(caster!.resident);
    const without = scene.draw();
    expect(without).toHaveLength(1);
    expect(without[0]!.indexCount).toBeLessThan(whole[0]!.indexCount);

    scene.update(lookingAt(tile), zoom, 2);
    scene.models.drawnModelIDs = new Set();
    expect(scene.subsystem.casters[0]!.resident).toBe(caster!.resident);
    expect(scene.draw()[0]!.indexCount, "the model gone, the building is back").toBe(whole[0]!.indexCount);
  });

  test("short of the setting's zoom they lie flat and cast nothing", () => {
    const scene = makeScene([tile14], { buildingsMinimumZoom: 15, riseSeconds: 0.6 });
    scene.update(lookingAt(tile14), 14.5, 0);
    expect(scene.draw()).toHaveLength(1);
    expect(scene.subsystem.casters).toEqual([]);
    expect(scene.subsystem.standing).toEqual([]);
    expect(scene.subsystem.isRising).toBe(false);
    const { z, x, y } = tile14;
    expect(scene.subsystem.roofs.roofOfLabel(41n, z, x, y, 800 / 4096, 800 / 4096), "a label on a flat building is on the ground").toBe(0);
  });

  test("a rise takes its seconds, and the labels' signature follows it", () => {
    const scene = makeScene([tile14], { buildingsMinimumZoom: 14, riseSeconds: 0.6 });
    scene.update(lookingAt(tile14), 13.9, 0);
    scene.update(lookingAt(tile14), 14, 1);
    expect(scene.subsystem.isRising).toBe(true);
    expect(scene.subsystem.casters[0]!.riseStep).toBe(0);
    const ground = scene.subsystem.roofsSignature;
    scene.update(lookingAt(tile14), 14, 1.3);
    expect(scene.subsystem.casters[0]!.riseStep).toBeGreaterThan(0);
    expect(scene.subsystem.roofsSignature).not.toBe(ground);
    scene.update(lookingAt(tile14), 14, 1.7);
    expect(scene.subsystem.isRising).toBe(false);
    expect(scene.subsystem.casters[0]!.riseStep).toBe(1);
  });

  test("a rise of no time stands them up at once and asks for no more frames", () => {
    const scene = makeScene([tile14], { buildingsMinimumZoom: 14, riseSeconds: 0 });
    scene.update(lookingAt(tile14), 13.9, 0);
    scene.update(lookingAt(tile14), 14, 1);
    expect(scene.subsystem.isRising).toBe(false);
    expect(scene.subsystem.casters[0]!.riseStep).toBe(1);
  });

  test("the tile of another zoom stands at its height until the wanted one is in", () => {
    const scene = makeScene([tile14], { riseSeconds: 0.6 });
    scene.update(lookingAt(tile14), 14.9, 0);
    scene.update(lookingAt(tile15), 15, 1);
    expect(scene.subsystem.pendingCount).toBe(1);
    expect(scene.subsystem.standing.map((s) => s.placeIn.tile)).toEqual([tile14]);
    expect(scene.subsystem.casters[0]!.riseStep).toBe(1);
  });

  test("a map without a source of buildings draws none", () => {
    const scene = makeScene([tile14]);
    scene.update(lookingAt(tile14), 14, 0);
    scene.removeSource();
    scene.update(lookingAt(tile14), 14, 1);
    expect(scene.draw()).toEqual([]);
    expect(scene.subsystem.casters).toEqual([]);
    expect(scene.subsystem.tileCount).toBe(0);
  });
});
