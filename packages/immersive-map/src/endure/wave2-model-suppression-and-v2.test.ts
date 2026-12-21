// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { describe, expect, test, vi } from "vitest";
import { RenderCamera } from "../camera/render-camera.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { mat4Invert } from "../math/mat4-invert.ts";
import { mat4TransformInto } from "../math/matrix.ts";
import type { FlatRenderState, ResolvedPresentationState } from "../presentation/resolved-presentation-state.ts";
import {
  archiveModelFootprintFromTileBounds,
  footprintContainsMercatorXY,
  footprintContainsMercatorXYZ,
  SceneModelFrameState,
} from "../render/core/scene-model-frame-state.ts";
import {
  buildModelTilePickableModels,
  extractProtomapsOsmId,
  parseModelIdOsmId,
} from "../scene-models/model-tiles/model-tile-mesh.ts";
import { modelTilePlacement } from "../scene-models/model-tiles/model-tile-placement.ts";
import type { DrawnModelTilePickEntry, ModelTilePickSnapshot } from "../scene-models/model-tiles/model-tile-render-subsystem.ts";
import type { ModelTileMeta } from "../scene-models/model-tiles/model-tile-worker-protocol.ts";
import { filterTreeInstancesAgainstFootprints } from "../tile/drawers/tree-instance-ranges.ts";
import { makePlaceTile } from "../tile/placement/place-tile.ts";
import { ArenaStride, arenaSlots, createGpuTile, type TileArenaMeta } from "../tile/store/tile-gpu.ts";
import { TreeSubsystem } from "../tile/subsystems/tree-subsystem.ts";
import { tileKey, type Tile } from "../tile/tile.ts";
import {
  ENDURE_BUILDING_VERTEX_FLOATS,
  ImmersiveMapEndureController,
  validateProceduralBuildingBuffer,
} from "./endure-controller.ts";
import { geoToFlatWorld } from "./endure-math.ts";
import { tileFromGeo, tileSizeMetres } from "./endure-relief-lifts.ts";
import type { EndureBuildingPickSpan, EndurePickResult } from "./endure-types.ts";
import { EndureWorldSubsystem, type EndureWorldFrameInput } from "./endure-world-subsystem.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** London Stadium (Queen Elizabeth Olympic Park, London) coordinates. */
const LONDON_STADIUM_LAT = 51.5387;
const LONDON_STADIUM_LNG = -0.0166;

function ensureWebGpuGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  if (g["GPUBufferUsage"] === undefined) {
    g["GPUBufferUsage"] = {
      MAP_READ: 0x0001,
      MAP_WRITE: 0x0002,
      COPY_SRC: 0x0004,
      COPY_DST: 0x0008,
      INDEX: 0x0010,
      VERTEX: 0x0020,
      UNIFORM: 0x0040,
      STORAGE: 0x0080,
      INDIRECT: 0x0100,
      QUERY_RESOLVE: 0x0200,
    };
  }
  if (g["GPUTextureUsage"] === undefined) {
    g["GPUTextureUsage"] = {
      COPY_SRC: 0x01,
      COPY_DST: 0x02,
      TEXTURE_BINDING: 0x04,
      STORAGE_BINDING: 0x08,
      RENDER_ATTACHMENT: 0x10,
    };
  }
  if (g["GPUShaderStage"] === undefined) {
    g["GPUShaderStage"] = { VERTEX: 0x1, FRAGMENT: 0x2, COMPUTE: 0x4 };
  }
  if (g["GPUColorWrite"] === undefined) {
    g["GPUColorWrite"] = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };
  }
}

function makeFakeDevice(): { readonly device: GPUDevice; readonly createdBuffers: GPUBuffer[] } {
  ensureWebGpuGlobals();
  const createdBuffers: GPUBuffer[] = [];
  const device = {
    createBuffer(desc: GPUBufferDescriptor): GPUBuffer {
      const backing = new ArrayBuffer(Math.max(4, desc.size));
      const buf = {
        label: desc.label ?? "",
        size: desc.size,
        usage: desc.usage,
        getMappedRange: (offset = 0, size = backing.byteLength - offset) => backing.slice(offset, offset + size),
        unmap: () => undefined,
        destroy: vi.fn(),
      } as unknown as GPUBuffer;
      createdBuffers.push(buf);
      return buf;
    },
    createTexture: (desc: GPUTextureDescriptor) =>
      ({
        label: desc.label ?? "",
        width: Array.isArray(desc.size) ? desc.size[0] : (desc.size as GPUExtent3DDict).width,
        height: Array.isArray(desc.size) ? (desc.size[1] ?? 1) : ((desc.size as GPUExtent3DDict).height ?? 1),
        createView: () => ({}) as GPUTextureView,
        destroy: vi.fn(),
      }) as unknown as GPUTexture,
    createSampler: () => ({}) as GPUSampler,
    createBindGroupLayout: () => ({}) as GPUBindGroupLayout,
    createBindGroup: () => ({}) as GPUBindGroup,
    createPipelineLayout: () => ({}) as GPUPipelineLayout,
    createShaderModule: () => ({}) as GPUShaderModule,
    createRenderPipeline: () => ({}) as GPURenderPipeline,
    createRenderPipelineAsync: async () => ({}) as GPURenderPipeline,
    createCommandEncoder: () =>
      ({
        beginRenderPass: () => ({
          setPipeline: () => undefined,
          setBindGroup: () => undefined,
          draw: () => undefined,
          end: () => undefined,
        }),
        finish: () => ({}) as GPUCommandBuffer,
      }) as unknown as GPUCommandEncoder,
    queue: {
      writeBuffer: () => undefined,
      writeTexture: () => undefined,
      copyExternalImageToTexture: () => undefined,
      submit: () => undefined,
    },
  } as unknown as GPUDevice;
  return { device, createdBuffers };
}

