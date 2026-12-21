// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { RenderCamera } from "../camera/render-camera.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { mat4Invert } from "../math/mat4-invert.ts";
import { type Mat4, mat4TransformInto } from "../math/matrix.ts";
import { SceneModelFrameState } from "../render/core/scene-model-frame-state.ts";
import {
  ModelTileMesh,
  buildModelTilePickableModels,
  parsePhotoModelOsmId,
} from "../scene-models/model-tiles/model-tile-mesh.ts";
import { modelTilePlacement } from "../scene-models/model-tiles/model-tile-placement.ts";
import {
  ModelTileRenderSubsystem,
  type DrawnModelTilePickEntry,
  type ModelTilePickSnapshot,
} from "../scene-models/model-tiles/model-tile-render-subsystem.ts";
import type { VersionedTileStore } from "../tile/loading/versioned/versioned-tile-store.ts";
import type { ModelTileMeta } from "../scene-models/model-tiles/model-tile-worker-protocol.ts";
import type { ModelPipelines } from "../scene-models/pipelines/model-pipelines.ts";
import { daySettings } from "../testing/day-settings.ts";
import { makePlaceTile, type ResidentTile } from "../tile/placement/place-tile.ts";
import { halves } from "../tile/relief/store/half-float.ts";
import { loadUntil, makeTestRelief } from "../tile/relief/testing/ground-relief-fakes.ts";
import type { StandingFrame } from "../tile/subsystems/standing-frame.ts";
import { type Tile, tileKey, tileParentAt } from "../tile/tile.ts";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import {
  ENDURE_KIT_TILE_INSTANCE_FLOATS,
  KIT_MAX_DRAW_DISTANCE_METRES,
  KIT_MINIMUM_ZOOM,
  resolveKitTileSpanLiftsM,
} from "./endure-kit-tiles.ts";
import { geoToFlatWorld, reliefLiftWorldZ } from "./endure-math.ts";
import { resolveEndureGroundRelief, tileFromGeo, tileSizeMetres } from "./endure-relief-lifts.ts";
import type { EndureBuildingPickSpan, EndurePickResult } from "./endure-types.ts";
import { EndureWorldSubsystem, type EndureWorldFrameInput } from "./endure-world-subsystem.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Mountain View Fayette Park / The Dean coordinates. */
const MV_LAT = 37.39;
const MV_LNG = -122.08;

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
    g["GPUShaderStage"] = {
      VERTEX: 0x1,
      FRAGMENT: 0x2,
      COMPUTE: 0x4,
    };
  }
  if (g["GPUColorWrite"] === undefined) {
    g["GPUColorWrite"] = { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };
  }
}

function makeFakeGpuDevice(): GPUDevice {
  ensureWebGpuGlobals();
  const makeBuffer = (desc: GPUBufferDescriptor): GPUBuffer =>
    ({
      size: desc.size,
      destroy: () => undefined,
    }) as unknown as GPUBuffer;
  const makeTexture = (desc: GPUTextureDescriptor): GPUTexture => {
    const size = Array.isArray(desc.size) ? desc.size : [1, 1];
    return {
      width: size[0] ?? 1,
      height: size[1] ?? 1,
      createView: () => ({}) as GPUTextureView,
      destroy: () => undefined,
    } as unknown as GPUTexture;
  };
  return {
    createBuffer: makeBuffer,
    createTexture: makeTexture,
    createSampler: () => ({}) as GPUSampler,
    createBindGroupLayout: () => ({}) as GPUBindGroupLayout,
    createPipelineLayout: () => ({}) as GPUPipelineLayout,
    createShaderModule: () => ({}) as GPUShaderModule,
    createRenderPipeline: () => ({}) as GPURenderPipeline,
    createRenderPipelineAsync: async () => ({}) as GPURenderPipeline,
    createBindGroup: () => ({}) as GPUBindGroup,
    createCommandEncoder: () =>
      ({
        beginRenderPass: () => ({
          setPipeline: () => undefined,
          setBindGroup: () => undefined,
          draw: () => undefined,
          end: () => undefined,
        }),
        finish: () => ({}),
      }) as unknown as GPUCommandEncoder,
    queue: {
      writeBuffer: () => undefined,
      writeTexture: () => undefined,
      submit: () => undefined,
      copyExternalImageToTexture: () => undefined,
    },
  } as unknown as GPUDevice;
}

function mountainViewTerrainGrid(size = 64): number[] {
  const metres = new Array<number>(size * size);
  for (let row = 0; row < size; row++) {
    const v = row / (size - 1);
    for (let col = 0; col < size; col++) {
      const u = col / (size - 1);
      // Realistic Mountain View gentle foothill slope ~16.6 m to ~25.2 m
      const baseSlope = 16.6 + (1 - u) * 4.2 + v * 3.8;
      const undulation = 0.65 * Math.sin(u * Math.PI * 3.0) * Math.cos(v * Math.PI * 2.5);
      metres[row * size + col] = baseSlope + undulation;
    }
  }
  return metres;
}

function tileSouthWestGeo(tile: Tile): { readonly lng: number; readonly lat: number } {
  const count = 2 ** tile.z;
  const nx = tile.x / count;
  const ny = (tile.y + 1) / count;
  return {
    lng: ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * RAD2DEG,
    lat: ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG,
  };
}

function tileLocalMetresToGeo(tile: Tile, eastM: number, northM: number): { readonly lng: number; readonly lat: number } {
  const sizeM = tileSizeMetres(tile);
  const count = 2 ** tile.z;
  const u = Math.min(Math.max(eastM / sizeM, 0), 1);
  const v = Math.min(Math.max(1 - northM / sizeM, 0), 1);
  const nx = (tile.x + u) / count;
  const ny = (tile.y + v) / count;
  return {
    lng: ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * RAD2DEG,
    lat: ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG,
  };
}

function projectWorldToCss(
  wx: number,
  wy: number,
  wz: number,
  projectionView: Mat4,
  cssWidth: number,
  cssHeight: number,
): { readonly x: number; readonly y: number } {
  const out = [0, 0, 0, 0];
  mat4TransformInto(out, projectionView, wx, wy, wz, 1);
  const w = out[3]!;
  expect(w).toBeGreaterThan(0);
  const ndcX = out[0]! / w;
  const ndcY = out[1]! / w;
  return {
    x: (ndcX * 0.5 + 0.5) * cssWidth,
    y: (0.5 - ndcY * 0.5) * cssHeight,
  };
}

function makeKitInstanceBuffer(positions: readonly (readonly [number, number, number, number])[]): Float32Array {
  const buf = new Float32Array(positions.length * ENDURE_KIT_TILE_INSTANCE_FLOATS);
  for (let i = 0; i < positions.length; i++) {
    const [tx, ty, tz, seed] = positions[i]!;
    const b = i * ENDURE_KIT_TILE_INSTANCE_FLOATS;
    // Identity 3x3 + translation (tx, ty, tz)
    buf[b + 0] = 1;
    buf[b + 3] = tx;
    buf[b + 5] = 1;
    buf[b + 7] = ty;
    buf[b + 10] = 1;
    buf[b + 11] = tz;
    buf[b + 12] = 0; // flags
    buf[b + 13] = seed;
  }
  return buf;
}

function makeProceduralBoxVertices(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  ordinal = 0,
): Float32Array {
  // 14 floats per vertex; 2 corners suffice for computeVertexAabb + GPU buffer upload.
  const v = new Float32Array(28);
  v[0] = minX;
  v[1] = minY;
  v[2] = minZ;
  v[13] = ordinal;
  v[14] = maxX;
  v[15] = maxY;
  v[16] = maxZ;
  v[27] = ordinal;
  return v;
}