function makeCameraFrame(opts: {
  readonly focusLng: number;
  readonly focusLat: number;
  readonly zoom: number;
  readonly distanceMeters?: number;
  readonly pitchDeg?: number;
  readonly cssWidth?: number;
  readonly cssHeight?: number;
}): {
  readonly camera: RenderCamera;
  readonly flatRenderState: FlatRenderState;
  readonly centerWorldMercator: readonly [number, number];
  readonly cssWidth: number;
  readonly cssHeight: number;
} {
  const cssWidth = opts.cssWidth ?? 800;
  const cssHeight = opts.cssHeight ?? 600;
  const renderMapSize = 256 * 2 ** opts.zoom;
  const [centerX, centerY] = ImmersiveMapProjection.worldMercator(opts.focusLat * DEG2RAD, opts.focusLng * DEG2RAD);
  const pan: [number, number] = [...ImmersiveMapProjection.flatPan([centerX, centerY])];
  const flatRenderState: FlatRenderState = {
    pan,
    renderMapSize,
  };
  const focus = geoToFlatWorld(opts.focusLng, opts.focusLat, pan, renderMapSize);
  const pitchRad = ((opts.pitchDeg ?? 35) * Math.PI) / 180;
  const distW = (opts.distanceMeters ?? 350) * focus.unitsPerMeter;
  const camera = new RenderCamera();
  camera.center = [focus.x, focus.y, 0];
  camera.eye = [focus.x, focus.y - Math.sin(pitchRad) * distW, Math.cos(pitchRad) * distW];
  camera.up = Math.abs(opts.pitchDeg ?? 35) < 1 ? [0, 1, 0] : [0, 0, 1];
  camera.recalculateProjection(cssWidth / cssHeight);
  return { camera, flatRenderState, centerWorldMercator: [centerX, centerY], cssWidth, cssHeight };
}

function makeFakePresentation(flatRenderState: FlatRenderState): ResolvedPresentationState {
  return {
    renderSurfaceMode: "flat",
    flatRenderState,
    globeRenderState: {
      globeUniform: { panX: 0, panY: 0, radius: 1, transition: 1 },
      radius: 1,
      center: [0, 0, 0],
    },
    presentationState: { mode: "flat", transition: 1 },
  } as unknown as ResolvedPresentationState;
}

function projectWorldToCss(
  wx: number,
  wy: number,
  wz: number,
  pv: Float64Array,
  cssWidth: number,
  cssHeight: number,
): { readonly x: number; readonly y: number } {
  const clip = [0, 0, 0, 0];
  mat4TransformInto(clip, pv, wx, wy, wz, 1);
  const w = clip[3]!;
  return {
    x: (clip[0]! / w * 0.5 + 0.5) * cssWidth,
    y: (0.5 - clip[1]! / w * 0.5) * cssHeight,
  };
}

function packTreeRecord(x: number, y: number, height: number, tag: number): Uint8Array {
  const buf = new ArrayBuffer(16);
  const view = new DataView(buf);
  view.setFloat32(0, x, true);
  view.setFloat32(4, y, true);
  view.setFloat32(8, height, true);
  view.setUint32(12, tag >>> 0, true);
  return new Uint8Array(buf);
}

function makeSimpleCubeMesh(halfExtentM = 4, heightM = 12): { readonly vertices: Float32Array; readonly indices: Uint32Array } {
  const h = halfExtentM;
  const verts = new Float32Array([
    -h, -h, 0, 0, 0, 1, 0, 0, 0,
    h, -h, 0, 0, 0, 1, 1, 0, 0,
    h, h, heightM, 0, 0, 1, 1, 1, 0,
    -h, h, heightM, 0, 0, 1, 0, 1, 0,
  ]);
  const indices = new Uint32Array([0, 1, 2, 0, 2, 3]);
  return { vertices: verts, indices };
}

function makeTreeGpuTile(device: GPUDevice, treeBytes: Uint8Array, count: number, quarterStarts: number[]): ReturnType<typeof createGpuTile> {
  const textRunCounts = { glyphRunCount: 0, poiIconRunCount: 0, routeShieldRunCount: 0 };
  const slots = arenaSlots(textRunCounts);
  const treeOffset = 256;
  const totalBytes = Math.max(512, Math.ceil((treeOffset + treeBytes.byteLength) / 256) * 256);
  const arena = new ArrayBuffer(totalBytes);
  new Uint8Array(arena, treeOffset, treeBytes.byteLength).set(treeBytes);

  const spans = slots.map((slot) =>
    slot.kind === "treeInstances"
      ? { byteOffset: treeOffset, byteCount: treeBytes.byteLength, elementCount: count }
      : { byteOffset: 0, byteCount: 0, elementCount: 0 },
  );
  const meta: TileArenaMeta = {
    kind: "arena",
    formatVersion: 1,
    spans,
    textRunCounts,
    groundStyleRuns: [],
    roadEdgeLineIndexStarts: [],
    treeQuarterStarts: quarterStarts,
    labels: {
      text: { glyphRunStyles: [], poiIconRunStyles: [], routeShieldRunStyles: [] },
      point: [],
      road: [],
      surface: [],
    } as unknown as TileArenaMeta["labels"],
  };
  return createGpuTile(device, {} as GPUBindGroupLayout, arena, meta);
}