function makePropCubeVertices(halfW: number, height: number): Float32Array {
  // 9 floats per vertex (pos3 + normal3 + uv2 + pad1)
  const v = new Float32Array(18);
  v[0] = -halfW;
  v[1] = -halfW;
  v[2] = 0;
  v[5] = 1;
  v[9] = halfW;
  v[10] = halfW;
  v[11] = height;
  v[14] = 1;
  return v;
}

function makeCameraFrame(opts: {
  readonly focusLng: number;
  readonly focusLat: number;
  readonly focusZWorld?: number;
  readonly zoom: number;
  readonly distanceMeters: number;
  readonly pitchDeg: number;
  readonly cssWidth?: number;
  readonly cssHeight?: number;
}) {
  const cssWidth = opts.cssWidth ?? 1280;
  const cssHeight = opts.cssHeight ?? 720;
  const renderMapSize = 256 * 2 ** opts.zoom;
  const [centerX, centerY] = ImmersiveMapProjection.worldMercator(opts.focusLat * DEG2RAD, opts.focusLng * DEG2RAD);
  const pan: [number, number] = [...ImmersiveMapProjection.flatPan([centerX, centerY])];
  const flatRenderState = {
    pan,
    renderMapSize,
    flatBlend: 1,
    groundAlpha: 1,
    surfaceMode: "flat" as const,
  };
  const focus = geoToFlatWorld(opts.focusLng, opts.focusLat, pan, renderMapSize);
  const focusZ = opts.focusZWorld ?? 0;
  const distWorld = opts.distanceMeters * focus.unitsPerMeter;
  const pitchRad = opts.pitchDeg * DEG2RAD;
  const camera = new RenderCamera();
  camera.center = [focus.x, focus.y, focusZ];
  camera.eye = [focus.x, focus.y - distWorld * Math.sin(pitchRad), focusZ + distWorld * Math.cos(pitchRad)];
  camera.up = Math.abs(opts.pitchDeg) < 1 ? [0, 1, 0] : [0, 0, 1];
  camera.recalculateProjection(cssWidth / cssHeight);

  return {
    cssWidth,
    cssHeight,
    renderMapSize,
    centerWorldMercator: [centerX, centerY] as [number, number],
    flatRenderState,
    camera,
    focusUnitsPerMeter: focus.unitsPerMeter,
  };
}

function makeFakePresentation(
  flatRenderState: EndureWorldFrameInput["flatRenderState"],
): EndureWorldFrameInput["presentation"] {
  return {
    renderSurfaceMode: "flat",
    screenSpaceProjectionMode: "flat",
    flatRenderState,
    globeRenderState: {
      globeUniform: { panX: 0, panY: 0, radius: 1, transition: 1 },
    },
  } as unknown as EndureWorldFrameInput["presentation"];
}

function makeTestSubsystem(
  controller: ImmersiveMapEndureController,
  getInput: () => EndureWorldFrameInput | undefined,
): EndureWorldSubsystem {
  const device = makeFakeGpuDevice();
  return new EndureWorldSubsystem(
    {
      device,
      colorFormat: "bgra8unorm",
      depthStencilFormat: "depth24plus-stencil8",
      sampleCount: 1,
    },
    controller,
    getInput,
  );
}

function updateSubsystem(subsystem: EndureWorldSubsystem, cssWidth = 1280, cssHeight = 720): void {
  subsystem.update({
    drawWidth: cssWidth,
    drawHeight: cssHeight,
    planningZoom: 15.5,
  } as Parameters<EndureWorldSubsystem["update"]>[0]);
}

function makeDrawnModelTile(
  tile: Tile,
  flatRenderState: { readonly pan: [number, number]; readonly renderMapSize: number },
  liftWorldZ: number,
  metaModels: ModelTileMeta["models"],
  landmarksOnly = false,
): DrawnModelTilePickEntry {
  const placement = modelTilePlacement(tile, 0, flatRenderState);
  const tileModelMatrix = Float64Array.from(placement.modelMatrix);
  tileModelMatrix[14] = tileModelMatrix[14]! + liftWorldZ;
  const inverseModelMatrix = new Float64Array(16);
  expect(mat4Invert(inverseModelMatrix, tileModelMatrix)).toBe(true);
  return {
    tileKey: tileKey(tile),
    modelMatrix: tileModelMatrix,
    inverseModelMatrix,
    landmarksOnly,
    pickableModels: buildModelTilePickableModels({ models: metaModels }),
  };
}