describe("Wave 2: London Stadium tree/prop suppression, strict v2 building layout, and osmId parity", () => {
  test("filterTreeInstancesAgainstFootprints suppresses trees inside London Stadium and restores on unload", () => {
    const [nx, ny] = ImmersiveMapProjection.worldMercator(LONDON_STADIUM_LAT * DEG2RAD, LONDON_STADIUM_LNG * DEG2RAD);
    const z = 14;
    const scale = 2 ** z;
    const tx = Math.floor(nx * scale);
    const ty = Math.floor(ny * scale);
    const localX = (nx * scale - tx) * 4096;
    const localY = (1 - (ny * scale - ty)) * 4096;

    const fp = archiveModelFootprintFromTileBounds(
      z,
      tx,
      ty,
      [localX - 120, localY - 120, 0],
      [localX + 120, localY + 120, 180],
    );
    expect(fp).not.toBeNull();
    expect(footprintContainsMercatorXY(fp!, nx, ny)).toBe(true);
    expect(footprintContainsMercatorXYZ(fp!, nx, ny, 10)).toBe(true);
    expect(footprintContainsMercatorXYZ(fp!, nx, ny, fp!.maxZM + 50)).toBe(false);

    // 4 trees across 4 quarters: Q0 inside, Q1 outside east, Q2 inside center, Q3 outside north.
    const raw = new Uint8Array(4 * 16);
    raw.set(packTreeRecord(localX - 30, localY - 20, 20, 10), 0); // inside -> suppressed
    raw.set(packTreeRecord(localX + 150, localY, 20, 20), 16); // outside -> kept
    raw.set(packTreeRecord(localX, localY, 20, 30), 32); // inside -> suppressed
    raw.set(packTreeRecord(localX, localY + 150, 20, 40), 48); // outside -> kept
    const quarterStarts = [0, 1, 2, 3, 4];

    const filtered = filterTreeInstancesAgainstFootprints(z, tx, ty, raw, 4, quarterStarts, [fp!]);
    expect(filtered).not.toBeNull();
    expect(filtered!.count).toBe(2);
    expect(filtered!.bytes.byteLength).toBe(2 * ArenaStride.treeInstance);
    expect(filtered!.quarterStarts).toEqual([0, 0, 1, 1, 2]);
    const view = new DataView(filtered!.bytes.buffer, filtered!.bytes.byteOffset, filtered!.bytes.byteLength);
    expect([view.getUint32(12, true), view.getUint32(28, true)]).toEqual([20, 40]);

    // When model tile unloads (empty footprints), fast path returns null -> all 4 restored with zero copy.
    expect(filterTreeInstancesAgainstFootprints(z, tx, ty, raw, 4, quarterStarts, [])).toBeNull();
  });

  test("TreeSubsystem dynamically filters built-in trees inside London Stadium and restores them on model unload", () => {
    const [nx, ny] = ImmersiveMapProjection.worldMercator(LONDON_STADIUM_LAT * DEG2RAD, LONDON_STADIUM_LNG * DEG2RAD);
    const z = 14;
    const scale = 2 ** z;
    const tx = Math.floor(nx * scale);
    const ty = Math.floor(ny * scale);
    const localX = (nx * scale - tx) * 4096;
    const localY = (1 - (ny * scale - ty)) * 4096;

    const { device } = makeFakeDevice();
    const raw = new Uint8Array(4 * 16);
    raw.set(packTreeRecord(localX - 30, localY - 20, 20, 10), 0); // inside
    raw.set(packTreeRecord(localX + 150, localY, 20, 20), 16); // outside
    raw.set(packTreeRecord(localX, localY, 20, 30), 32); // inside
    raw.set(packTreeRecord(localX, localY + 150, 20, 40), 48); // outside
    const gpuTile = makeTreeGpuTile(device, raw, 4, [0, 1, 2, 3, 4]);
    expect(gpuTile.treeInstanceBytes?.byteLength).toBe(64);

    const tileCenterLng = ImmersiveMapProjection.longitudeFromNormalizedWorldX((tx + 0.5) / scale) * RAD2DEG;
    const tileCenterLat = ImmersiveMapProjection.latitudeFromNormalizedWorldY((ty + 0.5) / scale) * RAD2DEG;
    const cam = makeCameraFrame({
      focusLng: tileCenterLng,
      focusLat: tileCenterLat,
      zoom: 14.5,
      distanceMeters: 2500,
      pitchDeg: 0,
    });
    const tile: Tile = { z, x: tx, y: ty };
    const placement = makePlaceTile({ tile, gpu: gpuTile }, { tile, worldWrap: 0 });
    const modelState = new SceneModelFrameState();

    const treeSubsystem = new TreeSubsystem(
      device,
      { treeTileLayout: {} as GPUBindGroupLayout } as never,
      { treeFrameBuffer: {} as GPUBuffer, shadows: {} } as never,
      { meshes: new Map([["broadleaf", { contents: { heightMetres: 10, levels: [] }, buffer: {} as GPUBuffer }]]), zones: undefined } as never,
      () => ({ isEnabled: true, minimumZoom: 12, fullDensityZoom: 14, nearDetailZoom: 15, maximumPerTile: 256 }),
      () => 0,
      () => ({ direction: [0, 0, 1] as const }) as never,
      () => ({}) as never,
      () => ({
        visibleTiles: [],
        centerWorldMercator: [0, 0],
        groundPlacements: [],
        treePlacements: [placement],
        renderSurfaceMode: "flat",
        flatRenderState: cam.flatRenderState,
        timeSeconds: 10,
        projectionView: cam.camera.cameraMatrix!,
      }),
      { sources: () => [], treesOffBuildings: () => undefined } as never,
      modelState,
    );

    const frameCtx = { planningZoom: 15.5, drawWidth: 800, drawHeight: 600 } as never;

    // 1. Before London Stadium model loads -> all 4 trees drawn.
    treeSubsystem.update(frameCtx);
    expect(treeSubsystem.drawnTreeCount).toBe(4);

    // 2. London Stadium model tile loads -> 2 inside trees suppressed, 2 outside survive.
    const stadiumFp = archiveModelFootprintFromTileBounds(
      z,
      tx,
      ty,
      [localX - 120, localY - 120, 0],
      [localX + 120, localY + 120, 180],
    )!;
    modelState.setModelFootprints([stadiumFp]);
    expect(modelState.footprintsVersion).toBe(1);
    treeSubsystem.update(frameCtx);
    expect(treeSubsystem.drawnTreeCount).toBe(2);

    // Re-setting identical footprints must NOT bump footprintsVersion.
    modelState.setModelFootprints([stadiumFp]);
    expect(modelState.footprintsVersion).toBe(1);

    // 3. Model tile unloads -> all 4 trees automatically restored!
    modelState.setModelFootprints([]);
    expect(modelState.footprintsVersion).toBe(2);
    treeSubsystem.update(frameCtx);
    expect(treeSubsystem.drawnTreeCount).toBe(4);

    treeSubsystem.destroy();
  });

  test("EndureWorldSubsystem suppresses non-landmark instanced props inside London Stadium in both draw packing and pick(), regardless of load order, and restores on unload", () => {
    const [nx, ny] = ImmersiveMapProjection.worldMercator(LONDON_STADIUM_LAT * DEG2RAD, LONDON_STADIUM_LNG * DEG2RAD);
    const z = 14;
    const scale = 2 ** z;
    const tx = Math.floor(nx * scale);
    const ty = Math.floor(ny * scale);
    const localX = (nx * scale - tx) * 4096;
    const localY = (1 - (ny * scale - ty)) * 4096;

    const stadiumFp = archiveModelFootprintFromTileBounds(
      z,
      tx,
      ty,
      [localX - 120, localY - 120, 0],
      [localX + 120, localY + 120, 180],
    )!;

    // Compute a point cleanly outside east of the London Stadium footprint (~150 m east).
    const outsideNx = stadiumFp.maxX + (stadiumFp.maxX - stadiumFp.minX) * 0.4;
    const outsideLng = ImmersiveMapProjection.longitudeFromNormalizedWorldX(outsideNx) * RAD2DEG;
    const outsideLat = LONDON_STADIUM_LAT;

    // Point slightly south inside the stadium footprint for a landmark prop (exempt from suppression).
    const lmkLat = LONDON_STADIUM_LAT - 0.00018;
    const lmkLng = LONDON_STADIUM_LNG + 0.00018;

    const cam = makeCameraFrame({
      focusLng: LONDON_STADIUM_LNG,
      focusLat: LONDON_STADIUM_LAT,
      zoom: 16.0,
      distanceMeters: 260,
      pitchDeg: 35,
    });
    const controller = new ImmersiveMapEndureController();
    controller.registerInstancedAsset("oak_tree", makeSimpleCubeMesh(6, 14));
    controller.setInstancedBatch("london_trees", "oak_tree", [
      { id: "tree_inside_stadium", lng: LONDON_STADIUM_LNG, lat: LONDON_STADIUM_LAT, altitudeMeters: 0, category: "tree" },
      { id: "tree_outside_stadium", lng: outsideLng, lat: outsideLat, altitudeMeters: 0, category: "tree" },
      { id: "landmark_exempt", lng: lmkLng, lat: lmkLat, altitudeMeters: 0, landmark: true, category: "landmark" },
    ]);

    const modelState = new SceneModelFrameState();
    const frameInput: EndureWorldFrameInput = {
      renderSurfaceMode: "flat",
      flatRenderState: cam.flatRenderState,
      presentation: makeFakePresentation(cam.flatRenderState),
      projectionView: cam.camera.cameraMatrix!,
      view: cam.camera.view!,
      cameraEye: cam.camera.eye,
      cameraBearing: 0,
      centerWorldMercator: cam.centerWorldMercator,
      drawWidth: cam.cssWidth,
      drawHeight: cam.cssHeight,
      cssWidth: cam.cssWidth,
      cssHeight: cam.cssHeight,
      pixelsPerPoint: 1,
      planningZoom: 16.0,
      visibleTiles: [],
      timeSeconds: 1,
      tileZoomLevel: 15,
      relief: undefined,
      shadowFrameState: undefined,
      resolvedShadowFrameState: undefined,
      elevation: () => 0,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => null,
      modelFootprints: () => modelState.modelFootprints,
    };

    const { device } = makeFakeDevice();
    const subsystem = new EndureWorldSubsystem(
      { device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 1 },
      controller,
      () => frameInput,
    );
    const frameCtx = { planningZoom: 16.0, drawWidth: cam.cssWidth, drawHeight: cam.cssHeight } as never;

    const insideWorld = geoToFlatWorld(LONDON_STADIUM_LNG, LONDON_STADIUM_LAT, cam.flatRenderState.pan, cam.flatRenderState.renderMapSize);
    const insidePt = projectWorldToCss(
      insideWorld.x,
      insideWorld.y,
      6 * insideWorld.unitsPerMeter,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );
    const outsideWorld = geoToFlatWorld(outsideLng, outsideLat, cam.flatRenderState.pan, cam.flatRenderState.renderMapSize);
    const outsidePt = projectWorldToCss(
      outsideWorld.x,
      outsideWorld.y,
      6 * outsideWorld.unitsPerMeter,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );

    // 1. Props loaded BEFORE archive model -> all 3 drawn, inside tree is pickable.
    subsystem.update(frameCtx);
    expect(subsystem.drawnInstancedPropCount()).toBe(3);
    const hitBefore = subsystem.pick(insidePt.x, insidePt.y);
    expect(hitBefore?.kind).toBe("prop");
    if (hitBefore?.kind === "prop") expect(hitBefore.instanceId).toBe("tree_inside_stadium");

    // 2. Archive model loads -> non-landmark inside tree suppressed from draw AND pick(); outside + landmark survive!
    modelState.setModelFootprints([stadiumFp]);
    subsystem.update(frameCtx);
    expect(subsystem.drawnInstancedPropCount()).toBe(2);
    const hitInsideAfter = subsystem.pick(insidePt.x, insidePt.y);
    expect(hitInsideAfter?.kind).not.toBe("prop");
    const hitOutsideAfter = subsystem.pick(outsidePt.x, outsidePt.y);
    expect(hitOutsideAfter?.kind).toBe("prop");
    if (hitOutsideAfter?.kind === "prop") expect(hitOutsideAfter.instanceId).toBe("tree_outside_stadium");

    // 3. New prop batch added AFTER archive model is already loaded -> inside prop suppressed immediately!
    controller.setInstancedBatch("late_props", "oak_tree", [
      { id: "late_inside", lng: LONDON_STADIUM_LNG, lat: LONDON_STADIUM_LAT, altitudeMeters: 5, category: "prop" },
    ]);
    subsystem.update(frameCtx);
    expect(subsystem.drawnInstancedPropCount()).toBe(2);

    // 4. Archive model unloads -> all 4 props automatically restored in draw AND pick()!
    modelState.setModelFootprints([]);
    subsystem.update(frameCtx);
    expect(subsystem.drawnInstancedPropCount()).toBe(4);
    const hitRestored = subsystem.pick(insidePt.x, insidePt.y);
    expect(hitRestored?.kind).toBe("prop");

    subsystem.destroy();
  });

  test("Task 6a: strict 14-float v2 building validation throws loudly on v1 12-float and malformed buffers", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      // 1. Legacy v1 layout (12 floats per vertex, no wall_uv): 4 verts = 48 floats.
      const v1FourVerts = new Float32Array(4 * 12);
      const quadIndices = new Uint32Array([0, 1, 2, 0, 2, 3]);
      expect(() => validateProceduralBuildingBuffer(v1FourVerts, quadIndices, new Uint32Array(), "15/1/1")).toThrow(
        /v1.*14|14.*v1/i,
      );

      // 2. Adversarial v1 case: 7 verts * 12 floats = 84 floats (divisible by BOTH 12 and 14),
      //    but indices reference vertex 6 (>= 84 / 14 = 6). Must STILL throw loudly!
      const v1SevenVerts = new Float32Array(7 * 12);
      expect(() => validateProceduralBuildingBuffer(v1SevenVerts, new Uint32Array([0, 1, 6]), new Uint32Array())).toThrow(
        /out of bounds.*v1/i,
      );

      // 3. Arbitrary wrong stride (13 floats).
      expect(() => validateProceduralBuildingBuffer(new Float32Array(3 * 13), new Uint32Array([0, 1, 2]), new Uint32Array())).toThrow(
        /multiple of 14 floats/,
      );

      // 4. Controller.upsertProceduralBuildingTile must reject v1 loudly and NOT store the bad tile.
      const controller = new ImmersiveMapEndureController();
      expect(() =>
        controller.upsertProceduralBuildingTile({
          key: "15/5269/12708",
          z: 15,
          x: 5269,
          y: 12708,
          tileLat: 37.38,
          tileLng: -122.08,
          vertices: v1FourVerts,
          opaqueIndices: quadIndices,
          contactIndices: new Uint32Array(),
        }),
      ).toThrow(/v1/i);
      expect(controller.proceduralBuildingTiles.has("15/5269/12708")).toBe(false);
      expect(errSpy).toHaveBeenCalled();

      // 5. Valid v2 14-float buffer succeeds cleanly.
      const v2Verts = new Float32Array(3 * ENDURE_BUILDING_VERTEX_FLOATS);
      expect(() =>
        controller.upsertProceduralBuildingTile({
          key: "15/5269/12708",
          z: 15,
          x: 5269,
          y: 12708,
          tileLat: 37.38,
          tileLng: -122.08,
          vertices: v2Verts,
          opaqueIndices: new Uint32Array([0, 1, 2]),
          contactIndices: new Uint32Array(),
        }),
      ).not.toThrow();
      expect(controller.proceduralBuildingTiles.has("15/5269/12708")).toBe(true);
    } finally {
      errSpy.mockRestore();
    }
  });

  test("Task 6b: osmId parity across kit, procedural, bm_, lmk_, photo_, osm_way_, and replacedBuildingIds archive picks", () => {
    // 1. Model ID parsing parity with Core `model_tile::Model::primary_osm_id`.
    expect(parseModelIdOsmId("photo_osm_way_836474103")).toBe(836474103);
    expect(parseModelIdOsmId("osm_way_555666777")).toBe(555666777);
    expect(parseModelIdOsmId("osm_relation_123456")).toBe(123456);
    expect(parseModelIdOsmId("way/11223344")).toBe(11223344);
    expect(parseModelIdOsmId("relation_998877")).toBe(998877);
    expect(parseModelIdOsmId("44332211")).toBe(44332211);
    expect(parseModelIdOsmId("bm_london-stadium")).toBeUndefined();

    // 2. 44-bit Protomaps feature ID extraction + single-model replacedBuildingIds fallback.
    const protomapsWayFeatureId = Number((2n << 44n) | 401234567n);
    expect(extractProtomapsOsmId(protomapsWayFeatureId)).toBe(401234567);

    const pickables = buildModelTilePickableModels({
      models: [
        {
          id: "bm_london-stadium",
          firstIndex: 0,
          indexCount: 3,
          boundsMinimum: [100, 100, 0],
          boundsMaximum: [200, 200, 50],
          latitude: LONDON_STADIUM_LAT,
          longitude: LONDON_STADIUM_LNG,
          altitudeMeters: 0,
        },
      ],
      replacedBuildingIds: { "15": [protomapsWayFeatureId] },
    });
    expect(pickables[0]!.primaryOsmId).toBe(401234567);

    // 3. End-to-end EndureWorldSubsystem.pick() verifies non-zero osmId for:
    //    - procedural building span,
    //    - archive model with osm_way_* id,
    //    - archive model lmk_* without primaryOsmId resolving via underlying span geo fallback!
    const tile15 = tileFromGeo(LONDON_STADIUM_LNG, LONDON_STADIUM_LAT, 15);
    const sizeM = tileSizeMetres(tile15);
    const count15 = 2 ** tile15.z;
    const swLng = ImmersiveMapProjection.longitudeFromNormalizedWorldX(tile15.x / count15) * RAD2DEG;
    const swLat = ImmersiveMapProjection.latitudeFromNormalizedWorldY((tile15.y + 1) / count15) * RAD2DEG;
    const localToGeo = (eastM: number, northM: number) => {
      const nx = (tile15.x + eastM / sizeM) / count15;
      const ny = (tile15.y + 1 - northM / sizeM) / count15;
      return {
        lng: ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * RAD2DEG,
        lat: ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG,
      };
    };

    const centerGeo = localToGeo(400, 400);
    const cam = makeCameraFrame({
      focusLng: centerGeo.lng,
      focusLat: centerGeo.lat,
      zoom: 16.0,
      distanceMeters: 260,
      pitchDeg: 35,
    });
    const controller = new ImmersiveMapEndureController();
    const tKey = tileKey(tile15);

    // Procedural building tile with valid 14-float v2 vertices and two spans:
    // - Span 0 at (350, 400) with osmId 987654321 (direct procedural pick)
    // - Span 1 at (450, 400) with osmId 246813579 (covered by lmk_ fallback model!)
    const procGeo0 = localToGeo(350, 400);
    const procGeo1 = localToGeo(450, 400);
    const procSpans: EndureBuildingPickSpan[] = [
      {
        seed: 0.4242,
        osmId: 987654321,
        minX: 330,
        minY: 380,
        minZ: 0,
        maxX: 370,
        maxY: 420,
        maxZ: 20,
        centerLng: procGeo0.lng,
        centerLat: procGeo0.lat,
      },
      {
        seed: 0.7777,
        osmId: 246813579,
        minX: 430,
        minY: 380,
        minZ: 0,
        maxX: 470,
        maxY: 420,
        maxZ: 18,
        centerLng: procGeo1.lng,
        centerLat: procGeo1.lat,
      },
    ];
    const v2 = new Float32Array(4 * ENDURE_BUILDING_VERTEX_FLOATS);
    // Corner vertices spanning both buildings so tile AABB encloses both spans.
    v2.set([330, 380, 0, 0, 0, 1, 0, 0, -1, 0, 0.4242, 1, 4, 0], 0);
    v2.set([470, 380, 0, 0, 0, 1, 1, 0, -1, 0, 0.4242, 1, 4, 0], 14);
    v2.set([470, 420, 20, 0, 0, 1, 1, 1, -1, 0, 0.4242, 1, 4, 0], 28);
    v2.set([330, 420, 20, 0, 0, 1, 0, 1, -1, 0, 0.4242, 1, 4, 0], 42);
    controller.upsertProceduralBuildingTile({
      key: tKey,
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: swLat,
      tileLng: swLng,
      vertices: v2,
      opaqueIndices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      contactIndices: new Uint32Array(),
      buildingSpans: procSpans,
    });

    // Archive model tile on the same z15 tile containing:
    // - `osm_way_555666777` at (400, 480)
    // - `lmk_span_fallback` at (450, 400) taller than Span 1 (40 m) with NO primaryOsmId -> resolves 246813579 via geo span fallback!
    const toTile = (m: number) => (m / sizeM) * 4096;
    const osmWayGeo = localToGeo(400, 480);
    const metaModels: ModelTileMeta["models"] = [
      {
        id: "osm_way_555666777",
        firstIndex: 0,
        indexCount: 3,
        boundsMinimum: [toTile(380), toTile(460), 0],
        boundsMaximum: [toTile(420), toTile(500), toTile(30)],
        latitude: osmWayGeo.lat,
        longitude: osmWayGeo.lng,
        altitudeMeters: 0,
      },
      {
        id: "lmk_span_fallback",
        firstIndex: 3,
        indexCount: 3,
        boundsMinimum: [toTile(430), toTile(380), 0],
        boundsMaximum: [toTile(470), toTile(420), toTile(45)],
        latitude: procGeo1.lat,
        longitude: procGeo1.lng,
        altitudeMeters: 0,
      },
    ];
    const placement = modelTilePlacement(tile15, 0, cam.flatRenderState);
    const invMatrix = new Float64Array(16);
    expect(mat4Invert(invMatrix, placement.modelMatrix)).toBe(true);
    const drawnEntry: DrawnModelTilePickEntry = {
      tileKey: tKey,
      modelMatrix: placement.modelMatrix,
      inverseModelMatrix: invMatrix,
      landmarksOnly: false,
      pickableModels: buildModelTilePickableModels({ models: metaModels }),
    };
    const modelSnap: ModelTilePickSnapshot = { tiles: [drawnEntry] };

    const frameInput: EndureWorldFrameInput = {
      renderSurfaceMode: "flat",
      flatRenderState: cam.flatRenderState,
      presentation: makeFakePresentation(cam.flatRenderState),
      projectionView: cam.camera.cameraMatrix!,
      view: cam.camera.view!,
      cameraEye: cam.camera.eye,
      cameraBearing: 0,
      centerWorldMercator: cam.centerWorldMercator,
      drawWidth: cam.cssWidth,
      drawHeight: cam.cssHeight,
      cssWidth: cam.cssWidth,
      cssHeight: cam.cssHeight,
      pixelsPerPoint: 1,
      planningZoom: 16.0,
      visibleTiles: [],
      timeSeconds: 1,
      tileZoomLevel: 15,
      relief: undefined,
      shadowFrameState: undefined,
      resolvedShadowFrameState: undefined,
      elevation: () => 0,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => modelSnap,
    };

    const { device } = makeFakeDevice();
    const subsystem = new EndureWorldSubsystem(
      { device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 1 },
      controller,
      () => frameInput,
    );
    subsystem.update({ planningZoom: 16.0, drawWidth: cam.cssWidth, drawHeight: cam.cssHeight } as never);

    const tileOrigin = geoToFlatWorld(swLng, swLat, cam.flatRenderState.pan, cam.flatRenderState.renderMapSize);

    // Pick procedural building Span 0 -> osmId = 987654321
    const procPt = projectWorldToCss(
      tileOrigin.x + 350 * tileOrigin.unitsPerMeter,
      tileOrigin.y + 400 * tileOrigin.unitsPerMeter,
      10 * tileOrigin.unitsPerMeter,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );
    const procHit: EndurePickResult | null = subsystem.pick(procPt.x, procPt.y);
    expect(procHit?.kind).toBe("building");
    if (procHit?.kind === "building") {
      expect(procHit.osmId).toBe(987654321);
      expect(procHit.seed).toBeCloseTo(0.4242, 4);
    }

    // Pick archive model `osm_way_555666777` -> osmId = 555666777
    const osmWayPt = projectWorldToCss(
      tileOrigin.x + 400 * tileOrigin.unitsPerMeter,
      tileOrigin.y + 480 * tileOrigin.unitsPerMeter,
      15 * tileOrigin.unitsPerMeter,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );
    const osmWayHit = subsystem.pick(osmWayPt.x, osmWayPt.y);
    expect(osmWayHit?.kind).toBe("building");
    if (osmWayHit?.kind === "building") {
      expect(osmWayHit.modelId).toBe("osm_way_555666777");
      expect(osmWayHit.osmId).toBe(555666777);
    }

    // Pick landmark model `lmk_span_fallback` -> resolves osmId = 246813579 via underlying span!
    const lmkPt = projectWorldToCss(
      tileOrigin.x + 450 * tileOrigin.unitsPerMeter,
      tileOrigin.y + 400 * tileOrigin.unitsPerMeter,
      32 * tileOrigin.unitsPerMeter,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );
    const lmkHit = subsystem.pick(lmkPt.x, lmkPt.y);
    expect(lmkHit?.kind).toBe("building");
    if (lmkHit?.kind === "building") {
      expect(lmkHit.modelId).toBe("lmk_span_fallback");
      expect(lmkHit.landmarkSlug).toBe("lmk_span_fallback");
      expect(lmkHit.osmId).toBe(246813579);
    }

    subsystem.destroy();
  });

  test("Step 2B tile-prop static quarters: smooth z15.9->z16.1, LOD0/LOD1 switch at z16.5, 0 rebuilds/frame, palette dedup", () => {
    const controller = new ImmersiveMapEndureController();
    const { device } = makeFakeDevice();

    // Register 48 assets sharing just 2 palette textures -> must deduplicate to 2 GPU textures!
    const palA = new Uint8Array(16 * 16 * 4).fill(120);
    const palB = new Uint8Array(16 * 16 * 4).fill(200);
    const baseMesh = makeSimpleCubeMesh(4, 10);
    const lod1Mesh = {
      vertices: baseMesh.vertices,
      indices: new Uint32Array([0, 1, 2]), // 1 triangle vs cube's 12 triangles
      texture: { rgba: palA, width: 16, height: 16 },
    };
    for (let i = 0; i < 48; i++) {
      controller.registerInstancedAsset(`kit_${i}`, {
        ...baseMesh,
        texture: { rgba: i % 2 === 0 ? palA : palB, width: 16, height: 16 },
      });
    }
    controller.registerInstancedAsset("oak", { ...baseMesh, texture: { rgba: palA, width: 16, height: 16 } });
    controller.registerInstancedAsset("oak_lod1", lod1Mesh);

    const tileZ = 15;
    const tileX = 5268;
    const tileY = 12708;
    const focusLat = 37.396;
    const focusLng = -122.09;
    const instances = Array.from({ length: 80 }, (_, i) => ({
      id: `t_${i}`,
      lng: focusLng + ((i & 1) === 0 ? -0.0002 : 0.0002) + Math.floor(i / 4) * 1e-6,
      lat: focusLat + ((i & 2) === 0 ? 0.0002 : -0.0002) + Math.floor(i / 4) * 1e-6,
      maxDistanceMeters: 250,
    }));
    controller.setInstancedBatch(`tile_props:${tileZ}/${tileX}/${tileY}:oak`, "oak", instances);

    let zoom = 13.8;
    let camLat = focusLat;
    let camLng = focusLng;
    const makeInput = (): EndureWorldFrameInput => {
      const cam = makeCameraFrame({ focusLng: camLng, focusLat: camLat, zoom, distanceMeters: 160, pitchDeg: 35 });
      return {
        renderSurfaceMode: "flat",
        flatRenderState: cam.flatRenderState,
        presentation: makeFakePresentation(cam.flatRenderState),
        projectionView: cam.camera.cameraMatrix!,
        view: cam.camera.view!,
        cameraEye: cam.camera.eye,
        cameraBearing: 0,
        centerWorldMercator: cam.centerWorldMercator,
        drawWidth: cam.cssWidth,
        drawHeight: cam.cssHeight,
        cssWidth: cam.cssWidth,
        cssHeight: cam.cssHeight,
        pixelsPerPoint: 1,
        planningZoom: zoom,
        visibleTiles: [],
        timeSeconds: 1,
        tileZoomLevel: 15,
        relief: undefined,
        shadowFrameState: undefined,
        resolvedShadowFrameState: undefined,
        elevation: () => 0,
        sceneModelsPickData: () => null,
        modelTilesPickData: () => null,
        modelFootprints: [],
      };
    };

    const subsystem = new EndureWorldSubsystem(
      { device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 1 },
      controller,
      makeInput,
    );
    const runFrame = () => subsystem.update({ planningZoom: zoom, drawWidth: 800, drawHeight: 600 } as never);

    // Run enough frames so progressive asset upload finishes all 50 assets
    for (let f = 0; f < 30; f++) runFrame();
    expect(subsystem.sharedInstancedTextureCount()).toBe(2);

    // Below minimumZoom (14.0) -> 0 drawn
    zoom = 13.8;
    runFrame();
    const rebuildsAfterInit = subsystem.instancedBatchRebuildsTotal();
    expect(rebuildsAfterInit).toBe(1);
    expect(subsystem.drawnInstancedPropCount()).toBe(0);
    expect(subsystem.drawnInstancedTriangleCount()).toBe(0);

    // z15.9 -> detail 1 (_lod1: 1 tri/instance)
    zoom = 15.9;
    runFrame();
    const drawn159 = subsystem.drawnInstancedPropCount();
    expect(drawn159).toBeGreaterThan(0);
    expect(drawn159).toBeLessThan(80);
    expect(subsystem.drawnInstancedTriangleCount()).toBe(drawn159);

    // z16.1 -> detail 1 (_lod1), smoothly higher than z15.9
    zoom = 16.1;
    runFrame();
    const drawn161 = subsystem.drawnInstancedPropCount();
    expect(drawn161).toBeGreaterThan(drawn159);
    expect(drawn161).toBeLessThan(80);
    expect(subsystem.drawnInstancedTriangleCount()).toBe(drawn161);

    // z16.6 -> detail 0 (baseMesh tris/instance > lod1 1 tri/instance)
    zoom = 16.6;
    runFrame();
    const drawn166 = subsystem.drawnInstancedPropCount();
    expect(drawn166).toBeGreaterThan(0);
    const lod0Tris = baseMesh.indices.length / 3;
    expect(lod0Tris).toBeGreaterThan(1);
    expect(subsystem.drawnInstancedTriangleCount()).toBe(drawn166 * lod0Tris);

    // Pan across 5 frames -> ZERO rebuilds!
    for (let s = 0; s < 5; s++) {
      camLat = focusLat + s * 1e-5;
      camLng = focusLng + s * 1e-5;
      runFrame();
    }
    expect(subsystem.instancedBatchRebuildsTotal()).toBe(rebuildsAfterInit);

    subsystem.destroy();
  });
});