describe("Kit building picking & model-archive/landmark picking", () => {
  test("kit-building span ray hit is lifted by EndureReliefLifts, misses unlifted z=0, and skips below z14.5 or >600 m", async () => {
    const tile15 = tileFromGeo(MV_LNG, MV_LAT, 15);
    const disp12 = tileParentAt(tile15, 12)!;
    const sw = tileSouthWestGeo(tile15);
    const tileCenterGeo = tileLocalMetresToGeo(tile15, 450, 450);

    // Uniform high plateau (80 m) with datum = 0 m, exaggeration = 1.5 -> 120 m world lift so z=0 vs lifted is unmistakable!
    const settings = {
      ...daySettings.tiles.groundRelief,
      isEnabled: true,
      exaggeration: 1.5,
      appearZoom: 5,
      collapseZoom: 22,
      displacementMaximumZoom: 12,
    };
    const plateauGrid = new Array<number>(16 * 16).fill(80);
    const testRelief = makeTestRelief(settings, () => ({ metres: plateauGrid }));
    expect(await loadUntil(testRelief, [disp12], () => testRelief.store.terrain(disp12) !== undefined)).toBe(true);

    const cam = makeCameraFrame({
      focusLng: tileCenterGeo.lng,
      focusLat: tileCenterGeo.lat,
      zoom: 15.5,
      distanceMeters: 260,
      pitchDeg: 55,
    });
    testRelief.state.setFrame(15.5, cam.centerWorldMercator, undefined, true);
    testRelief.state.setWorldScale(cam.centerWorldMercator, cam.renderMapSize);
    testRelief.state.setActive(true);
    testRelief.state.setDatum(0);
    const relief = testRelief.state.frame;
    const groundPlacements = [makePlaceTile<ResidentTile>({ tile: tile15 }, { tile: tile15, worldWrap: 0 }, { terrain: disp12, displacement: disp12 })];

    // Re-aim camera at the lifted tile centre so the lifted building sits squarely in view.
    const ground = resolveEndureGroundRelief(tile15, groundPlacements, relief, 15)!;
    expect(ground).toBeDefined();
    const liftM = ground.metresAtTileUV(450 / tileSizeMetres(tile15), 1 - 450 / tileSizeMetres(tile15));
    expect(liftM).toBeCloseTo(80, 1);
    const liftedWorldZ = reliefLiftWorldZ(relief, liftM);
    const pitchedCam = makeCameraFrame({
      focusLng: tileCenterGeo.lng,
      focusLat: tileCenterGeo.lat,
      focusZWorld: liftedWorldZ,
      zoom: 15.5,
      distanceMeters: 240,
      pitchDeg: 55,
    });

    const controller = new ImmersiveMapEndureController();
    const span: EndureBuildingPickSpan = {
      seed: 4201,
      osmId: 90123456,
      minX: 435,
      minY: 435,
      minZ: 0,
      maxX: 465,
      maxY: 465,
      maxZ: 16,
      centerLng: tileCenterGeo.lng,
      centerLat: tileCenterGeo.lat,
      heightMeters: 16,
    };
    const kitKey = tileKey(tile15);
    controller.upsertKitTileInstances(kitKey, {
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: sw.lat,
      tileLng: sw.lng,
      instances: makeKitInstanceBuffer([[450, 450, 0, 4201]]),
      ranges: [{ moduleKey: "us/suburban_01", firstInstance: 0, instanceCount: 1 }],
      buildingSpans: [span],
    });

    let frameInput: EndureWorldFrameInput = {
      renderSurfaceMode: "flat",
      flatRenderState: pitchedCam.flatRenderState,
      presentation: makeFakePresentation(pitchedCam.flatRenderState),
      projectionView: pitchedCam.camera.cameraMatrix!,
      view: pitchedCam.camera.view!,
      cameraEye: pitchedCam.camera.eye,
      cameraBearing: 0,
      centerWorldMercator: pitchedCam.centerWorldMercator,
      drawWidth: pitchedCam.cssWidth,
      drawHeight: pitchedCam.cssHeight,
      cssWidth: pitchedCam.cssWidth,
      cssHeight: pitchedCam.cssHeight,
      pixelsPerPoint: 1,
      planningZoom: 15.5,
      visibleTiles: [],
      groundPlacements,
      timeSeconds: 1,
      tileZoomLevel: 15,
      relief,
      shadowFrameState: undefined,
      resolvedShadowFrameState: undefined,
      elevation: () => liftM,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => null,
    };
    const subsystem = makeTestSubsystem(controller, () => frameInput);
    updateSubsystem(subsystem, pitchedCam.cssWidth, pitchedCam.cssHeight);

    const tileOrigin = geoToFlatWorld(sw.lng, sw.lat, pitchedCam.flatRenderState.pan, pitchedCam.flatRenderState.renderMapSize);
    const wx = tileOrigin.x + 450 * tileOrigin.unitsPerMeter;
    const wy = tileOrigin.y + 450 * tileOrigin.unitsPerMeter;
    const wzLifted = liftedWorldZ + 8 * tileOrigin.unitsPerMeter;
    const wzUnlifted = 8 * tileOrigin.unitsPerMeter;

    // 1. Hit at lifted elevation
    const ptLifted = projectWorldToCss(wx, wy, wzLifted, pitchedCam.camera.cameraMatrix!, pitchedCam.cssWidth, pitchedCam.cssHeight);
    const hitLifted = subsystem.pick(ptLifted.x, ptLifted.y);
    expect(hitLifted?.kind).toBe("building");
    if (hitLifted?.kind === "building") {
      expect(hitLifted.tileKey).toBe(kitKey);
      expect(hitLifted.osmId).toBe(90123456);
      expect(hitLifted.seed).toBe(4201);
      expect(hitLifted.modelId).toBeUndefined();
      expect(hitLifted.landmarkSlug).toBeUndefined();
      expect(hitLifted.distanceMeters).toBeGreaterThan(0);
    }

    // Verify spanLiftsM cache hits and invalidates on terrain revision bump
    const storedKit = controller.kitTiles.tiles.get(kitKey)!;
    const cached1 = resolveKitTileSpanLiftsM(storedKit, ground);
    const cached2 = resolveKitTileSpanLiftsM(storedKit, ground);
    expect(cached1).not.toBeNull();
    expect(cached2).toBe(cached1);
    expect(cached1![0]).toBeCloseTo(80, 1);
    ground.terrain.writeTexels(halves([85]), 0, 0, 1, 1);
    const afterRevision = resolveKitTileSpanLiftsM(storedKit, ground);
    expect(afterRevision).not.toBe(cached1);

    // 2. Miss at unlifted z = 0 (at 55° pitch, z = 0 projects well below the 120 m lifted building)
    const ptUnlifted = projectWorldToCss(wx, wy, wzUnlifted, pitchedCam.camera.cameraMatrix!, pitchedCam.cssWidth, pitchedCam.cssHeight);
    const missUnlifted = subsystem.pick(ptUnlifted.x, ptUnlifted.y);
    expect(missUnlifted?.kind).not.toBe("building");

    // 3. Skip below KIT_MINIMUM_ZOOM (14.5)
    frameInput = { ...frameInput, planningZoom: KIT_MINIMUM_ZOOM - 0.5 };
    updateSubsystem(subsystem, pitchedCam.cssWidth, pitchedCam.cssHeight);
    const missZoom = subsystem.pick(ptLifted.x, ptLifted.y);
    expect(missZoom?.kind).not.toBe("building");

    // 4. Skip beyond KIT_MAX_DRAW_DISTANCE_METRES (600 m)
    const farCam = makeCameraFrame({
      focusLng: tileCenterGeo.lng,
      focusLat: tileCenterGeo.lat,
      focusZWorld: liftedWorldZ,
      zoom: 15.5,
      distanceMeters: KIT_MAX_DRAW_DISTANCE_METRES + 180,
      pitchDeg: 50,
    });
    const farTileOrigin = geoToFlatWorld(sw.lng, sw.lat, farCam.flatRenderState.pan, farCam.flatRenderState.renderMapSize);
    const farPt = projectWorldToCss(
      farTileOrigin.x + 450 * farTileOrigin.unitsPerMeter,
      farTileOrigin.y + 450 * farTileOrigin.unitsPerMeter,
      liftedWorldZ + 8 * farTileOrigin.unitsPerMeter,
      farCam.camera.cameraMatrix!,
      farCam.cssWidth,
      farCam.cssHeight,
    );
    frameInput = {
      ...frameInput,
      planningZoom: 15.5,
      flatRenderState: farCam.flatRenderState,
      projectionView: farCam.camera.cameraMatrix!,
      view: farCam.camera.view!,
      cameraEye: farCam.camera.eye,
      centerWorldMercator: farCam.centerWorldMercator,
    };
    updateSubsystem(subsystem, farCam.cssWidth, farCam.cssHeight);
    const missDist = subsystem.pick(farPt.x, farPt.y);
    expect(missDist?.kind).not.toBe("building");

    subsystem.destroy();
  });

  test("ModelTileMesh retains pickableModels, ModelTileRenderSubsystem exposes pickSnapshot(), and pick() handles landmark, photo, CC0, and landmarksOnly", () => {
    const tile15 = tileFromGeo(MV_LNG, MV_LAT, 15);
    const tileGeoCenter = tileLocalMetresToGeo(tile15, 500, 500);

    // Regex parser checks
    expect(parsePhotoModelOsmId("photo_osm_way_836474103")).toBe(836474103);
    expect(parsePhotoModelOsmId("photo_osm_relation_123456")).toBe(123456);
    expect(parsePhotoModelOsmId("photo_osm_node_98765")).toBe(98765);
    expect(parsePhotoModelOsmId("lmk_polygonia_gherkin_tower")).toBeUndefined();
    expect(parsePhotoModelOsmId("cc0_mv_civic_pavilion")).toBeUndefined();

    const meta: ModelTileMeta = {
      zoom: tile15.z,
      x: tile15.x,
      y: tile15.y,
      vertexCount: 9,
      indexCount: 9,
      boundsMinimum: [1400, 1400, 0],
      boundsMaximum: [2800, 2800, 320],
      positionMatrix: [1400, 0, 0, 0, 0, 1400, 0, 0, 0, 0, 320, 0, 1400, 1400, 0, 1],
      texture: { format: "rgba8", width: 4, height: 4, mipLevelCount: 1, layerCount: 1, blockEdge: 1, levels: [{ width: 4, height: 4, bytesPerRow: 16, rowsPerImage: 4, layerByteCount: 64, byteOffset: 0 }] },
      models: [
        {
          id: "lmk_polygonia_gherkin_tower",
          firstIndex: 0,
          indexCount: 3,
          boundsMinimum: [1450, 1850, 0],
          boundsMaximum: [1650, 2050, 300],
          latitude: 37.3902,
          longitude: -122.0812,
          altitudeMeters: 21.5,
        },
        {
          id: "photo_osm_way_836474103",
          firstIndex: 3,
          indexCount: 3,
          boundsMinimum: [1950, 1850, 0],
          boundsMaximum: [2150, 2050, 140],
          latitude: 37.3904,
          longitude: -122.0798,
          altitudeMeters: 19.2,
          // Omit primaryOsmId to prove regex fallback parses 836474103!
        },
        {
          id: "cc0_mv_civic_pavilion",
          firstIndex: 6,
          indexCount: 3,
          boundsMinimum: [2450, 1850, 0],
          boundsMaximum: [2650, 2050, 120],
          latitude: 37.3906,
          longitude: -122.0785,
          altitudeMeters: 18.8,
          primaryOsmId: 55112233,
        },
      ],
    };

    const device = makeFakeGpuDevice();
    const dummyBuf = device.createBuffer({ size: 64, usage: GPUBufferUsage.VERTEX });
    const dummyTex = device.createTexture({ size: [4, 4], format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING });
    const dummyGroup = device.createBindGroup({ layout: device.createBindGroupLayout({ entries: [] }), entries: [] });
    const mesh = new ModelTileMesh(meta, dummyBuf, dummyBuf, dummyBuf, dummyTex, dummyGroup, 64);

    expect(mesh.pickableModels).toHaveLength(3);
    expect(mesh.pickableModels[0]).toMatchObject({
      id: "lmk_polygonia_gherkin_tower",
      isLandmark: true,
      latitude: 37.3902,
      longitude: -122.0812,
      altitudeMeters: 21.5,
    });
    expect(mesh.pickableModels[0]!.primaryOsmId).toBeUndefined();
    expect(mesh.pickableModels[1]).toMatchObject({
      id: "photo_osm_way_836474103",
      isLandmark: false,
      primaryOsmId: 836474103,
    });
    expect(mesh.pickableModels[2]).toMatchObject({
      id: "cc0_mv_civic_pavilion",
      isLandmark: false,
      primaryOsmId: 55112233,
    });

    // Verify ModelTileRenderSubsystem.pickSnapshot() captures drawn tiles with exact tile-to-world & inverse matrices!
    const cam = makeCameraFrame({
      focusLng: tileGeoCenter.lng,
      focusLat: tileGeoCenter.lat,
      zoom: 15.5,
      distanceMeters: 420,
      pitchDeg: 45,
    });
    const fakeStore = {
      missingZooms: new Set<number>(),
      contents: () => ({ ready: [mesh], pending: [] }),
      heldContents: () => mesh,
      destroy: () => undefined,
    } as unknown as VersionedTileStore<ModelTileMesh>;
    const fakePipelines = {
      modelTileDrawLayout: device.createBindGroupLayout({ entries: [] }),
    } as unknown as ModelPipelines;
    const modelTileSubsystem = new ModelTileRenderSubsystem(
      device,
      fakePipelines,
      {} as StandingFrame,
      fakeStore,
      undefined,
      () => ({
        zooms: { minimumZoom: 14, mediumDetailZoom: 15, highDetailZoom: 18, detailSwitchMargin: 0.25 },
        riseSeconds: 0,
        depthBias: () => 0,
      }),
      () => ({
        renderSurfaceMode: "flat",
        planningZoom: 15.5,
        visibleTiles: [{ tile: tile15, worldWrap: 0 }],
        tileZoomLevel: 15,
        flatRenderState: cam.flatRenderState,
        projectionView: cam.camera.cameraMatrix!,
        timeSeconds: 10,
        standingBuildings: [],
        shadowFrameState: undefined,
      }),
      new SceneModelFrameState(),
      undefined,
      1,
    );
    modelTileSubsystem.update({ drawWidth: cam.cssWidth, drawHeight: cam.cssHeight, planningZoom: 15.5 } as Parameters<ModelTileRenderSubsystem["update"]>[0]);
    const liveSnap = modelTileSubsystem.pickSnapshot();
    expect(liveSnap.tiles).toHaveLength(1);
    expect(liveSnap.tiles[0]!.tileKey).toBe(tileKey(tile15));
    expect(liveSnap.tiles[0]!.landmarksOnly).toBe(false);
    expect(liveSnap.tiles[0]!.pickableModels).toHaveLength(3);

    // Wire pickSnapshot() into EndureWorldSubsystem.pick()
    const controller = new ImmersiveMapEndureController();
    let activeSnap: ModelTilePickSnapshot = liveSnap;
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
      timeSeconds: 10,
      tileZoomLevel: 15,
      relief: undefined,
      shadowFrameState: undefined,
      resolvedShadowFrameState: undefined,
      elevation: () => 20,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => activeSnap,
    };
    const endureSubsystem = makeTestSubsystem(controller, () => frameInput);
    updateSubsystem(endureSubsystem, cam.cssWidth, cam.cssHeight);

    const projectModelCenter = (entry: DrawnModelTilePickEntry, idx: number) => {
      const m = entry.pickableModels[idx]!;
      const cx = (m.boundsMin[0] + m.boundsMax[0]) * 0.5;
      const cy = (m.boundsMin[1] + m.boundsMax[1]) * 0.5;
      const cz = (m.boundsMin[2] + m.boundsMax[2]) * 0.5;
      const w = [0, 0, 0, 0];
      mat4TransformInto(w, entry.modelMatrix, cx, cy, cz, 1);
      return projectWorldToCss(w[0]!, w[1]!, w[2]!, cam.camera.cameraMatrix!, cam.cssWidth, cam.cssHeight);
    };

    // Hit landmark
    const pLmk = projectModelCenter(liveSnap.tiles[0]!, 0);
    const hitLmk = endureSubsystem.pick(pLmk.x, pLmk.y);
    expect(hitLmk).toMatchObject({
      kind: "building",
      tileKey: tileKey(tile15),
      seed: 0,
      modelId: "lmk_polygonia_gherkin_tower",
      landmarkSlug: "lmk_polygonia_gherkin_tower",
      lng: -122.0812,
      lat: 37.3902,
      elevation: 21.5,
    });
    if (hitLmk?.kind === "building") expect(hitLmk.osmId).toBeUndefined();

    // Hit photo archive model
    const pPhoto = projectModelCenter(liveSnap.tiles[0]!, 1);
    const hitPhoto = endureSubsystem.pick(pPhoto.x, pPhoto.y);
    expect(hitPhoto).toMatchObject({
      kind: "building",
      tileKey: tileKey(tile15),
      seed: 0,
      osmId: 836474103,
      modelId: "photo_osm_way_836474103",
      lng: -122.0798,
      lat: 37.3904,
      elevation: 19.2,
    });
    if (hitPhoto?.kind === "building") expect(hitPhoto.landmarkSlug).toBeUndefined();

    // Hit CC0 archive model
    const pCc0 = projectModelCenter(liveSnap.tiles[0]!, 2);
    const hitCc0 = endureSubsystem.pick(pCc0.x, pCc0.y);
    expect(hitCc0).toMatchObject({
      kind: "building",
      tileKey: tileKey(tile15),
      seed: 0,
      osmId: 55112233,
      modelId: "cc0_mv_civic_pavilion",
      lng: -122.0785,
      lat: 37.3906,
      elevation: 18.8,
    });
    if (hitCc0?.kind === "building") expect(hitCc0.landmarkSlug).toBeUndefined();

    // landmarksOnly = true filters out non-landmarks (photo & CC0) while keeping landmark pickable!
    activeSnap = {
      tiles: [{ ...liveSnap.tiles[0]!, landmarksOnly: true }],
    };
    const lmkOnlyHitLmk = endureSubsystem.pick(pLmk.x, pLmk.y);
    expect(lmkOnlyHitLmk?.kind).toBe("building");
    if (lmkOnlyHitLmk?.kind === "building") {
      expect(lmkOnlyHitLmk.landmarkSlug).toBe("lmk_polygonia_gherkin_tower");
    }
    const lmkOnlyMissPhoto = endureSubsystem.pick(pPhoto.x, pPhoto.y);
    expect(lmkOnlyMissPhoto?.kind).not.toBe("building");
    const lmkOnlyMissCc0 = endureSubsystem.pick(pCc0.x, pCc0.y);
    expect(lmkOnlyMissCc0?.kind).not.toBe("building");

    modelTileSubsystem.destroy();
    endureSubsystem.destroy();
  });

  test("nearest-hit competition across props, kit, archive, and procedural buildings", () => {
    const tile15 = tileFromGeo(MV_LNG, MV_LAT, 15);
    const sw = tileSouthWestGeo(tile15);
    const sizeM = tileSizeMetres(tile15);
    const centerGeo = tileLocalMetresToGeo(tile15, 500, 500);

    // Top-down vertical camera directly above (500, 500) so Z directly controls distance from camera (higher roof = nearer tWorld)!
    const cam = makeCameraFrame({
      focusLng: centerGeo.lng,
      focusLat: centerGeo.lat,
      zoom: 16.0,
      distanceMeters: 250,
      pitchDeg: 0,
    });

    const controller = new ImmersiveMapEndureController();
    const kitKey = tileKey(tile15);
    let modelSnap: ModelTilePickSnapshot = { tiles: [] };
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
      elevation: () => 20,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => modelSnap,
    };
    const subsystem = makeTestSubsystem(controller, () => frameInput);

    // Convert tile-local metres (500, 500) -> model-tile space (0..4096)
    const txCenter = (500 / sizeM) * 4096;
    const tyCenter = (500 / sizeM) * 4096;
    const halfTile = (15 / sizeM) * 4096;
    const toTileZ = (metres: number) => (metres / sizeM) * 4096;

    const setupHeights = (kitH: number, archiveH: number, procH: number) => {
      controller.upsertKitTileInstances(kitKey, {
        z: tile15.z,
        x: tile15.x,
        y: tile15.y,
        tileLat: sw.lat,
        tileLng: sw.lng,
        instances: makeKitInstanceBuffer([[500, 500, 0, 1001]]),
        ranges: [{ moduleKey: "kit/box", firstInstance: 0, instanceCount: 1 }],
        buildingSpans: [{ seed: 1001, osmId: 111111, minX: 485, minY: 485, minZ: 0, maxX: 515, maxY: 515, maxZ: kitH }],
      });
      controller.upsertProceduralBuildingTile({
        key: kitKey,
        z: tile15.z,
        x: tile15.x,
        y: tile15.y,
        tileLat: sw.lat,
        tileLng: sw.lng,
        vertices: makeProceduralBoxVertices(485, 485, 0, 515, 515, procH, 0),
        opaqueIndices: new Uint32Array([0, 1, 0]),
        contactIndices: new Uint32Array(0),
        buildingSpans: [{ seed: 2002, osmId: 222222, minX: 485, minY: 485, minZ: 0, maxX: 515, maxY: 515, maxZ: procH }],
      });
      modelSnap = {
        tiles: [
          makeDrawnModelTile(tile15, cam.flatRenderState, 0, [
            {
              id: "photo_osm_way_333333",
              firstIndex: 0,
              indexCount: 3,
              boundsMinimum: [txCenter - halfTile, tyCenter - halfTile, 0],
              boundsMaximum: [txCenter + halfTile, tyCenter + halfTile, toTileZ(archiveH)],
              latitude: centerGeo.lat,
              longitude: centerGeo.lng,
              altitudeMeters: 20,
              primaryOsmId: 333333,
            },
          ]),
        ],
      };
      updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    };

    const centerPx = cam.cssWidth * 0.5;
    const centerPy = cam.cssHeight * 0.5;

    // Case A: Kit tallest (50 m) -> kit wins!
    setupHeights(50, 30, 20);
    const hitKit = subsystem.pick(centerPx, centerPy);
    expect(hitKit?.kind).toBe("building");
    if (hitKit?.kind === "building") {
      expect(hitKit.osmId).toBe(111111);
      expect(hitKit.seed).toBe(1001);
      expect(hitKit.modelId).toBeUndefined();
    }

    // Case B: Archive tallest (60 m) -> archive wins!
    setupHeights(30, 60, 20);
    const hitArchive = subsystem.pick(centerPx, centerPy);
    expect(hitArchive?.kind).toBe("building");
    if (hitArchive?.kind === "building") {
      expect(hitArchive.osmId).toBe(333333);
      expect(hitArchive.modelId).toBe("photo_osm_way_333333");
      expect(hitArchive.seed).toBe(0);
    }

    // Case C: Procedural tallest (70 m) -> procedural wins!
    setupHeights(30, 40, 70);
    const hitProc = subsystem.pick(centerPx, centerPy);
    expect(hitProc?.kind).toBe("building");
    if (hitProc?.kind === "building") {
      expect(hitProc.osmId).toBe(222222);
      expect(hitProc.seed).toBe(2002);
      expect(hitProc.modelId).toBeUndefined();
    }

    // Case D: Instanced prop BEHIND the 70 m building (altitude 0..5 m) -> nearest building (70 m) wins!
    controller.registerInstancedAsset("bench_asset", {
      vertices: makePropCubeVertices(10, 5),
      indices: new Uint32Array([0, 1, 0]),
      boundingRadiusMeters: 12,
    });
    controller.setInstancedBatch("street_furniture", "bench_asset", [
      { id: "bench_behind", lng: centerGeo.lng, lat: centerGeo.lat, altitudeMeters: 0, radiusMeters: 12 },
    ]);
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const hitBuildingOverProp = subsystem.pick(centerPx, centerPy);
    expect(hitBuildingOverProp?.kind).toBe("building");
    if (hitBuildingOverProp?.kind === "building") {
      expect(hitBuildingOverProp.osmId).toBe(222222);
      expect(hitBuildingOverProp.seed).toBe(2002);
    }

    // Case E: Instanced prop IN FRONT OF the 70 m building (altitude 85..90 m) -> nearest prop wins!
    controller.setInstancedBatch("street_furniture", "bench_asset", [
      { id: "bench_front", lng: centerGeo.lng, lat: centerGeo.lat, altitudeMeters: 85, radiusMeters: 12 },
    ]);
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const hitPropFront = subsystem.pick(centerPx, centerPy);
    expect(hitPropFront?.kind).toBe("prop");
    if (hitPropFront?.kind === "prop") {
      expect(hitPropFront.batchKey).toBe("street_furniture");
      expect(hitPropFront.assetId).toBe("bench_asset");
      expect(hitPropFront.instanceId).toBe("bench_front");
      expect(hitPropFront.distanceMeters).toBeLessThan(hitBuildingOverProp!.distanceMeters);
    }

    subsystem.destroy();
  });

  test("tap priority: ray through building (procedural / kit / archive) with prop BEHIND building -> building wins", () => {
    const tile15 = tileFromGeo(MV_LNG, MV_LAT, 15);
    const sw = tileSouthWestGeo(tile15);
    const sizeM = tileSizeMetres(tile15);
    const focusGeo = tileLocalMetresToGeo(tile15, 500, 500);

    // Pitched 3D camera south of (500, 500) looking north (+Y) and downward at 55° pitch.
    // Camera eye is at roughly y = 500 - 140*sin(55°) ≈ 385 m, z = 140*cos(55°) ≈ 80 m.
    // A ray aimed at the midpoint of a foreground building at y = 470..500, z = 0..35
    // passes straight through that building and exits into a prop standing behind it at y = 528, z = 0..20.
    const cam = makeCameraFrame({
      focusLng: focusGeo.lng,
      focusLat: focusGeo.lat,
      zoom: 16.0,
      distanceMeters: 140,
      pitchDeg: 55,
    });
    const tileOrigin = geoToFlatWorld(sw.lng, sw.lat, cam.flatRenderState.pan, cam.flatRenderState.renderMapSize);

    // Pick a point on the prop behind the building (at x=500, y=528, z=10 m), and verify the same ray
    // pierces the foreground building box [485..515, 480..506, 0..36] first!
    const propGeo = tileLocalMetresToGeo(tile15, 500, 528);
    const propTargetWorldX = tileOrigin.x + 500 * tileOrigin.unitsPerMeter;
    const propTargetWorldY = tileOrigin.y + 528 * tileOrigin.unitsPerMeter;
    const propTargetWorldZ = 10 * tileOrigin.unitsPerMeter;
    const tapPt = projectWorldToCss(
      propTargetWorldX,
      propTargetWorldY,
      propTargetWorldZ,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );

    const controller = new ImmersiveMapEndureController();
    controller.registerInstancedAsset("kiosk_asset", {
      vertices: makePropCubeVertices(6, 12),
      indices: new Uint32Array([0, 1, 0]),
      boundingRadiusMeters: 15,
    });
    // Non-uniform scale + yaw rotation on the prop to verify affine world-ray distance invariance!
    controller.setInstancedBatch("props_behind", "kiosk_asset", [
      {
        id: "kiosk_behind",
        lng: propGeo.lng,
        lat: propGeo.lat,
        altitudeMeters: 0,
        scale: [1.5, 1.5, 1.8],
        yawDeg: 35,
        radiusMeters: 30,
      },
    ]);

    let modelSnap: ModelTilePickSnapshot = { tiles: [] };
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
      elevation: () => 20,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => modelSnap,
    };
    const subsystem = makeTestSubsystem(controller, () => frameInput);

    // Baseline: with no building in front, the exact same tap ray hits the prop behind.
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const baselineProp = subsystem.pick(tapPt.x, tapPt.y);
    expect(baselineProp?.kind).toBe("prop");
    if (baselineProp?.kind === "prop") {
      expect(baselineProp.instanceId).toBe("kiosk_behind");
    }
    const propDistMeters = baselineProp!.distanceMeters;

    const tKey = tileKey(tile15);
    const toTile = (m: number) => (m / sizeM) * 4096;

    // 1. Procedural building in front of prop -> procedural building wins!
    controller.upsertProceduralBuildingTile({
      key: tKey,
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: sw.lat,
      tileLng: sw.lng,
      vertices: makeProceduralBoxVertices(485, 480, 0, 515, 506, 36, 0),
      opaqueIndices: new Uint32Array([0, 1, 0]),
      contactIndices: new Uint32Array(0),
      buildingSpans: [{ seed: 7001, osmId: 700001, minX: 485, minY: 480, minZ: 0, maxX: 515, maxY: 506, maxZ: 36 }],
    });
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const hitProc = subsystem.pick(tapPt.x, tapPt.y);
    expect(hitProc?.kind).toBe("building");
    if (hitProc?.kind === "building") {
      expect(hitProc.osmId).toBe(700001);
      expect(hitProc.seed).toBe(7001);
      expect(hitProc.distanceMeters).toBeGreaterThan(0);
      expect(hitProc.distanceMeters).toBeLessThan(propDistMeters);
    }
    controller.removeProceduralBuildingTile(tKey);

    // 2. Kit building in front of prop -> kit building wins!
    controller.upsertKitTileInstances(tKey, {
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: sw.lat,
      tileLng: sw.lng,
      instances: makeKitInstanceBuffer([[500, 493, 0, 7002]]),
      ranges: [{ moduleKey: "kit/front", firstInstance: 0, instanceCount: 1 }],
      buildingSpans: [{ seed: 7002, osmId: 700002, minX: 485, minY: 480, minZ: 0, maxX: 515, maxY: 506, maxZ: 36 }],
    });
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const hitKit = subsystem.pick(tapPt.x, tapPt.y);
    expect(hitKit?.kind).toBe("building");
    if (hitKit?.kind === "building") {
      expect(hitKit.osmId).toBe(700002);
      expect(hitKit.seed).toBe(7002);
      expect(hitKit.distanceMeters).toBeGreaterThan(0);
      expect(hitKit.distanceMeters).toBeLessThan(propDistMeters);
    }
    controller.removeKitTileInstances(tKey);

    // 3. Archive model in front of prop -> archive model wins!
    modelSnap = {
      tiles: [
        makeDrawnModelTile(tile15, cam.flatRenderState, 0, [
          {
            id: "photo_osm_way_700003",
            firstIndex: 0,
            indexCount: 3,
            boundsMinimum: [toTile(485), toTile(480), 0],
            boundsMaximum: [toTile(515), toTile(506), toTile(36)],
            latitude: focusGeo.lat,
            longitude: focusGeo.lng,
            altitudeMeters: 20,
            primaryOsmId: 700003,
          },
        ]),
      ],
    };
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const hitArchive = subsystem.pick(tapPt.x, tapPt.y);
    expect(hitArchive?.kind).toBe("building");
    if (hitArchive?.kind === "building") {
      expect(hitArchive.osmId).toBe(700003);
      expect(hitArchive.modelId).toBe("photo_osm_way_700003");
      expect(hitArchive.distanceMeters).toBeGreaterThan(0);
      expect(hitArchive.distanceMeters).toBeLessThan(propDistMeters);
    }

    subsystem.destroy();
  });

  test("tap priority: ray hitting prop IN FRONT OF building (procedural / kit / archive) -> prop wins", () => {
    const tile15 = tileFromGeo(MV_LNG, MV_LAT, 15);
    const sw = tileSouthWestGeo(tile15);
    const sizeM = tileSizeMetres(tile15);
    const focusGeo = tileLocalMetresToGeo(tile15, 500, 500);

    // Camera at y ≈ 385 m, z ≈ 80 m looking north (+Y) toward (500, 500, 0).
    // A ray aimed at (500, 482, 16) enters the foreground prop at y=482 (z=16 m)
    // and continues into the background building [480..520, 492..532, 0..32] at y=492 (z≈9.4 m).
    const cam = makeCameraFrame({
      focusLng: focusGeo.lng,
      focusLat: focusGeo.lat,
      zoom: 16.0,
      distanceMeters: 140,
      pitchDeg: 55,
    });
    const tileOrigin = geoToFlatWorld(sw.lng, sw.lat, cam.flatRenderState.pan, cam.flatRenderState.renderMapSize);

    const propGeo = tileLocalMetresToGeo(tile15, 500, 482);
    const tapPt = projectWorldToCss(
      tileOrigin.x + 500 * tileOrigin.unitsPerMeter,
      tileOrigin.y + 482 * tileOrigin.unitsPerMeter,
      16 * tileOrigin.unitsPerMeter,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );

    const controller = new ImmersiveMapEndureController();
    controller.registerInstancedAsset("tree_front_asset", {
      vertices: makePropCubeVertices(5, 14),
      indices: new Uint32Array([0, 1, 0]),
      boundingRadiusMeters: 16,
    });

    const tKey = tileKey(tile15);
    const toTile = (m: number) => (m / sizeM) * 4096;

    let modelSnap: ModelTilePickSnapshot = { tiles: [] };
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
      elevation: () => 20,
      sceneModelsPickData: () => null,
      modelTilesPickData: () => modelSnap,
    };
    const subsystem = makeTestSubsystem(controller, () => frameInput);

    // Add background procedural, kit, and archive buildings behind the prop and verify baseline hits building without prop.
    controller.upsertProceduralBuildingTile({
      key: tKey,
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: sw.lat,
      tileLng: sw.lng,
      vertices: makeProceduralBoxVertices(480, 492, 0, 520, 532, 32, 0),
      opaqueIndices: new Uint32Array([0, 1, 0]),
      contactIndices: new Uint32Array(0),
      buildingSpans: [{ seed: 8001, osmId: 800001, minX: 480, minY: 492, minZ: 0, maxX: 520, maxY: 532, maxZ: 32 }],
    });
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const baselineProc = subsystem.pick(tapPt.x, tapPt.y);
    expect(baselineProc?.kind).toBe("building");
    if (baselineProc?.kind === "building") expect(baselineProc.osmId).toBe(800001);
    const procDistMeters = baselineProc!.distanceMeters;

    controller.upsertKitTileInstances(tKey, {
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: sw.lat,
      tileLng: sw.lng,
      instances: makeKitInstanceBuffer([[500, 512, 0, 8002]]),
      ranges: [{ moduleKey: "kit/back", firstInstance: 0, instanceCount: 1 }],
      buildingSpans: [{ seed: 8002, osmId: 800002, minX: 480, minY: 492, minZ: 0, maxX: 520, maxY: 532, maxZ: 32 }],
    });
    modelSnap = {
      tiles: [
        makeDrawnModelTile(tile15, cam.flatRenderState, 0, [
          {
            id: "photo_osm_way_800003",
            firstIndex: 0,
            indexCount: 3,
            boundsMinimum: [toTile(480), toTile(492), 0],
            boundsMaximum: [toTile(520), toTile(532), toTile(32)],
            latitude: focusGeo.lat,
            longitude: focusGeo.lng,
            altitudeMeters: 20,
            primaryOsmId: 800003,
          },
        ]),
      ],
    };

    // Place the prop IN FRONT OF all 3 building types (with non-uniform scale + yaw rotation) -> prop wins!
    controller.setInstancedBatch("props_front", "tree_front_asset", [
      {
        id: "tree_in_front",
        lng: propGeo.lng,
        lat: propGeo.lat,
        altitudeMeters: 0,
        scale: [1.4, 1.4, 1.6],
        yawDeg: 25,
        radiusMeters: 30,
      },
    ]);
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);
    const hitProp = subsystem.pick(tapPt.x, tapPt.y);
    expect(hitProp?.kind).toBe("prop");
    if (hitProp?.kind === "prop") {
      expect(hitProp.batchKey).toBe("props_front");
      expect(hitProp.assetId).toBe("tree_front_asset");
      expect(hitProp.instanceId).toBe("tree_in_front");
      expect(hitProp.distanceMeters).toBeGreaterThan(0);
      expect(hitProp.distanceMeters).toBeLessThan(procDistMeters);
    }

    // Also verify water / ground is checked LAST (only when neither prop nor building is hit)
    const emptyPt = projectWorldToCss(
      tileOrigin.x + 420 * tileOrigin.unitsPerMeter,
      tileOrigin.y + 490 * tileOrigin.unitsPerMeter,
      0,
      cam.camera.cameraMatrix!,
      cam.cssWidth,
      cam.cssHeight,
    );
    const hitGround = subsystem.pick(emptyPt.x, emptyPt.y);
    expect(hitGround?.kind).toBe("ground");

    subsystem.destroy();
  });

  test("Mountain View z15 scripted pick proof (Web Reference): 5 kit buildings + 3 archive/landmark models on Mountain View terrain relief", async () => {
    const tile15 = tileFromGeo(MV_LNG, MV_LAT, 15);
    const disp12 = tileParentAt(tile15, 12)!;
    const sw = tileSouthWestGeo(tile15);
    const sizeM = tileSizeMetres(tile15);
    const tileCenterGeo = tileLocalMetresToGeo(tile15, 480, 480);

    const settings = {
      ...daySettings.tiles.groundRelief,
      isEnabled: true,
      exaggeration: 1.5,
      appearZoom: 5,
      collapseZoom: 22,
      displacementMaximumZoom: 12,
    };
    const mvGrid = mountainViewTerrainGrid(64);
    const testRelief = makeTestRelief(settings, () => ({ metres: mvGrid }));
    expect(await loadUntil(testRelief, [disp12], () => testRelief.store.terrain(disp12) !== undefined)).toBe(true);

    const groundPlacements = [makePlaceTile<ResidentTile>({ tile: tile15 }, { tile: tile15, worldWrap: 0 }, { terrain: disp12, displacement: disp12 })];

    // Configure relief + pitched z15.5 Mountain View camera centred on the 8-building block (all < 600 m from camera)
    const initialCam = makeCameraFrame({
      focusLng: tileCenterGeo.lng,
      focusLat: tileCenterGeo.lat,
      zoom: 15.5,
      distanceMeters: 360,
      pitchDeg: 45,
    });
    testRelief.state.setFrame(15.5, initialCam.centerWorldMercator, undefined, true);
    testRelief.state.setWorldScale(initialCam.centerWorldMercator, initialCam.renderMapSize);
    testRelief.state.setActive(true);
    const datumM = testRelief.state.frame.elevation(initialCam.centerWorldMercator, 12) ?? 18.0;
    testRelief.state.setDatum(datumM);
    const relief = testRelief.state.frame;
    const tileGround = resolveEndureGroundRelief(tile15, groundPlacements, relief, 15)!;
    expect(tileGround).toBeDefined();

    const centerLiftM = tileGround.metresAtTileUV(480 / sizeM, 1 - 480 / sizeM);
    const cam = makeCameraFrame({
      focusLng: tileCenterGeo.lng,
      focusLat: tileCenterGeo.lat,
      focusZWorld: reliefLiftWorldZ(relief, centerLiftM),
      zoom: 15.5,
      distanceMeters: 360,
      pitchDeg: 45,
    });

    // 5 Kit buildings spread cleanly across the Mountain View z15 block (all well within 600 m of camera)
    const kitSpecs = [
      { osmId: 391042101, seed: 5101, cx: 360, cy: 400, halfW: 16, halfD: 14, heightM: 14 },
      { osmId: 391042102, seed: 5102, cx: 430, cy: 400, halfW: 15, halfD: 15, heightM: 18 },
      { osmId: 391042103, seed: 5103, cx: 500, cy: 400, halfW: 18, halfD: 14, heightM: 12 },
      { osmId: 391042104, seed: 5104, cx: 570, cy: 400, halfW: 14, halfD: 16, heightM: 16 },
      { osmId: 391042105, seed: 5105, cx: 400, cy: 485, halfW: 16, halfD: 15, heightM: 20 },
    ] as const;

    const kitSpans: EndureBuildingPickSpan[] = kitSpecs.map((k) => {
      const geo = tileLocalMetresToGeo(tile15, k.cx, k.cy);
      return {
        seed: k.seed,
        osmId: k.osmId,
        minX: k.cx - k.halfW,
        minY: k.cy - k.halfD,
        minZ: 0,
        maxX: k.cx + k.halfW,
        maxY: k.cy + k.halfD,
        maxZ: k.heightM,
        centerLng: geo.lng,
        centerLat: geo.lat,
        heightMeters: k.heightM,
      };
    });

    const controller = new ImmersiveMapEndureController();
    const tKey = tileKey(tile15);
    controller.upsertKitTileInstances(tKey, {
      z: tile15.z,
      x: tile15.x,
      y: tile15.y,
      tileLat: sw.lat,
      tileLng: sw.lng,
      instances: makeKitInstanceBuffer(kitSpecs.map((k) => [k.cx, k.cy, 0, k.seed] as const)),
      ranges: [{ moduleKey: "us/mv_kit_block", firstInstance: 0, instanceCount: kitSpecs.length }],
      buildingSpans: kitSpans,
    });

    // 3 Archive / landmark models on the northern row of the same Mountain View z15 tile
    const toTile = (m: number) => (m / sizeM) * 4096;
    const archiveSpecs = [
      {
        source: "landmark" as const,
        id: "lmk_polygonia_gherkin_tower",
        primaryOsmId: undefined as number | undefined,
        expectedOsmId: undefined as number | undefined,
        expectedLandmarkSlug: "lmk_polygonia_gherkin_tower" as string | undefined,
        cx: 485,
        cy: 560,
        halfW: 18,
        halfD: 18,
        heightM: 48,
      },
      {
        source: "photo" as const,
        id: "photo_osm_way_836474103",
        primaryOsmId: undefined as number | undefined, // parsed via regex fallback!
        expectedOsmId: 836474103 as number | undefined,
        expectedLandmarkSlug: undefined as string | undefined,
        cx: 560,
        cy: 550,
        halfW: 17,
        halfD: 15,
        heightM: 26,
      },
      {
        source: "cc0" as const,
        id: "cc0_mv_civic_pavilion",
        primaryOsmId: 77441122 as number | undefined,
        expectedOsmId: 77441122 as number | undefined,
        expectedLandmarkSlug: undefined as string | undefined,
        cx: 390,
        cy: 565,
        halfW: 16,
        halfD: 16,
        heightM: 22,
      },
    ] as const;

    const metaModels: ModelTileMeta["models"] = archiveSpecs.map((a, idx) => {
      const geo = tileLocalMetresToGeo(tile15, a.cx, a.cy);
      const elevM = tileGround.metresAtTileUV(a.cx / sizeM, 1 - a.cy / sizeM);
      return {
        id: a.id,
        firstIndex: idx * 3,
        indexCount: 3,
        boundsMinimum: [toTile(a.cx - a.halfW), toTile(a.cy - a.halfD), 0],
        boundsMaximum: [toTile(a.cx + a.halfW), toTile(a.cy + a.halfD), toTile(a.heightM)],
        latitude: geo.lat,
        longitude: geo.lng,
        altitudeMeters: elevM,
        ...(a.primaryOsmId === undefined ? {} : { primaryOsmId: a.primaryOsmId }),
      };
    });

    // Lift the model tile using the exact ModelTileRenderSubsystem relief formula (tile bounds midpoint)
    const minTileX = Math.min(...metaModels.map((m) => m.boundsMinimum[0]));
    const maxTileX = Math.max(...metaModels.map((m) => m.boundsMaximum[0]));
    const minTileY = Math.min(...metaModels.map((m) => m.boundsMinimum[1]));
    const maxTileY = Math.max(...metaModels.map((m) => m.boundsMaximum[1]));
    const tileMidU = Math.min(Math.max(((minTileX + maxTileX) * 0.5) / 4096, 0), 1);
    const tileMidV = Math.min(Math.max(1 - ((minTileY + maxTileY) * 0.5) / 4096, 0), 1);
    const modelTileLiftWorldZ = reliefLiftWorldZ(relief, tileGround.metresAtTileUV(tileMidU, tileMidV));

    const drawnModelTile = makeDrawnModelTile(tile15, cam.flatRenderState, modelTileLiftWorldZ, metaModels, false);
    const modelTilesSnap: ModelTilePickSnapshot = { tiles: [drawnModelTile] };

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
      planningZoom: 15.5,
      visibleTiles: [],
      groundPlacements,
      timeSeconds: 1,
      tileZoomLevel: 15,
      relief,
      shadowFrameState: undefined,
      resolvedShadowFrameState: undefined,
      elevation: (lng, lat) => {
        const [rx, ry] = ImmersiveMapProjection.worldMercator(lat * DEG2RAD, lng * DEG2RAD);
        return relief.elevation([rx, ry], 12) ?? datumM;
      },
      sceneModelsPickData: () => null,
      modelTilesPickData: () => modelTilesSnap,
    };

    const subsystem = makeTestSubsystem(controller, () => frameInput);
    updateSubsystem(subsystem, cam.cssWidth, cam.cssHeight);

    const tileOrigin = geoToFlatWorld(sw.lng, sw.lat, cam.flatRenderState.pan, cam.flatRenderState.renderMapSize);
    const storedKit = controller.kitTiles.tiles.get(tKey)!;
    const spanLiftsM = resolveKitTileSpanLiftsM(storedKit, tileGround)!;
    expect(spanLiftsM).not.toBeNull();

    const rows: string[] = [];
    rows.push(`Mountain View z15 Web Reference Scripted Pick Proof (tile ${tKey}, disp ${tileKey(disp12)}, datum ${datumM.toFixed(2)} m, exaggeration ${relief.strength}):`);
    rows.push("| # | Source | Expected ID | Picked kind | Picked osmId | Picked modelId | Picked landmarkSlug |");
    rows.push("|---|--------|-------------|-------------|--------------|----------------|---------------------|");

    let rowNum = 0;

    // Pick all 5 kit buildings at their lifted 3D world centres
    for (let i = 0; i < kitSpecs.length; i++) {
      rowNum += 1;
      const spec = kitSpecs[i]!;
      const liftWorldZ = reliefLiftWorldZ(relief, spanLiftsM[i]!);
      const wx = tileOrigin.x + spec.cx * tileOrigin.unitsPerMeter;
      const wy = tileOrigin.y + spec.cy * tileOrigin.unitsPerMeter;
      const wz = liftWorldZ + spec.heightM * 0.5 * tileOrigin.unitsPerMeter;
      const pt = projectWorldToCss(wx, wy, wz, cam.camera.cameraMatrix!, cam.cssWidth, cam.cssHeight);
      const hit: EndurePickResult | null = subsystem.pick(pt.x, pt.y);

      expect(hit?.kind).toBe("building");
      if (hit?.kind === "building") {
        expect(hit.tileKey).toBe(tKey);
        expect(hit.osmId).toBe(spec.osmId);
        expect(hit.seed).toBe(spec.seed);
        expect(hit.modelId).toBeUndefined();
        expect(hit.landmarkSlug).toBeUndefined();
        rows.push(
          `| ${rowNum} | kit | ${spec.osmId} | ${hit.kind} | ${hit.osmId ?? "—"} | ${hit.modelId ?? "—"} | ${hit.landmarkSlug ?? "—"} |`,
        );
      }
    }

    // Pick all 3 archive / landmark models at their lifted 3D world centres
    for (let i = 0; i < archiveSpecs.length; i++) {
      rowNum += 1;
      const spec = archiveSpecs[i]!;
      const pickModel = drawnModelTile.pickableModels[i]!;
      const cx = (pickModel.boundsMin[0] + pickModel.boundsMax[0]) * 0.5;
      const cy = (pickModel.boundsMin[1] + pickModel.boundsMax[1]) * 0.5;
      const cz = (pickModel.boundsMin[2] + pickModel.boundsMax[2]) * 0.5;
      const w = [0, 0, 0, 0];
      mat4TransformInto(w, drawnModelTile.modelMatrix, cx, cy, cz, 1);
      const pt = projectWorldToCss(w[0]!, w[1]!, w[2]!, cam.camera.cameraMatrix!, cam.cssWidth, cam.cssHeight);
      const hit: EndurePickResult | null = subsystem.pick(pt.x, pt.y);

      expect(hit?.kind).toBe("building");
      if (hit?.kind === "building") {
        expect(hit.tileKey).toBe(tKey);
        expect(hit.seed).toBe(0);
        expect(hit.osmId).toBe(spec.expectedOsmId);
        expect(hit.modelId).toBe(spec.id);
        expect(hit.landmarkSlug).toBe(spec.expectedLandmarkSlug);
        rows.push(
          `| ${rowNum} | ${spec.source} | ${spec.id} | ${hit.kind} | ${hit.osmId ?? "—"} | ${hit.modelId ?? "—"} | ${hit.landmarkSlug ?? "—"} |`,
        );
      }
    }

    console.log(rows.join("\n"));
    expect(rowNum).toBe(8);
    subsystem.destroy();
  });
});
