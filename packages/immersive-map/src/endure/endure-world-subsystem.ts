// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { Frustum } from "../camera/frustum.ts";
import { RenderCamera } from "../camera/render-camera.ts";
import type { ViewMode } from "../camera/view-mode.ts";
import { GeoScreenProjectionFrameConstants } from "../geo/geo-screen-projection-math.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { mat4Invert } from "../math/mat4-invert.ts";
import { mat4Multiply, mat4TransformInto, type Mat4 } from "../math/matrix.ts";
import type { Vec2, Vec3 } from "../math/vec.ts";
import type { FlatRenderState, ResolvedPresentationState } from "../presentation/resolved-presentation-state.ts";
import type { RenderLayer, RenderPassAvailability } from "../render/core/render-layer.ts";
import {
  type ArchiveModelFootprint,
  footprintContainsMercatorXYZ,
  footprintContainsMercatorXYZExpanded,
} from "../render/core/scene-model-frame-state.ts";
import type { FrameContext, FrameSetup, RenderSubsystem } from "../render/frame-engine.ts";
import { decodePngRgba } from "../scene-models/model-wasm.ts";
import type { ModelTilePickableModel } from "../scene-models/model-tiles/model-tile-mesh.ts";
import type { ModelTilePickSnapshot } from "../scene-models/model-tiles/model-tile-render-subsystem.ts";
import { SceneModelPickMath } from "../scene-models/selection/scene-model-pick-math.ts";
import type { SceneModelSelectionSnapshot } from "../scene-models/selection/scene-model-selection-snapshot.ts";
import mipSource from "../scene-models/shaders/scene-model-mip.wgsl?raw";
import { ShadowCascadeAtlas, type ShadowCascadeSlot } from "../shadows/shadow-cascade-atlas.ts";
import { ShadowFrameState } from "../shadows/shadow-frame-state.ts";
import type { ShadowGpuResources } from "../shadows/shadow-gpu-resources.ts";
import type { ShadowCasterKeyPlacement } from "../shadows/shadow-map-reuse-controller.ts";
import { ShadowUniformLayout } from "../shadows/shadow-uniform.ts";
import { TileSourceStencilPriority } from "../tile/drawers/depth-rank.ts";
import type { PlaceTile, ResidentTile } from "../tile/placement/place-tile.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import type { GroundReliefFrame } from "../tile/relief/frame/ground-relief-frame.ts";
import type { GpuReliefTexture } from "../tile/relief/frame/ground-relief-gpu.ts";
import { quartersAll } from "../tile/tile-quarters.ts";
import type { Tile } from "../tile/tile.ts";
import {
  ENDURE_BUILDING_VERTEX_FLOATS,
  estimateProceduralBuildingTileGpuBytes,
  estimateWaterTileGpuBytes,
  type ImmersiveMapEndureController,
  type StoredDynamicWaterMesh,
  type StoredInstancedAsset,
  type StoredInstancedBatch,
} from "./endure-controller.ts";
import {
  EndureKitTileRenderer,
  KIT_MAX_DRAW_DISTANCE_METRES,
  KIT_MINIMUM_ZOOM,
  kitTileAabbWithinDistance,
  resolveKitTileSpanLiftsM,
} from "./endure-kit-tiles.ts";
import { EndureMvtRouteOverlayRenderer } from "./endure-mvt-routes.ts";
import { EndureRasterOverlayRenderer, type EndureVisibleTileTarget } from "./endure-raster-overlay.ts";
import { EndureUserLocationRenderer } from "./endure-user-location.ts";
import {
  buildCloudDomeMesh,
  buildDrapedRouteMesh,
  buildLightningBoltVertices,
  buildOverlayVolumesMesh,
  buildingSpansHitExpanded,
  computeBuildingSpanBounds,
  computeInstancedBatchBounds,
  computeVertexAabb,
  computeVertexHorizontalRadiusXY,
  flatWorldToGeo,
  geoToFlatWorld,
  isEndureFoliageAssetId,
  isLowGroundcoverAssetId,
  isTileAabbVisibleInClip,
  parseTilePropKey,
  partitionAndSortTileQuarters,
  propBuildingClearanceRadiusMeters,
  propDensityShare,
  propThinnedCount,
  rayIntersectAabb,
  rayIntersectSphere,
  rayIntersectTriangle,
  reliefLiftWorldZ,
  reliefZFromMetres,
  resolveInstanceMaxDistance,
  screenPointToWorldRay,
  TILE_PROP_MAXIMUM_PER_TILE,
  tileAabbCenterXyDistance,
  tileAabbWithinXyDistance,
  tileAabbXyDistance,
  tileCenterGeo,
  tilePropDensityShare,
  tilePropDetailLevel,
  tilePropQuarterDetailLevel,
  tilePropQuarterDrawnCount,
  writeEndureInstanceRecord,
  writeTileLocalInstanceRecord,
  writeTileModelUniform,
  type BuildingSpanBounds,
  type InstancedBatchBounds,
  type LocalAabb,
} from "./endure-math.ts";
import {
  ENDURE_BUILDING_CAMERA_BYTES,
  ENDURE_BUILDING_LIFT_PAIR_BYTES,
  ENDURE_BUILDING_RELIEF_UNIFORM_BYTES,
  ENDURE_BUILDING_TILE_BYTES,
  ENDURE_KIT_CAMERA_BYTES,
  ENDURE_KIT_INSTANCE_BYTES,
  ENDURE_LIGHT_CAMERA_BYTES,
  ENDURE_LIGHT_INSTANCE_STRIDE,
  ENDURE_OVERLAY_CAMERA_BYTES,
  ENDURE_POST_UNIFORM_BYTES,
  ENDURE_WATER_CAMERA_BYTES,
  ENDURE_WATER_TILE_BYTES,
  ENDURE_WEATHER_CAMERA_BYTES,
  EndurePipelines,
} from "./endure-pipelines.ts";
import {
  ENDURE_RELIEF_UNIFORM_BYTES,
  EndureBuildingReliefLifts,
  EndurePropGroundCache,
  parseSlippyTileKey,
  resolveEndureGroundRelief,
  sampleEndureGroundMetresAtGeo,
  tileFromGeo,
  tileSizeMetres,
  type EndureBuildingTileLifts,
} from "./endure-relief-lifts.ts";
import type {
  EndureBuildingPickSpan,
  EndureGpuStats,
  EndureGroundContactErrorReport,
  EndureGroundContactSample,
  EndureInstanceInput,
  EndureMvtRouteHit,
  EndurePickResult,
  EndureTextureSource,
  EndureWeatherSpecies,
} from "./endure-types.ts";
import { ENDURE_ENVIRONMENT_UNIFORM_BYTES, writeEndureEnvironmentUniform } from "./endure-uniform.ts";

/** Frame inputs read by `EndureWorldSubsystem` once per rendered frame. */
export interface EndureWorldFrameInput {
  readonly renderSurfaceMode: ViewMode;
  readonly flatRenderState: FlatRenderState;
  readonly presentation: ResolvedPresentationState;
  readonly projectionView: Mat4;
  readonly view: Mat4;
  readonly cameraEye: Vec3;
  readonly cameraBearing: number;
  readonly cameraPitch?: number | undefined;
  readonly centerWorldMercator: Vec2;
  readonly drawWidth: number;
  readonly drawHeight: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly pixelsPerPoint: number;
  readonly planningZoom: number;
  readonly visibleTiles: readonly EndureVisibleTileTarget[];
  /** Active ground tile placements from `workingSet.update(...)` carrying exact `displacement` terrain bindings. */
  readonly groundPlacements?: readonly PlaceTile<ResidentTile>[] | undefined;
  readonly timeSeconds: number;
  readonly tileZoomLevel: number;
  readonly relief: GroundReliefFrame | undefined;
  readonly shadowFrameState: ShadowFrameState | undefined;
  readonly resolvedShadowFrameState: ShadowFrameState | undefined;
  readonly elevation: (lng: number, lat: number) => number | undefined;
  readonly sceneModelsPickData: () => SceneModelSelectionSnapshot | null;
  readonly modelTilesPickData?: () => ModelTilePickSnapshot | null;
  /**
   * Drawn archive-model 3D footprints for dynamic suppression of overlapping non-landmark
   * instanced props/trees (getter evaluated after `ModelTileRenderSubsystem.update()`, or array).
   */
  readonly modelFootprints?: readonly ArchiveModelFootprint[] | (() => readonly ArchiveModelFootprint[]) | undefined;
}

interface GpuBuildingTile {
  readonly key: string;
  readonly tile: Tile;
  readonly revision: number;
  readonly tileLat: number;
  readonly tileLng: number;
  readonly vertexBuffer: GPUBuffer;
  readonly opaqueIndexBuffer: GPUBuffer | null;
  readonly opaqueIndexCount: number;
  readonly contactIndexBuffer: GPUBuffer | null;
  readonly contactIndexCount: number;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformGroup: GPUBindGroup;
  readonly reliefUniformBuffer: GPUBuffer;
  readonly buildingAnchors: Float32Array | undefined;
  liftStorageBuffer: GPUBuffer | null;
  liftStorageCapacityFloats: number;
  liftUploadedKey: EndureBuildingTileLifts | null;
  reliefGroup: GPUBindGroup | null;
  reliefTextureId: number;
  reliefStorageBufferBound: GPUBuffer | null;
  activeReliefGroup: GPUBindGroup;
  lastLifts: EndureBuildingTileLifts | null;
  lastLiftMinWorldZ: number;
  lastLiftMaxWorldZ: number;
  readonly aabb: LocalAabb;
  readonly buildingSpans: readonly EndureBuildingPickSpan[];
  readonly spanBounds: BuildingSpanBounds | null;
  gpuBytes: number;
  lastOriginX: number;
  lastOriginY: number;
  lastOriginZ: number;
  lastUnitsPerMeter: number;
  lastZScale: number;
  lastUsedFrame: number;
}

interface GpuWaterTile {
  readonly key: string;
  readonly tile: Tile | null;
  readonly revision: number;
  readonly tileLat: number;
  readonly tileLng: number;
  readonly bodyTypes: readonly string[];
  readonly verticesCpu: Float32Array;
  readonly indicesCpu: Uint32Array;
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
  readonly uniformBuffer: GPUBuffer;
  readonly uniformGroup: GPUBindGroup;
  readonly reliefUniformBuffer: GPUBuffer;
  reliefGroup: GPUBindGroup | null;
  reliefTextureId: number;
  activeReliefGroup: GPUBindGroup;
  lastLiftWorldZ: number;
  readonly aabb: LocalAabb;
  readonly hasAnimatedWater: boolean;
  readonly waterAreaM2: number;
  readonly waterCentroidLocal: readonly [number, number, number];
  readonly waterRadiusM: number;
  readonly gpuBytes: number;
  lastOriginX: number;
  lastOriginY: number;
  lastOriginZ: number;
  lastUnitsPerMeter: number;
  lastZScale: number;
}

interface SharedInstancedTexture {
  readonly id: number;
  readonly key: string;
  readonly texture: GPUTexture;
  readonly group: GPUBindGroup;
  readonly bytes: number;
  refCount: number;
}

interface GpuInstancedAsset {
  readonly meshId: number;
  readonly texSortId: number;
  readonly assetId: string;
  readonly revision: number;
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
  readonly texture: GPUTexture | null;
  readonly sharedTexture: SharedInstancedTexture | null;
  readonly textureGroup: GPUBindGroup;
  readonly aabb: LocalAabb;
  /** Horizontal local half-extent `max_i hypot(v.x, v.y)` in metres (Z-up mesh space). */
  readonly localRadiusXZ: number;
  readonly boundingRadiusMeters: number;
  readonly maxDrawDistanceMeters: number | undefined;
  readonly gpuBytes: number;
}

interface TilePropCameraSlot {
  readonly key: string;
  readonly id: number;
  readonly camWorldBuffer: GPUBuffer;
  camWorldGroup: GPUBindGroup;
  readonly camNearBuffer: GPUBuffer;
  readonly camNearGroup: GPUBindGroup;
  readonly camFarBuffer: GPUBuffer;
  readonly camFarGroup: GPUBindGroup;
  lastComputedFrame: number;
  lastWorldUploadedFrame: number;
  lastShadowUploadedFrame: number;
  readonly eyeLocal: [number, number, number];
  readonly shadowOriginScale: [number, number, number, number];
  readonly pvTile: Mat4;
  readonly nearLightPvTile: Mat4;
  readonly farLightPvTile: Mat4;
  hasNearLightPv: boolean;
  hasFarLightPv: boolean;
}

interface SortedPropDraw {
  texSortId: number;
  meshId: number;
  camId: number;
  asset: GpuInstancedAsset | null;
  camGroup: GPUBindGroup | null;
  instGroup: GPUBindGroup | null;
  instanceCount: number;
}

interface VisibleInstancePickEntry {
  readonly batchKey: string;
  readonly assetId: string;
  readonly instanceIndex: number;
  readonly instance: EndureInstanceInput;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldZ: number;
  readonly unitsPerMeter: number;
  readonly radiusWorld: number;
}

interface TilePropQuarterGpu {
  readonly count: number;
  readonly buffer: GPUBuffer;
  readonly group: GPUBindGroup;
  readonly aabbMinX: number;
  readonly aabbMinY: number;
  readonly aabbMinZ: number;
  readonly aabbMaxX: number;
  readonly aabbMaxY: number;
  readonly aabbMaxZ: number;
  readonly gpuBytes: number;
  readonly instances: readonly EndureInstanceInput[];
}

interface TilePropBatchGpu {
  readonly tile: { readonly z: number; readonly x: number; readonly y: number };
  readonly tileLat: number;
  readonly tileLng: number;
  readonly camKey: string;
  readonly quarterStarts: readonly [number, number, number, number, number];
  quarters: [TilePropQuarterGpu | null, TilePropQuarterGpu | null, TilePropQuarterGpu | null, TilePropQuarterGpu | null];
  builtFootprintsKey: string;
  builtBuildingsKey: string;
  builtReliefKey: string;
  builtLocalRadiusXZ: number;
  quarterGpuBytes: number;
}

interface GpuInstancedBatch {
  readonly batchKey: string;
  assetId: string;
  lod1AssetId: string;
  activeDetailLevel: 0 | 1;
  revision: number;
  boundsAssetRevision: number;
  bounds: InstancedBatchBounds;
  buffer: GPUBuffer;
  capacity: number;
  group: GPUBindGroup;
  visibleCount: number;
  casterBuffer: GPUBuffer;
  casterCapacity: number;
  casterGroup: GPUBindGroup;
  casterCount: number;
  tileProp: TilePropBatchGpu | null;
  suppressedMask: Uint8Array | null;
  suppressedFootprintsKey: string;
  suppressedBuildingsKey: string;
  suppressedLocalRadiusXZ: number;
  rejectedByBuildingClearance: number;
  gpuBytes: number;
}

interface GpuDrapedRouteDraw {
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
  readonly overlayBuffer: GPUBuffer;
  readonly overlayGroup: GPUBindGroup;
  readonly gpuBytes: number;
}

const DEG2RAD = Math.PI / 180;
const INSTANCE_FLOATS = ENDURE_KIT_INSTANCE_BYTES / 4;
const MAX_BUILDING_TILE_UPLOADS_PER_FRAME = 1;
const MAX_BUILDING_TILE_UPLOAD_MS = 3;
const MAX_BUILDING_TILE_UPLOAD_BYTES = 8 * 1024 * 1024;
const MAX_INSTANCED_ASSET_TEXTURE_UPLOADS_PER_FRAME = 2;
const MAX_INSTANCED_ASSET_UPLOAD_MS = 5;

/**
 * WebGPU RenderSubsystem for all Endure 3D World layers:
 * - Procedural buildings (opaque + contact-shadow AO + shadow casters)
 * - Ground water & dynamic T7 spectral water meshes
 * - Instanced kits, Koppen trees, props & landmarks (with 450m/600m/4500m culling & shadows)
 * - Volumetric weather (3600 GPU precip quads, cloud strata dome, additive lightning bolts)
 * - Terrain-draped 3D mitered routes & extruded 3D overlay volumes
 * - Optional fullscreen depth SSAO + separable Gaussian emissive bloom post-processing
 */
const MAX_LAMP_LIGHTS = 2048;

type LampLightKind = "street" | "stadium";

function classifyLampAssetId(assetId: string): LampLightKind | undefined {
  const lower = assetId.toLowerCase();
  if (lower.includes("stadium_lamp") || lower.includes("stadium-lamp") || lower.includes("floodlight")) {
    return "stadium";
  }
  if ((lower.includes("lamp") || lower.includes("streetlight")) && !lower.includes("clamp")) {
    return "street";
  }
  return undefined;
}

function reflectZProjectionView(out: Float32Array, pv: ArrayLike<number>, planeZ: number): void {
  const twoZ = 2 * planeZ;
  for (let i = 0; i < 16; i++) out[i] = pv[i]!;
  for (let r = 0; r < 4; r++) {
    const m2 = pv[8 + r]!;
    out[8 + r] = -m2;
    out[12 + r] = pv[12 + r]! + twoZ * m2;
  }
}

function unprojectNdc(invPv: ArrayLike<number>, nx: number, ny: number, nz: number): [number, number, number] {
  const x = invPv[0]! * nx + invPv[4]! * ny + invPv[8]! * nz + invPv[12]!;
  const y = invPv[1]! * nx + invPv[5]! * ny + invPv[9]! * nz + invPv[13]!;
  const z = invPv[2]! * nx + invPv[6]! * ny + invPv[10]! * nz + invPv[14]!;
  const w = invPv[3]! * nx + invPv[7]! * ny + invPv[11]! * nz + invPv[15]!;
  const invW = Math.abs(w) > 1e-12 ? 1 / w : 1;
  return [x * invW, y * invW, z * invW];
}

function computeWaterSurfaceStats(
  vertices: Float32Array,
  indices: Uint32Array,
): { hasAnimatedWater: boolean; waterAreaM2: number; waterCentroidLocal: [number, number, number]; waterRadiusM: number } {
  const vertCount = Math.floor(vertices.length / 10);
  let hasAnimatedWater = false;
  let areaSum = 0;
  let cxSum = 0;
  let cySum = 0;
  let czSum = 0;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let t = 0; t + 2 < indices.length; t += 3) {
    const i0 = indices[t]!;
    const i1 = indices[t + 1]!;
    const i2 = indices[t + 2]!;
    if (i0 >= vertCount || i1 >= vertCount || i2 >= vertCount) continue;
    const b0 = i0 * 10;
    const matId = Math.floor(Math.max(vertices[b0 + 9]!, 0) + 0.5);
    if (matId !== 16 && matId !== 17 && matId !== 39 && matId !== 40 && matId !== 41) continue;
    hasAnimatedWater = true;
    const b1 = i1 * 10;
    const b2 = i2 * 10;
    const x0 = vertices[b0]!;
    const y0 = vertices[b0 + 1]!;
    const z0 = vertices[b0 + 2]!;
    const x1 = vertices[b1]!;
    const y1 = vertices[b1 + 1]!;
    const z1 = vertices[b1 + 2]!;
    const x2 = vertices[b2]!;
    const y2 = vertices[b2 + 1]!;
    const z2 = vertices[b2 + 2]!;
    const e1x = x1 - x0;
    const e1y = y1 - y0;
    const e1z = z1 - z0;
    const e2x = x2 - x0;
    const e2y = y2 - y0;
    const e2z = z2 - z0;
    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const area = 0.5 * Math.hypot(cx, cy, cz);
    if (!(area > 1e-6) || !Number.isFinite(area)) continue;
    areaSum += area;
    cxSum += ((x0 + x1 + x2) / 3) * area;
    cySum += ((y0 + y1 + y2) / 3) * area;
    czSum += ((z0 + z1 + z2) / 3) * area;
    if (x0 < minX) minX = x0;
    if (x0 > maxX) maxX = x0;
    if (x1 < minX) minX = x1;
    if (x1 > maxX) maxX = x1;
    if (x2 < minX) minX = x2;
    if (x2 > maxX) maxX = x2;
    if (y0 < minY) minY = y0;
    if (y0 > maxY) maxY = y0;
    if (y1 < minY) minY = y1;
    if (y1 > maxY) maxY = y1;
    if (y2 < minY) minY = y2;
    if (y2 > maxY) maxY = y2;
  }
  if (!(areaSum > 1e-3)) {
    return { hasAnimatedWater, waterAreaM2: 0, waterCentroidLocal: [0, 0, 0], waterRadiusM: 0 };
  }
  return {
    hasAnimatedWater,
    waterAreaM2: areaSum,
    waterCentroidLocal: [cxSum / areaSum, cySum / areaSum, czSum / areaSum],
    waterRadiusM: 0.5 * Math.hypot(maxX - minX, maxY - minY),
  };
}

export class EndureWorldSubsystem implements RenderSubsystem {
  readonly name = "EndureWorld";
  readonly layers: readonly RenderLayer[] = ["buildingExtrusion", "sceneModels", "appLayers", "horizon", "pins", "shadowCasters", "farShadowCasters"];

  private readonly device: GPUDevice;
  private readonly colorFormat: GPUTextureFormat;
  private readonly pipelines: EndurePipelines;
  private readonly shadowResources: ShadowGpuResources | undefined;
  private shadowMapGeneration = -1;
  private readonly shadowUniformBuffer: GPUBuffer;
  private shadowMapWorldView: GPUTextureView;
  private readonly shadowMapFallbackTex: GPUTexture;
  private readonly shadowMapFallbackView: GPUTextureView;
  private readonly shadowComparisonSampler: GPUSampler;
  private readonly ownsFallbackShadowUniform: boolean;
  private readonly waterReflFallbackTex: GPUTexture;
  private readonly waterReflFallbackView: GPUTextureView;
  private waterReflectionActive = false;
  private waterReflColorTex: GPUTexture | null = null;
  private waterReflDepthTex: GPUTexture | null = null;
  private waterReflWidth = 0;
  private waterReflHeight = 0;
  private waterReflFrameGroup: GPUBindGroup | null = null;
  private buildingReflCameraBuffer: GPUBuffer | null = null;
  private buildingReflGroup: GPUBindGroup | null = null;
  private kitReflCameraBuffer: GPUBuffer | null = null;
  private kitReflGroup: GPUBindGroup | null = null;
  private readonly mirrorPvScratch = new Float32Array(16);
  private readonly invPvScratch = new Float64Array(16);
  private waterReflMirrorEye: [number, number, number] = [0, 0, 0];
  private waterReflClipZ = 0;
  private waterReflMetersPerUnit = 1;
  private modelTilesReflectionEncoder:
    | ((
        pass: GPURenderPassEncoder,
        mirrorPV: Float32Array,
        mirrorEye: readonly [number, number, number],
        waterClipZ: number,
        cameraEye: readonly [number, number, number],
        metersPerUnit: number,
      ) => void)
    | null = null;

  // Night lamp light pools (`endure-lights.wgsl`)
  private readonly lightCameraBuffer: GPUBuffer;
  private readonly lightCameraStaging = new Float32Array(ENDURE_LIGHT_CAMERA_BYTES / 4);
  private lightInstanceBuffer: GPUBuffer | null = null;
  private lightInstanceCapacity = 0;
  private lightInstanceCount = 0;
  private lightScratch = new Float32Array(0);
  private readonly rasterOverlays: EndureRasterOverlayRenderer;
  private readonly mvtRouteOverlays: EndureMvtRouteOverlayRenderer;
  private readonly userLocationOverlay: EndureUserLocationRenderer;
  private readonly kitTilesRenderer: EndureKitTileRenderer;

  // Shared GPU uniform buffers
  private readonly envUniformBuffer: GPUBuffer;
  private readonly envStaging = new Float32Array(ENDURE_ENVIRONMENT_UNIFORM_BYTES / 4);

  private readonly buildingWorldCameraBuffer: GPUBuffer;
  private readonly buildingNearShadowCameraBuffer: GPUBuffer;
  private readonly buildingFarShadowCameraBuffer: GPUBuffer;
  private readonly buildingCameraStaging = new Float32Array(ENDURE_BUILDING_CAMERA_BYTES / 4);
  private readonly buildingTileStaging = new Float32Array(ENDURE_BUILDING_TILE_BYTES / 4);

  private readonly kitWorldCameraBuffer: GPUBuffer;
  private readonly kitNearShadowCameraBuffer: GPUBuffer;
  private readonly kitFarShadowCameraBuffer: GPUBuffer;

  private readonly waterCameraBuffer: GPUBuffer;
  private readonly waterCameraStaging = new Float32Array(ENDURE_WATER_CAMERA_BYTES / 4);
  private readonly waterTileStaging = new Float32Array(ENDURE_WATER_TILE_BYTES / 4);

  private readonly weatherCameraBuffer: GPUBuffer;
  private readonly weatherCameraStaging = new Float32Array(ENDURE_WEATHER_CAMERA_BYTES / 4);
  private readonly weatherFrameGroup: GPUBindGroup;
  private readonly cloudVertexBuffer: GPUBuffer;
  private readonly cloudIndexBuffer: GPUBuffer;
  private readonly cloudIndexCount: number;
  private lightningVertexBuffer: GPUBuffer | null = null;
  private lightningVertexCount = 0;
  private lightningGpuBytes = 0;

  private readonly volumeOverlayCameraBuffer: GPUBuffer;
  private readonly volumeOverlayGroup: GPUBindGroup;
  private readonly overlayCameraStaging = new Float32Array(ENDURE_OVERLAY_CAMERA_BYTES / 4);
  private routeDraws: GpuDrapedRouteDraw[] = [];
  private volumeVertexBuffer: GPUBuffer | null = null;
  private volumeIndexBuffer: GPUBuffer | null = null;
  private volumeIndexCount = 0;
  private volumeGpuBytes = 0;
  private lastRoutesKey = "";
  private lastVolumesKey = "";

  // Post-processing resources
  private readonly ssaoUniformBuffer: GPUBuffer;
  private readonly bloomHUniformBuffer: GPUBuffer;
  private readonly bloomVUniformBuffer: GPUBuffer;
  private readonly bloomCompUniformBuffer: GPUBuffer;
  private readonly postStaging = new Float32Array(ENDURE_POST_UNIFORM_BYTES / 4);
  private bloomTexA: GPUTexture | null = null;
  private bloomTexB: GPUTexture | null = null;
  private bloomWidth = 0;
  private bloomHeight = 0;
  private postGpuBytes = 0;

  // Fallback & building textures + relief fallback resources
  private readonly defaultWhiteTex: GPUTexture;
  private readonly defaultBlackTex: GPUTexture;
  private readonly fallbackReliefTex: GPUTexture;
  private readonly fallbackReliefView: GPUTextureView;
  private readonly fallbackReliefUniformBuffer: GPUBuffer;
  private readonly fallbackBuildingLiftsBuffer: GPUBuffer;
  private readonly fallbackBuildingReliefGroup: GPUBindGroup;
  private readonly fallbackReliefSubrectGroup: GPUBindGroup;
  private readonly reliefUniformStaging = new Float32Array(ENDURE_RELIEF_UNIFORM_BYTES / 4);
  private readonly buildingReliefLifts = new EndureBuildingReliefLifts<GpuBuildingTile>();
  private readonly propGroundCache = new EndurePropGroundCache();
  private paletteTex: GPUTexture | null = null;
  private facadeAtlasTex: GPUTexture | null = null;
  private buildingTexturesRevision = -1;
  private buildingTexturesBytes = 0;
  private buildingWorldGroup: GPUBindGroup;
  private buildingNearShadowGroup: GPUBindGroup;
  private buildingFarShadowGroup: GPUBindGroup;
  private readonly srgbMipLayout: GPUBindGroupLayout;
  private readonly srgbMipSampler: GPUSampler;
  private srgbMipPipelineState: GPURenderPipeline | undefined;
  private readonly srgbMipPromise: Promise<void>;
  private readonly pendingSrgbMips = new Map<GPUTexture, { readonly label: string; readonly levels: number }>();
  private readonly pipelinesReadyPromise: Promise<void>;
  private frameCounter = 0;

  private kitWorldGroup: GPUBindGroup;
  private readonly kitNearShadowGroup: GPUBindGroup;
  private readonly kitFarShadowGroup: GPUBindGroup;
  private readonly waterFrameGroup: GPUBindGroup;

  // Dynamic GPU collections
  private readonly buildingTiles = new Map<string, GpuBuildingTile>();
  private readonly kitSpanBoundsCache = new WeakMap<object, BuildingSpanBounds | null>();
  private readonly waterTiles = new Map<string, GpuWaterTile>();
  private readonly dynamicWaterTiles = new Map<string, GpuWaterTile>();
  private readonly sharedInstancedTextures = new Map<string, SharedInstancedTexture>();
  private nextSharedTextureId = 1;
  private nextInstancedMeshId = 1;
  private readonly instancedAssets = new Map<string, GpuInstancedAsset>();
  private readonly instancedBatches = new Map<string, GpuInstancedBatch>();
  private readonly tilePropCameras = new Map<string, TilePropCameraSlot>();
  private nextTilePropCameraId = 1;
  private readonly sortedPropDrawPool: SortedPropDraw[] = [];
  private sortedPropDrawPoolCursor = 0;
  private readonly sortedPropWorldDraws: SortedPropDraw[] = [];
  private readonly sortedPropNearShadowDraws: SortedPropDraw[] = [];
  private readonly sortedPropFarShadowDraws: SortedPropDraw[] = [];
  private drawnInstancedPropCountLastFrame = 0;
  private drawnInstancedTriangleCountLastFrame = 0;
  private instancedBatchRebuildsTotalCount = 0;
  private readonly tileModelMatScratch: Mat4 = new Float64Array(16);
  private visiblePickProps: VisibleInstancePickEntry[] = [];
  private readonly pickRecordScratch = new Float32Array(INSTANCE_FLOATS);
  private readonly pickModelScratch: Mat4 = new Float64Array(16);

  // Reusable staging & frustum scratch
  private readonly frustum = new Frustum();
  private readonly shadowFrustum = new Frustum();
  private readonly gpuPvScratch: Mat4 = new Float64Array(16);
  private instanceStaging = new Float32Array(256 * INSTANCE_FLOATS);
  private casterStaging = new Float32Array(256 * INSTANCE_FLOATS);
  private waterAnchorMercator: [number, number] | null = null;

  // Shadow gate & reuse tracking
  private shadowGeometryRevision = 0;
  private shadowSentinel: ShadowCasterKeyPlacement | null = null;
  private lastShadowReliefSignature = "";
  private activeHasShadowCasters = false;
  private activeHasDynamicShadowCasters = false;

  // Last frame snapshot for CPU picking & active draw flags
  private lastInput: EndureWorldFrameInput | null = null;
  private isFlatThisFrame = false;
  private activeWeatherSpecies: number = -1;
  private activeWeatherIntensity = 0;
  private activeParticleCount = 0;
  private activeCloudCover = 0;
  private activeLightningFlash = 0;
  private baseGpuBytes = 0;
  private destroyed = false;

  private readonly requestFrameCallback: () => void;

  constructor(
    context: TilePipelineContext,
    private readonly controller: ImmersiveMapEndureController,
    private readonly input: () => EndureWorldFrameInput | undefined,
    onAsyncOverlayReady: () => void = () => undefined,
    shadowResources?: ShadowGpuResources,
  ) {
    const { device } = context;
    this.device = device;
    this.colorFormat = context.colorFormat;
    this.requestFrameCallback = onAsyncOverlayReady;
    this.pipelines = new EndurePipelines(context);

    this.shadowMapFallbackTex = device.createTexture({
      label: "endure shadow map fallback",
      size: [1, 1, 2],
      format: ShadowCascadeAtlas.depthFormat,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.shadowMapFallbackView = this.shadowMapFallbackTex.createView({ dimension: "2d-array", baseArrayLayer: 0, arrayLayerCount: 2 });
    this.shadowResources = shadowResources;
    if (shadowResources !== undefined) {
      this.shadowUniformBuffer = shadowResources.shadowUniformBuffer;
      this.shadowMapWorldView = shadowResources.shadowMapView;
      this.shadowMapGeneration = shadowResources.generation;
      this.shadowComparisonSampler = shadowResources.comparisonSampler;
      this.ownsFallbackShadowUniform = false;
    } else {
      this.shadowUniformBuffer = createUniform(device, "endure shadow fallback ubo", ShadowUniformLayout.byteLength);
      this.shadowMapWorldView = this.shadowMapFallbackView;
      this.shadowComparisonSampler = device.createSampler({
        label: "endure shadow fallback cmp",
        compare: "less-equal",
        minFilter: "linear",
        magFilter: "linear",
      });
      this.ownsFallbackShadowUniform = true;
    }
    this.waterReflFallbackTex = createSolidTexture(device, "endure water refl fallback 1x1", [0, 0, 0, 0]);
    this.waterReflFallbackView = this.waterReflFallbackTex.createView();
    this.lightCameraBuffer = createUniform(device, "endure light cam", ENDURE_LIGHT_CAMERA_BYTES);
    this.rasterOverlays = new EndureRasterOverlayRenderer(context, onAsyncOverlayReady);
    this.mvtRouteOverlays = new EndureMvtRouteOverlayRenderer(context, onAsyncOverlayReady);
    this.userLocationOverlay = new EndureUserLocationRenderer(context, onAsyncOverlayReady);

    this.srgbMipLayout = device.createBindGroupLayout({
      label: "endure srgb mip",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    this.srgbMipSampler = device.createSampler({ label: "endure srgb mip", minFilter: "linear", magFilter: "linear" });
    this.srgbMipPromise = this.prewarmSrgbMip();

    // Prewarm ALL Endure render pipelines asynchronously immediately on creation
    // (before 3D is toggled on) so toggling 3D never stalls a frame.
    this.pipelinesReadyPromise = Promise.all([
      this.pipelines.prewarm(() => {
        if (this.destroyed) return;
        this.shadowGeometryRevision += 1;
        this.shadowSentinel = null;
        this.requestFrameCallback();
      }),
      this.srgbMipPromise,
      this.rasterOverlays.prewarm(),
      this.mvtRouteOverlays.prewarm(),
      this.userLocationOverlay.prewarm(),
    ]).then(() => undefined);

    this.envUniformBuffer = device.createBuffer({
      label: "endure environment",
      size: ENDURE_ENVIRONMENT_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });

    this.buildingWorldCameraBuffer = createUniform(device, "endure building world cam", ENDURE_BUILDING_CAMERA_BYTES);
    this.buildingNearShadowCameraBuffer = createUniform(device, "endure building near shadow cam", ENDURE_BUILDING_CAMERA_BYTES);
    this.buildingFarShadowCameraBuffer = createUniform(device, "endure building far shadow cam", ENDURE_BUILDING_CAMERA_BYTES);

    this.kitWorldCameraBuffer = createUniform(device, "endure kit world cam", ENDURE_KIT_CAMERA_BYTES);
    this.kitNearShadowCameraBuffer = createUniform(device, "endure kit near shadow cam", ENDURE_KIT_CAMERA_BYTES);
    this.kitFarShadowCameraBuffer = createUniform(device, "endure kit far shadow cam", ENDURE_KIT_CAMERA_BYTES);

    this.waterCameraBuffer = createUniform(device, "endure water cam", ENDURE_WATER_CAMERA_BYTES);
    this.weatherCameraBuffer = createUniform(device, "endure weather cam", ENDURE_WEATHER_CAMERA_BYTES);
    this.volumeOverlayCameraBuffer = createUniform(device, "endure volume overlay cam", ENDURE_OVERLAY_CAMERA_BYTES);

    this.ssaoUniformBuffer = createUniform(device, "endure post ssao", ENDURE_POST_UNIFORM_BYTES);
    this.bloomHUniformBuffer = createUniform(device, "endure post bloom H", ENDURE_POST_UNIFORM_BYTES);
    this.bloomVUniformBuffer = createUniform(device, "endure post bloom V", ENDURE_POST_UNIFORM_BYTES);
    this.bloomCompUniformBuffer = createUniform(device, "endure post bloom composite", ENDURE_POST_UNIFORM_BYTES);

    this.defaultWhiteTex = createSolidTexture(device, "endure white 1x1", [255, 255, 255, 255]);
    this.defaultBlackTex = createSolidTexture(device, "endure black 1x1", [0, 0, 0, 255]);
    this.fallbackReliefTex = createZeroR16FloatTexture(device, "endure relief fallback 1x1");
    this.fallbackReliefView = this.fallbackReliefTex.createView();
    this.fallbackReliefUniformBuffer = createUniform(device, "endure relief fallback ubo", ENDURE_RELIEF_UNIFORM_BYTES);
    this.fallbackBuildingLiftsBuffer = device.createBuffer({
      label: "endure building lifts fallback",
      size: ENDURE_BUILDING_LIFT_PAIR_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.fallbackBuildingReliefGroup = device.createBindGroup({
      label: "endure building relief fallback",
      layout: this.pipelines.buildingReliefLayout,
      entries: [
        { binding: 0, resource: { buffer: this.fallbackBuildingLiftsBuffer } },
        { binding: 1, resource: { buffer: this.fallbackReliefUniformBuffer } },
        { binding: 2, resource: this.fallbackReliefView },
        { binding: 3, resource: this.pipelines.linearSampler },
      ],
    });
    this.fallbackReliefSubrectGroup = device.createBindGroup({
      label: "endure relief subrect fallback",
      layout: this.pipelines.reliefSubrectLayout,
      entries: [
        { binding: 0, resource: { buffer: this.fallbackReliefUniformBuffer } },
        { binding: 1, resource: this.fallbackReliefView },
        { binding: 2, resource: this.pipelines.linearSampler },
      ],
    });

    const dome = buildCloudDomeMesh(16, 32);
    this.cloudVertexBuffer = createDataBuffer(device, "endure cloud dome vb", dome.vertices, GPUBufferUsage.VERTEX);
    this.cloudIndexBuffer = createDataBuffer(device, "endure cloud dome ib", dome.indices, GPUBufferUsage.INDEX);
    this.cloudIndexCount = dome.indices.length;

    this.buildingWorldGroup = this.makeBuildingFrameGroup(this.buildingWorldCameraBuffer, true);
    this.buildingNearShadowGroup = this.makeBuildingFrameGroup(this.buildingNearShadowCameraBuffer, false);
    this.buildingFarShadowGroup = this.makeBuildingFrameGroup(this.buildingFarShadowCameraBuffer, false);

    this.kitWorldGroup = this.makeKitFrameGroup(this.kitWorldCameraBuffer, true);
    this.kitNearShadowGroup = this.makeKitFrameGroup(this.kitNearShadowCameraBuffer, false);
    this.kitFarShadowGroup = this.makeKitFrameGroup(this.kitFarShadowCameraBuffer, false);
    const defaultWhiteKitGroup = device.createBindGroup({
      label: "endure kit white palette",
      layout: this.pipelines.kitTextureLayout,
      entries: [
        { binding: 0, resource: this.defaultWhiteTex.createView() },
        { binding: 1, resource: this.pipelines.nearestSampler },
      ],
    });
    this.kitTilesRenderer = new EndureKitTileRenderer(
      device,
      this.pipelines,
      this.controller.kitTiles,
      defaultWhiteKitGroup,
      this.fallbackReliefSubrectGroup,
      this.fallbackReliefView,
      this.pipelines.linearSampler,
      (label, source) => this.uploadSrgbMipmappedTexture(label, source),
      (tex) => {
        this.pendingSrgbMips.delete(tex);
      },
    );

    this.waterFrameGroup = device.createBindGroup({
      label: "endure water frame",
      layout: this.pipelines.waterFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.waterCameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
        { binding: 2, resource: this.waterReflFallbackView },
        { binding: 3, resource: this.pipelines.linearSampler },
      ],
    });

    this.weatherFrameGroup = device.createBindGroup({
      label: "endure weather frame",
      layout: this.pipelines.weatherFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.weatherCameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
      ],
    });

    this.volumeOverlayGroup = device.createBindGroup({
      label: "endure volume overlay frame",
      layout: this.pipelines.overlayFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.volumeOverlayCameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
      ],
    });

    this.baseGpuBytes =
      ENDURE_ENVIRONMENT_UNIFORM_BYTES +
      ENDURE_BUILDING_CAMERA_BYTES * 3 +
      ENDURE_KIT_CAMERA_BYTES * 3 +
      ENDURE_WATER_CAMERA_BYTES +
      ENDURE_WEATHER_CAMERA_BYTES +
      ENDURE_OVERLAY_CAMERA_BYTES +
      ENDURE_POST_UNIFORM_BYTES * 4 +
      dome.vertices.byteLength +
      dome.indices.byteLength +
      8;
  }

  /**
   * Synchronous resident + pending GPU memory allocated solely for procedural
   * buildings and water tiles, in bytes. Reflects removals and pending upserts
   * immediately before the next frame renders so LRU budget enforcement stops
   * the instant the budget is satisfied.
   */
  getBuildingAndWaterGpuBytes(): number {
    if (this.destroyed) return 0;
    let total = this.buildingTexturesBytes > 0 ? this.buildingTexturesBytes : this.controller.pendingProceduralBuildingTexturesBytes;
    for (const [key, stored] of this.controller.proceduralBuildingTiles) {
      const gpu = this.buildingTiles.get(key);
      if (gpu !== undefined && gpu.revision === stored.revision) {
        total += gpu.gpuBytes;
      } else {
        total += estimateProceduralBuildingTileGpuBytes(stored.input);
      }
    }
    for (const [key, stored] of this.controller.groundWaterTiles) {
      const gpu = this.waterTiles.get(key);
      if (gpu !== undefined && gpu.revision === stored.revision) {
        total += gpu.gpuBytes;
      } else {
        total += estimateWaterTileGpuBytes(stored.input.vertices, stored.input.indices);
      }
    }
    for (const [key, stored] of this.controller.dynamicWaterMeshes) {
      const gpu = this.dynamicWaterTiles.get(key);
      if (gpu !== undefined && gpu.revision === stored.revision) {
        total += gpu.gpuBytes;
      } else {
        total += estimateWaterTileGpuBytes(stored.vertices, stored.indices);
      }
    }
    return total;
  }

  /** Exact live GPU buffer, texture, and tile counts owned by Endure world subsystems (`0` after `destroy()`). */
  getGpuResourceCounts(): { readonly bufferCount: number; readonly textureCount: number; readonly tileCount: number } {
    if (this.destroyed) {
      return { bufferCount: 0, textureCount: 0, tileCount: 0 };
    }
    if (this.controller.environment.bloomStrength <= 0.001) {
      this.releaseBloomTextures();
    }
    const kitCounts = this.kitTilesRenderer.getGpuResourceCounts();
    const rasterCounts = this.rasterOverlays.getGpuResourceCounts();
    const mvtCounts = this.mvtRouteOverlays.getGpuResourceCounts();
    const userLocCounts = this.userLocationOverlay.getGpuResourceCounts();

    // 19 base buffers created in constructor (env + 3 bldg cam + 3 kit cam + water + weather + volume + 4 post + 2 relief fallback + 2 cloud dome + light cam) + optional fallback shadow ubo
    let bufferCount =
      19 +
      (this.ownsFallbackShadowUniform ? 1 : 0) +
      kitCounts.bufferCount +
      rasterCounts.bufferCount +
      mvtCounts.bufferCount +
      userLocCounts.bufferCount;
    if (this.lightInstanceBuffer !== null) bufferCount += 1;
    if (this.buildingReflCameraBuffer !== null) bufferCount += 1;
    if (this.kitReflCameraBuffer !== null) bufferCount += 1;
    if (this.lightningVertexBuffer !== null) bufferCount += 1;
    if (this.volumeVertexBuffer !== null) bufferCount += 1;
    if (this.volumeIndexBuffer !== null) bufferCount += 1;
    bufferCount += this.routeDraws.length * 3;
    for (const tile of this.buildingTiles.values()) {
      bufferCount +=
        3 + // vertexBuffer + uniformBuffer + reliefUniformBuffer
        (tile.opaqueIndexBuffer !== null ? 1 : 0) +
        (tile.contactIndexBuffer !== null ? 1 : 0) +
        (tile.liftStorageBuffer !== null ? 1 : 0);
    }
    bufferCount += (this.waterTiles.size + this.dynamicWaterTiles.size) * 4;
    bufferCount += this.instancedAssets.size * 2;
    bufferCount += this.tilePropCameras.size * 3;
    for (const batch of this.instancedBatches.values()) {
      if (batch.tileProp !== null) {
        for (const q of batch.tileProp.quarters) {
          if (q !== null) bufferCount += 1;
        }
      } else {
        bufferCount += 2;
      }
    }

    // 5 fallback textures created in constructor (defaultWhiteTex + defaultBlackTex + fallbackReliefTex + waterReflFallbackTex + shadowMapFallbackTex)
    let textureCount = 5 + kitCounts.textureCount + rasterCounts.textureCount + mvtCounts.textureCount + userLocCounts.textureCount;
    if (this.waterReflColorTex !== null) textureCount += 1;
    if (this.waterReflDepthTex !== null) textureCount += 1;
    if (this.paletteTex !== null) textureCount += 1;
    if (this.facadeAtlasTex !== null) textureCount += 1;
    if (this.bloomTexA !== null) textureCount += 1;
    if (this.bloomTexB !== null) textureCount += 1;
    textureCount += this.sharedInstancedTextures.size;
    for (const asset of this.instancedAssets.values()) {
      if (asset.texture !== null && asset.sharedTexture === null) textureCount += 1;
    }

    const tileCount =
      this.buildingTiles.size +
      this.waterTiles.size +
      this.dynamicWaterTiles.size +
      kitCounts.tileCount +
      rasterCounts.tileCount;

    return { bufferCount, textureCount, tileCount };
  }

  /** Separate-category resident GPU memory and pack-building kit LRU telemetry. */
  getGpuStats(): EndureGpuStats {
    const counts = this.getGpuResourceCounts();
    const buildingAndWaterBytes = this.getBuildingAndWaterGpuBytes();
    const kitPaletteBytes = this.kitTilesRenderer.kitPaletteBytes;
    const kitPaletteCount = this.kitTilesRenderer.kitPaletteCount;
    const kitModuleBytes = this.kitTilesRenderer.kitModuleBytes;
    const kitModuleCount = this.kitTilesRenderer.kitModuleCount;
    const kitTileInstanceBytes = this.kitTilesRenderer.kitTileInstanceBytes;
    const kitTileCount = this.kitTilesRenderer.kitTileCount;
    const kitInstanceCount = this.kitTilesRenderer.kitInstanceCount;
    const kitDrawnInstancesLastFrame = this.kitTilesRenderer.kitDrawnInstancesLastFrame;
    const kitModuleEvictionsTotal = this.controller.kitTiles.kitModuleEvictionsTotal;
    const kitCpuPackBytes = this.controller.kitTiles.kitCpuPackBytes;
    const kitModuleRefcountedCount = this.controller.kitTiles.kitModuleRefcountedCount;
    let propsAndOtherBytes =
      this.baseGpuBytes +
      this.kitTilesRenderer.tileUniformBufferBytes +
      this.lightningGpuBytes +
      this.volumeGpuBytes +
      this.postGpuBytes +
      this.rasterOverlays.getGpuBytes() +
      this.mvtRouteOverlays.getGpuBytes() +
      this.userLocationOverlay.getGpuBytes();
    for (const shared of this.sharedInstancedTextures.values()) propsAndOtherBytes += shared.bytes;
    for (const asset of this.instancedAssets.values()) propsAndOtherBytes += asset.gpuBytes;
    for (const batch of this.instancedBatches.values()) propsAndOtherBytes += batch.gpuBytes;
    propsAndOtherBytes += this.tilePropCameras.size * ENDURE_KIT_CAMERA_BYTES * 3;
    for (const route of this.routeDraws) propsAndOtherBytes += route.gpuBytes;
    const totalBytes = buildingAndWaterBytes + kitPaletteBytes + kitModuleBytes + kitTileInstanceBytes + propsAndOtherBytes;
    return {
      buildingAndWaterBytes,
      kitPaletteBytes,
      kitPaletteCount,
      kitModuleBytes,
      kitModuleCount,
      kitTileInstanceBytes,
      kitTileCount,
      kitInstanceCount,
      kitDrawnInstancesLastFrame,
      kitModuleEvictionsTotal,
      kitCpuPackBytes,
      kitModuleRefcountedCount,
      propsAndOtherBytes,
      totalBytes,
      bufferCount: counts.bufferCount,
      textureCount: counts.textureCount,
    };
  }

  /** Total GPU memory currently allocated by Endure world subsystems, in bytes. */
  getGpuBytes(): number {
    return this.getGpuStats().totalBytes;
  }

  /**
   * Total Endure instanced prop/tree instances actively scheduled for drawing in the last frame
   * (after distance/frustum culling, zoom thinning, and building/archive-model suppression).
   */
  drawnInstancedPropCount(): number {
    return this.drawnInstancedPropCountLastFrame;
  }

  /**
   * Total Endure instanced prop/tree triangles scheduled for drawing in the last frame
   * (reflects detail 0 vs detail 1 `_lod1` mesh triangle counts).
   */
  drawnInstancedTriangleCount(): number {
    return this.drawnInstancedTriangleCountLastFrame;
  }

  /**
   * Cumulative number of static GPU instance buffer builds/rebuilds for tile prop batches.
   * Must stay constant (0 per-frame rebuilds) during steady-state panning and zooming.
   */
  instancedBatchRebuildsTotal(): number {
    return this.instancedBatchRebuildsTotalCount;
  }

  /** Number of unique deduplicated GPU textures shared by registered instanced prop assets. */
  sharedInstancedTextureCount(): number {
    return this.sharedInstancedTextures.size;
  }

  /**
   * Total instanced prop/tree instances currently suppressed by procedural, kit, or archive
   * building clearance across all resident batches (static tile-prop + non-tile).
   */
  rejectedByBuildingClearanceCount(): number {
    let total = 0;
    for (const batch of this.instancedBatches.values()) {
      total += batch.rejectedByBuildingClearance;
    }
    return total;
  }

  /** Screen-space hit-test against visible filtered secondary MVT routes. */
  pickMvtRoutes(screenX: number, screenY: number, radiusPx = 22): EndureMvtRouteHit[] {
    return this.mvtRouteOverlays.pickRoutes(screenX, screenY, radiusPx);
  }

  /** True once all Endure WebGPU render pipelines (17 world + sRGB mip + raster + MVT routes + user location) have compiled. */
  isEndurePipelinesReady(): boolean {
    return (
      !this.destroyed &&
      this.pipelines.isReady &&
      this.srgbMipPipelineState !== undefined &&
      this.rasterOverlays.isPipelineReady &&
      this.mvtRouteOverlays.isPipelineReady &&
      this.userLocationOverlay.isPipelineReady
    );
  }

  /** Resolves once all Endure WebGPU render pipelines have finished async prewarming. */
  whenEndurePipelinesReady(): Promise<void> {
    return this.pipelinesReadyPromise;
  }

  /** Optional static shadow caster sentinel for `ShadowFrameRuntime.plan`. */
  get staticShadowCasterSentinel(): ShadowCasterKeyPlacement | null {
    return this.pipelines.isReady && this.activeHasShadowCasters ? this.shadowSentinel : null;
  }

  /** True when wind-swaying kits or dynamic casters require shadow map redraw this frame. */
  get hasDynamicShadowCasters(): boolean {
    return this.pipelines.isReady && this.activeHasDynamicShadowCasters;
  }

  /** Returns the `FrameSetup.endurePost` hook when SSAO, emissive bloom, or night lamp lights are active, else `undefined`. */
  postProcessSetup(isFlat = this.isFlatThisFrame): FrameSetup["endurePost"] {
    const env = this.controller.environment;
    const hasSsao = env.ssaoStrength > 0.001;
    const hasBloom = env.bloomStrength > 0.001;
    const hasLights = env.night > 0.02 && this.lightInstanceCount > 0;
    if (!isFlat || (!hasSsao && !hasBloom && !hasLights) || !hasBloom) {
      this.releaseBloomTextures();
    }
    if (!isFlat || !this.pipelines.isReady) return undefined;
    if (!hasSsao && !hasBloom && !hasLights) return undefined;
    return {
      needsSceneDepth: hasSsao || hasLights,
      encode: (encoder, sceneColor, sceneDepth, target) => this.encodePostProcessing(encoder, sceneColor, sceneDepth, target),
    };
  }

  update(_context: FrameContext): void {
    const frame = this.input();
    this.lastInput = frame ?? null;
    this.isFlatThisFrame = frame !== undefined && frame.renderSurfaceMode === "flat";
    if (!this.isFlatThisFrame || this.controller.environment.bloomStrength <= 0.001) {
      this.releaseBloomTextures();
    }
    this.visiblePickProps = [];
    this.activeHasShadowCasters = false;
    this.activeHasDynamicShadowCasters = false;

    if (frame === undefined) return;

    // 2D Engine Overlays (Raster tiles, MVT routes, User location) run on BOTH flat and globe/unroll surfaces.
    mat4Multiply(this.gpuPvScratch, RenderCamera.gpuClipDepthAdjustment, frame.projectionView);
    const screenProj = new GeoScreenProjectionFrameConstants(
      frame.drawWidth,
      frame.drawHeight,
      { matrix: frame.projectionView, eye: frame.cameraEye },
      frame.presentation,
    );
    this.rasterOverlays.syncConfigs(this.controller.rasterOverlays);
    this.rasterOverlays.update(this.gpuPvScratch, frame.planningZoom, frame.visibleTiles, screenProj);

    this.mvtRouteOverlays.syncConfigs(this.controller.mvtRouteOverlays);
    this.mvtRouteOverlays.update(
      this.gpuPvScratch,
      frame.planningZoom,
      frame.centerWorldMercator[1],
      frame.pixelsPerPoint,
      frame.visibleTiles,
      screenProj,
    );

    this.userLocationOverlay.update(
      this.controller.userLocation,
      frame.drawWidth,
      frame.drawHeight,
      frame.pixelsPerPoint,
      frame.timeSeconds,
      frame.cameraBearing,
      screenProj,
    );

    if (!this.isFlatThisFrame) return;

    this.frameCounter += 1;
    this.syncBuildingTextures();
    this.syncBuildingTiles();
    this.syncWaterTiles();
    this.syncDynamicWaterMeshes();
    this.syncInstancedAssets();

    const { flatRenderState, projectionView, view, cameraEye, centerWorldMercator, drawWidth, drawHeight, timeSeconds } = frame;
    const camLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY(centerWorldMercator[1]);
    const camUnitsPerMeter = ImmersiveMapProjection.worldUnitsPerMeter(camLatRad, flatRenderState.renderMapSize);
    const camMetersPerUnit = camUnitsPerMeter > 1e-12 ? 1 / camUnitsPerMeter : 1;

    // 1. Environment uniform (160 bytes)
    const weather = this.controller.weather.config;
    const lightningFlash = Math.max(this.controller.environment.lightningFlash, weather.lightningFlash ?? 0);
    writeEndureEnvironmentUniform(this.envStaging, this.controller.environment, {
      timeSec: timeSeconds,
      highlightSeed: this.controller.highlightedBuildingSeed,
      lightningFlashOverride: lightningFlash,
      cameraDistScale: camMetersPerUnit,
      viewportAspect: drawHeight > 0 ? drawWidth / drawHeight : 1,
    });
    this.device.queue.writeBuffer(this.envUniformBuffer, 0, this.envStaging);

    // 2. GPU projection-view (includes RenderCamera.gpuClipDepthAdjustment so depth matches engine world pass)
    mat4Multiply(this.gpuPvScratch, RenderCamera.gpuClipDepthAdjustment, projectionView);

    const resolvedShadows = frame.resolvedShadowFrameState;
    const nearLightPv = resolvedShadows?.lightProjectionView;
    const farLightPv = resolvedShadows?.farLightProjectionView;

    // Building & Kit camera uniforms (world, near shadow, far shadow)
    this.writeBuildingKitCamera(this.buildingWorldCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv, [0, 0, 0, 0]);
    this.writeBuildingKitCamera(this.kitWorldCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv, [0, 0, 0, 1]);
    if (nearLightPv !== undefined) {
      this.writeBuildingKitCamera(this.buildingNearShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv, [0, 0, 0, 0]);
      this.writeBuildingKitCamera(this.kitNearShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv, [0, 0, 0, 1]);
    }
    if (farLightPv !== undefined) {
      this.writeBuildingKitCamera(this.buildingFarShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, farLightPv, [0, 0, 0, 0]);
      this.writeBuildingKitCamera(this.kitFarShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, farLightPv, [0, 0, 0, 1]);
    }

    // 3. Update building tile transforms, GPU EndureReliefLifts, & LRU touch for on-screen tiles
    this.frustum.update(projectionView);
    const relief = frame.relief;
    for (const tile of this.buildingTiles.values()) {
      const { x, y, unitsPerMeter } = geoToFlatWorld(tile.tileLng, tile.tileLat, flatRenderState.pan, flatRenderState.renderMapSize);
      tile.lastOriginX = x;
      tile.lastOriginY = y;
      tile.lastOriginZ = 0;
      tile.lastUnitsPerMeter = unitsPerMeter;
      tile.lastZScale = unitsPerMeter;

      const ground = resolveEndureGroundRelief(tile.tile, frame.groundPlacements, relief, frame.tileZoomLevel);
      if (ground !== undefined && relief !== undefined && relief.isActive) {
        const sizeM = tileSizeMetres(tile.tile);
        let liftCount = 0;
        let storageBuf = this.fallbackBuildingLiftsBuffer;
        if (tile.buildingAnchors !== undefined && tile.buildingAnchors.length >= 6) {
          const lifts = this.buildingReliefLifts.getOrCompute(tile, tile.tile, tile.buildingAnchors, ground);
          liftCount = lifts.count;
          const neededFloats = Math.max(2, lifts.pairs.length);
          if (tile.liftStorageBuffer === null || tile.liftStorageCapacityFloats < neededFloats) {
            const oldSize = tile.liftStorageBuffer?.size ?? 0;
            tile.liftStorageBuffer?.destroy();
            const nextCapFloats = nextPow2(neededFloats);
            tile.liftStorageBuffer = this.device.createBuffer({
              label: `endure bldg lifts ${tile.key}`,
              size: Math.max(ENDURE_BUILDING_LIFT_PAIR_BYTES, nextCapFloats * 4),
              usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
            });
            tile.liftStorageCapacityFloats = nextCapFloats;
            tile.liftUploadedKey = null;
            tile.gpuBytes += tile.liftStorageBuffer.size - oldSize;
          }
          if (tile.liftUploadedKey !== lifts && lifts.pairs.length > 0) {
            this.device.queue.writeBuffer(tile.liftStorageBuffer, 0, lifts.pairs as Float32Array<ArrayBuffer>);
            tile.liftUploadedKey = lifts;
          }
          storageBuf = tile.liftStorageBuffer;
          tile.lastLifts = lifts;
          tile.lastLiftMinWorldZ = reliefLiftWorldZ(relief, lifts.minLiftM);
          tile.lastLiftMaxWorldZ = reliefLiftWorldZ(relief, lifts.maxLiftM);
        } else {
          const centerLiftZ = reliefLiftWorldZ(relief, ground.metresAtTileUV(0.5, 0.5));
          tile.lastLifts = null;
          tile.lastLiftMinWorldZ = centerLiftZ;
          tile.lastLiftMaxWorldZ = centerLiftZ;
        }
        // EndureReliefLiftUniform: frame = (worldUnitsPerMetre, datumMetres, strength, liftCount),
        // displacementSubrect = (originX, originY, scale, tileSizeM).
        this.reliefUniformStaging[0] = relief.worldUnitsPerMetre;
        this.reliefUniformStaging[1] = relief.datumMetres;
        this.reliefUniformStaging[2] = relief.strength;
        this.reliefUniformStaging[3] = liftCount;
        this.reliefUniformStaging[4] = ground.originX;
        this.reliefUniformStaging[5] = ground.originY;
        this.reliefUniformStaging[6] = ground.scale;
        this.reliefUniformStaging[7] = sizeM;
        this.device.queue.writeBuffer(tile.reliefUniformBuffer, 0, this.reliefUniformStaging);

        const texId = ground.terrain.texture.id;
        if (tile.reliefGroup === null || tile.reliefTextureId !== texId || tile.reliefStorageBufferBound !== storageBuf) {
          const view = (ground.terrain.texture as GpuReliefTexture).view ?? this.fallbackReliefView;
          tile.reliefGroup = this.device.createBindGroup({
            label: `endure bldg relief ${tile.key}`,
            layout: this.pipelines.buildingReliefLayout,
            entries: [
              { binding: 0, resource: { buffer: storageBuf } },
              { binding: 1, resource: { buffer: tile.reliefUniformBuffer } },
              { binding: 2, resource: view },
              { binding: 3, resource: this.pipelines.linearSampler },
            ],
          });
          tile.reliefTextureId = texId;
          tile.reliefStorageBufferBound = storageBuf;
        }
        tile.activeReliefGroup = tile.reliefGroup;
      } else {
        tile.activeReliefGroup = this.fallbackBuildingReliefGroup;
        tile.lastLifts = null;
        tile.lastLiftMinWorldZ = 0;
        tile.lastLiftMaxWorldZ = 0;
      }

      const minX = x + tile.aabb.minX * unitsPerMeter;
      const minY = y + tile.aabb.minY * unitsPerMeter;
      const minZ = tile.aabb.minZ * unitsPerMeter + tile.lastLiftMinWorldZ;
      const maxX = x + tile.aabb.maxX * unitsPerMeter;
      const maxY = y + tile.aabb.maxY * unitsPerMeter;
      const maxZ = tile.aabb.maxZ * unitsPerMeter + tile.lastLiftMaxWorldZ;
      if (this.frustum.isBoxVisibleXYZ(minX, minY, minZ, maxX, maxY, maxZ)) {
        tile.lastUsedFrame = this.frameCounter;
      }
      writeTileModelUniform(this.buildingTileStaging, x, y, 0, unitsPerMeter, x, y, 0, unitsPerMeter, unitsPerMeter);
      this.device.queue.writeBuffer(tile.uniformBuffer, 0, this.buildingTileStaging);
      if (tile.opaqueIndexCount > 0) this.activeHasShadowCasters = true;
    }
    this.evictProceduralBuildingTilesOverBudget();

    // 4. Water camera, tile transforms & gated half-res planar reflection
    //    (MIT License, Copyright (c) 2026 Tiltshift contributors, reference: river() in src/gl/reflection.ts).
    this.waterReflectionActive = false;
    if (this.waterTiles.size > 0 || this.dynamicWaterTiles.size > 0) {
      if (this.waterAnchorMercator === null) {
        this.waterAnchorMercator = [
          Math.round(centerWorldMercator[0] * 4096) / 4096,
          Math.round(centerWorldMercator[1] * 4096) / 4096,
        ];
      }
      this.updateWaterTileUniforms(frame, this.waterTiles);
      this.updateWaterTileUniforms(frame, this.dynamicWaterTiles);

      let reflStrength = 0;
      let reflPlaneZWorld = 0;
      const pitchDeg = ((frame.cameraPitch ?? 0) * 180) / Math.PI;
      const zoom = frame.planningZoom;
      const camLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY(centerWorldMercator[1]);
      const mpp = (156_543.03392 * Math.max(0.01, Math.cos(camLatRad))) / Math.pow(2, zoom);
      const limit = 3.15;
      if (pitchDeg >= 12 && mpp < limit && mat4Invert(this.invPvScratch, projectionView)) {
        const nearC = unprojectNdc(this.invPvScratch, 0, 0, 0);
        const farC = unprojectNdc(this.invPvScratch, 0, 0, 1);
        const fdx = farC[0] - nearC[0];
        const fdy = farC[1] - nearC[1];
        const fdz = farC[2] - nearC[2];
        const flen = Math.hypot(fdx, fdy, fdz) || 1;
        const camFwd: [number, number, number] = [fdx / flen, fdy / flen, fdz / flen];
        const midC = unprojectNdc(this.invPvScratch, 0, 0, 0.5);
        const midT = unprojectNdc(this.invPvScratch, 0, 1, 0.5);
        const midD = Math.max(1e-9, Math.hypot(midC[0] - cameraEye[0], midC[1] - cameraEye[1], midC[2] - cameraEye[2]));
        const uLen = Math.hypot(midT[0] - midC[0], midT[1] - midC[1], midT[2] - midC[2]);
        const tanFovY = Math.max(0.05, Math.min(4.0, uLen / midD));
        const dw = Math.max(1, frame.drawWidth);
        const dh = Math.max(1, frame.drawHeight);
        const focalPx = (dh * 0.5) / tanFovY;
        const screenPx2 = dw * dh;
        const eyeZM = cameraEye[2] * camMetersPerUnit;

        let totalArea = 0;
        let bestScore = 0;
        let bestLevelM = 0;
        const levelVotes = new Map<number, number>();

        for (const map of [this.waterTiles, this.dynamicWaterTiles]) {
          for (const tile of map.values()) {
            if (!tile.hasAnimatedWater || tile.waterAreaM2 <= 1) continue;
            const wx = tile.lastOriginX + tile.waterCentroidLocal[0] * tile.lastUnitsPerMeter;
            const wy = tile.lastOriginY + tile.waterCentroidLocal[1] * tile.lastUnitsPerMeter;
            const wz = tile.lastOriginZ + tile.waterCentroidLocal[2] * tile.lastZScale + tile.lastLiftWorldZ;
            const rx = wx - cameraEye[0];
            const ry = wy - cameraEye[1];
            const rz = wz - cameraEye[2];
            const distM = Math.hypot(rx, ry, rz) * camMetersPerUnit;
            if (distM > 900 + tile.waterRadiusM) continue;
            const depthM = (rx * camFwd[0] + ry * camFwd[1] + rz * camFwd[2]) * camMetersPerUnit;
            if (depthM + tile.waterRadiusM <= 1) continue;
            const cx = projectionView[0]! * wx + projectionView[4]! * wy + projectionView[8]! * wz + projectionView[12]!;
            const cy = projectionView[1]! * wx + projectionView[5]! * wy + projectionView[9]! * wz + projectionView[13]!;
            const cw = projectionView[3]! * wx + projectionView[7]! * wy + projectionView[11]! * wz + projectionView[15]!;
            if (cw <= 1e-6) continue;
            const effDepthM = Math.max(10, depthM);
            const scale = focalPx / effDepthM;
            const ndcPad = Math.max(0.25, Math.min(2.0, (tile.waterRadiusM * scale) / (Math.min(dw, dh) * 0.5)));
            if (Math.abs(cx / cw) > 1 + ndcPad || Math.abs(cy / cw) > 1 + ndcPad) continue;
            const zM = wz * camMetersPerUnit;
            const obliquity = Math.min(1, Math.abs(eyeZM - zM) / effDepthM);
            const sizePx2 = tile.waterAreaM2 * scale * scale * obliquity;
            totalArea += sizePx2;
            const hBucket = Math.round(zM * 2);
            const score = (levelVotes.get(hBucket) ?? 0) + sizePx2;
            levelVotes.set(hBucket, score);
            if (score > bestScore) {
              bestScore = score;
              bestLevelM = hBucket * 0.5;
            }
          }
        }

        const strength =
          Math.max(0, Math.min(1, (totalArea / screenPx2 - 0.003) * 45)) *
          Math.max(0, Math.min(1, (limit - mpp) * 1.4)) *
          Math.max(0, Math.min(1, (pitchDeg - 12) / 18));
        if (strength >= 0.025) {
          reflStrength = strength;
          const camUnitsPerM = camMetersPerUnit > 1e-12 ? 1 / camMetersPerUnit : 1;
          reflPlaneZWorld = bestLevelM * camUnitsPerM;
          this.ensureWaterReflectionTargets(frame.drawWidth, frame.drawHeight);
          reflectZProjectionView(this.mirrorPvScratch, this.gpuPvScratch, reflPlaneZWorld);
          const mirrorEye: Vec3 = [cameraEye[0], cameraEye[1], 2 * reflPlaneZWorld - cameraEye[2]];
          const clipZ = reflPlaneZWorld - 0.15 * camUnitsPerM;
          this.writeBuildingKitCamera(this.buildingReflCameraBuffer!, this.mirrorPvScratch, mirrorEye, camMetersPerUnit, nearLightPv, [clipZ, 1, 0, 0]);
          this.writeBuildingKitCamera(this.kitReflCameraBuffer!, this.mirrorPvScratch, mirrorEye, camMetersPerUnit, nearLightPv, [0, 0, 0, 1]);
          this.waterReflMirrorEye = [mirrorEye[0], mirrorEye[1], mirrorEye[2]];
          this.waterReflClipZ = clipZ;
          this.waterReflMetersPerUnit = camMetersPerUnit;
          this.waterReflectionActive = true;
        }
      }

      for (let i = 0; i < 16; i++) this.waterCameraStaging[i] = this.gpuPvScratch[i]!;
      this.waterCameraStaging[16] = cameraEye[0];
      this.waterCameraStaging[17] = cameraEye[1];
      this.waterCameraStaging[18] = cameraEye[2];
      this.waterCameraStaging[19] = camMetersPerUnit;
      this.waterCameraStaging[20] = reflStrength;
      this.waterCameraStaging[21] = reflPlaneZWorld;
      this.waterCameraStaging[22] = 1 / Math.max(1, frame.drawWidth);
      this.waterCameraStaging[23] = 1 / Math.max(1, frame.drawHeight);
      this.device.queue.writeBuffer(this.waterCameraBuffer, 0, this.waterCameraStaging);
    }

    // 5. Instanced batches: float64 -> float32 camera-relative matrices, 450m/600m/4500m & frustum culling
    this.frustum.update(projectionView);
    if (resolvedShadows !== undefined) {
      this.shadowFrustum.update(ShadowFrameState.casterCullingProjectionView(resolvedShadows));
    }
    this.updateInstancedBatches(frame, camMetersPerUnit, resolvedShadows !== undefined);
    this.updateLampLights(frame, camMetersPerUnit);

    // 5b. Tree-pattern pack-building kit tiles (endure-kit-tiles.wgsl)
    const kitTilesChanged = this.kitTilesRenderer.update(
      this.frameCounter,
      frame.planningZoom,
      flatRenderState.pan,
      flatRenderState.renderMapSize,
      cameraEye,
      camMetersPerUnit,
      frame.relief,
      frame.groundPlacements,
      frame.tileZoomLevel,
    );
    if (kitTilesChanged) {
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
    }
    if (this.kitTilesRenderer.hasScheduledDraws) {
      this.activeHasShadowCasters = true;
    }

    // 6. Shadow reuse sentinel (invalidates whenever terrain version / datum / strength / scale changes)
    const shadowReliefSig =
      relief !== undefined && relief.isActive
        ? `${relief.version}|${relief.datumMetres.toFixed(4)}|${relief.strength.toFixed(4)}|${relief.worldUnitsPerMetre.toPrecision(8)}`
        : "flat";
    if (shadowReliefSig !== this.lastShadowReliefSignature) {
      this.lastShadowReliefSignature = shadowReliefSig;
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
    }
    if (this.activeHasShadowCasters && this.shadowSentinel === null) {
      this.shadowSentinel = {
        resident: { endureShadowRevision: this.shadowGeometryRevision },
        placeIn: { tile: { x: 0, y: 0, z: 0 }, worldWrap: 0 },
        quarters: quartersAll,
      };
    }

    // 7. Weather uniform & lightning bolts
    const speciesIdx = weatherSpeciesIndex(weather.species);
    const intensity = Math.max(0, Math.min(1, weather.intensity ?? 0));
    const cloudCover = Math.max(0, Math.min(1, weather.cloudCover ?? this.controller.environment.cloudCover));
    const particleCount = speciesIdx >= 0 && intensity > 0.001 ? Math.max(0, Math.min(7200, Math.round(weather.particleCount ?? 3600))) : 0;
    this.activeWeatherSpecies = speciesIdx;
    this.activeWeatherIntensity = intensity;
    this.activeParticleCount = particleCount;
    this.activeCloudCover = cloudCover;
    this.activeLightningFlash = lightningFlash;

    const camRight: Vec3 = [view[0]!, view[4]!, view[8]!];
    const camUp: Vec3 = [view[1]!, view[5]!, view[9]!];
    if (particleCount > 0 || cloudCover > 0.01 || (weather.lightningBolts?.length ?? 0) > 0) {
      for (let i = 0; i < 16; i++) this.weatherCameraStaging[i] = this.gpuPvScratch[i]!;
      this.weatherCameraStaging[16] = cameraEye[0];
      this.weatherCameraStaging[17] = cameraEye[1];
      this.weatherCameraStaging[18] = cameraEye[2];
      this.weatherCameraStaging[19] = camMetersPerUnit;
      this.weatherCameraStaging[20] = camRight[0];
      this.weatherCameraStaging[21] = camRight[1];
      this.weatherCameraStaging[22] = camRight[2];
      this.weatherCameraStaging[23] = camUnitsPerMeter;
      this.weatherCameraStaging[24] = camUp[0];
      this.weatherCameraStaging[25] = camUp[1];
      this.weatherCameraStaging[26] = camUp[2];
      this.weatherCameraStaging[27] = particleCount;
      this.weatherCameraStaging[28] = Math.max(0, speciesIdx);
      this.weatherCameraStaging[29] = intensity;
      this.weatherCameraStaging[30] = weather.cloudAltitudeMeters ?? 2200;
      this.weatherCameraStaging[31] = lightningFlash;
      this.device.queue.writeBuffer(this.weatherCameraBuffer, 0, this.weatherCameraStaging);

      this.syncLightningBolts(frame, camRight);
    } else if (this.lightningVertexCount > 0) {
      this.clearLightningBuffer();
    }

    // 8. Terrain-draped 3D routes & extruded 3D volumes
    this.syncDrapedRoutes(frame, camMetersPerUnit);
    this.syncOverlayVolumes(frame, camMetersPerUnit);
  }

  contributeAvailability(availability: RenderPassAvailability): void {
    if (this.rasterOverlays.hasContent || this.mvtRouteOverlays.hasContent) {
      availability.appLayersEnabled = true;
    }
    if (this.userLocationOverlay.hasContent) {
      availability.pinsEnabled = true;
    }
    if (!this.isFlatThisFrame) return;
    const hasContact = this.hasAnyContactShadows();
    const hasWater = this.waterTiles.size > 0 || this.dynamicWaterTiles.size > 0;
    if (hasContact || hasWater) {
      availability.sceneModelsEnabled = true;
    }
    if (this.routeDraws.length > 0 || this.volumeIndexCount > 0) {
      availability.appLayersEnabled = true;
    }
  }

  /** Registers the archive model-tiles reflection encoder invoked inside the mirrored water pass. */
  setModelTilesReflectionEncoder(
    encoder:
      | ((
          pass: GPURenderPassEncoder,
          mirrorPV: Float32Array,
          mirrorEye: readonly [number, number, number],
          waterClipZ: number,
          cameraEye: readonly [number, number, number],
          metersPerUnit: number,
        ) => void)
      | null,
  ): void {
    this.modelTilesReflectionEncoder = encoder;
  }

  prepareGPU(_context: FrameContext, encoder: GPUCommandEncoder): void {
    if (!this.isFlatThisFrame || !this.waterReflectionActive || !this.pipelines.isReady) return;
    const p = this.pipelines.pipelines;
    if (p === undefined || this.waterReflColorTex === null || this.waterReflDepthTex === null) return;
    const pass = encoder.beginRenderPass({
      label: "endure water planar reflection",
      colorAttachments: [
        {
          view: this.waterReflColorTex.createView(),
          clearValue: { r: 0, g: 0, b: 0, a: 0 },
          loadOp: "clear",
          storeOp: "store",
        },
      ],
      depthStencilAttachment: {
        view: this.waterReflDepthTex.createView(),
        depthClearValue: 1,
        depthLoadOp: "clear",
        depthStoreOp: "discard",
      },
    });
    // 1. Procedural buildings (mirrored, clipped below water plane)
    if (this.buildingTiles.size > 0 && this.buildingReflGroup !== null) {
      const env = this.controller.environment;
      const bldgPipe =
        (this.envStaging[23] ?? 0) < -1.5
          ? p.buildingOpaqueRefl
          : env.night <= 0.001
            ? p.buildingOpaqueDayRefl
            : env.night >= 0.999
              ? p.buildingOpaqueNightRefl
              : p.buildingOpaqueRefl;
      let bound = false;
      const frame = this.lastInput;
      const eyeX = frame?.cameraEye[0] ?? 0;
      const eyeY = frame?.cameraEye[1] ?? 0;
      for (const tile of this.buildingTiles.values()) {
        if (tile.opaqueIndexBuffer === null || tile.opaqueIndexCount === 0) continue;
        if (tile.lastUnitsPerMeter > 0) {
          const distM = Math.hypot(tile.lastOriginX - eyeX, tile.lastOriginY - eyeY) / tile.lastUnitsPerMeter;
          if (distM > 3200) continue;
        }
        if (!bound) {
          pass.setPipeline(bldgPipe);
          pass.setBindGroup(0, this.buildingReflGroup);
          bound = true;
        }
        pass.setBindGroup(1, tile.uniformGroup);
        pass.setBindGroup(2, tile.activeReliefGroup);
        pass.setVertexBuffer(0, tile.vertexBuffer);
        pass.setIndexBuffer(tile.opaqueIndexBuffer, "uint32");
        pass.drawIndexed(tile.opaqueIndexCount);
      }
    }
    // 2. Kit-tile buildings (mirrored)
    if (this.kitReflGroup !== null) {
      this.kitTilesRenderer.encodeWorld(pass, this.kitReflGroup, true);
    }
    // 3. World-space instanced kits & landmarks (mirrored)
    if (this.sortedPropWorldDraws.length > 0 && this.kitReflGroup !== null) {
      let bound = false;
      let lastTexId = -1;
      let lastMeshId = -1;
      for (let i = 0; i < this.sortedPropWorldDraws.length; i++) {
        const d = this.sortedPropWorldDraws[i]!;
        if (d.camId !== 0) continue;
        const asset = d.asset;
        if (asset === null || asset.indexCount === 0 || d.instGroup === null) continue;
        if (!bound) {
          pass.setPipeline(p.kitOpaqueRefl);
          pass.setBindGroup(0, this.kitReflGroup);
          bound = true;
        }
        if (d.texSortId !== lastTexId) {
          pass.setBindGroup(2, asset.textureGroup);
          lastTexId = d.texSortId;
        }
        if (d.meshId !== lastMeshId) {
          pass.setVertexBuffer(0, asset.vertexBuffer);
          pass.setIndexBuffer(asset.indexBuffer, "uint32");
          lastMeshId = d.meshId;
        }
        pass.setBindGroup(1, d.instGroup);
        pass.drawIndexed(asset.indexCount, d.instanceCount);
      }
    }
    // 4. Archive model tiles (mirrored, clipped below water plane, 3200 m limit)
    if (this.modelTilesReflectionEncoder !== null && this.lastInput !== null) {
      this.modelTilesReflectionEncoder(
        pass,
        this.mirrorPvScratch,
        this.waterReflMirrorEye,
        this.waterReflClipZ,
        this.lastInput.cameraEye,
        this.waterReflMetersPerUnit,
      );
    }
    pass.end();
  }

  encode(layer: RenderLayer, pass: GPURenderPassEncoder, _context: FrameContext): void {
    if (layer === "appLayers") {
      this.rasterOverlays.encode(pass);
      this.mvtRouteOverlays.encode(pass);
      if (this.isFlatThisFrame) {
        this.encodeOverlays(pass);
      }
      return;
    }

    if (layer === "pins") {
      this.userLocationOverlay.encode(pass);
      return;
    }

    if (!this.isFlatThisFrame || !this.pipelines.isReady) return;
    this.refreshShadowBindGroups();

    const shadowSlot = ShadowCascadeAtlas.slotOfCasterLayer(layer);
    if (shadowSlot !== undefined) {
      this.encodeShadowCasters(pass, shadowSlot);
      return;
    }

    if (layer === "buildingExtrusion") {
      this.encodeProceduralBuildingsOpaque(pass);
      this.kitTilesRenderer.encodeWorld(pass, this.kitWorldGroup);
      this.encodeInstancedKits(pass);
      return;
    }

    if (layer === "sceneModels") {
      this.encodeProceduralBuildingsContact(pass);
      this.encodeWater(pass);
      return;
    }

    if (layer === "horizon") {
      this.encodeWeather(pass);
    }
  }

  /**
   * Priority ray-pick at canvas CSS pixel `(screenX, screenY)`:
   * nearest 3D hit across {instanced props, kit buildings, model-archive/landmark models, procedural buildings} → water → scene models → ground `{ lng, lat, elevation }`.
   */
  pick(screenX: number, screenY: number): EndurePickResult | null {
    const frame = this.lastInput;
    if (frame === null || frame.renderSurfaceMode !== "flat") return null;
    const ray = screenPointToWorldRay(screenX, screenY, frame.cssWidth, frame.cssHeight, frame.projectionView);
    if (ray === null) return null;

    const { flatRenderState } = frame;
    const camLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY(frame.centerWorldMercator[1]);
    const camUnitsPerMeter = ImmersiveMapProjection.worldUnitsPerMeter(camLatRad, flatRenderState.renderMapSize);
    const metersPerUnit = camUnitsPerMeter > 1e-12 ? 1 / camUnitsPerMeter : 1;

    // 1. Nearest 3D hit across {instanced props, kit buildings, model-archive/landmark models, procedural buildings}.
    // All four categories intersect the exact same world-space ray (ray.origin, unit ray.dir) under affine
    // transforms without renormalizing local ray directions, so every returned tWorld is in identical world-ray units.
    type PrimaryHitCandidate =
      | { readonly source: "prop"; readonly entry: VisibleInstancePickEntry; readonly tWorld: number }
      | { readonly source: "span"; readonly tileKey: string; readonly span: EndureBuildingPickSpan; readonly tWorld: number }
      | { readonly source: "modelTile"; readonly tileKey: string; readonly model: ModelTilePickableModel; readonly tWorld: number };
    let bestPrimary: PrimaryHitCandidate | null = null;

    // 1a. Instanced props / kits (skipping any non-landmark prop suppressed by active archive model footprints)
    const activeFootprints = resolveModelFootprints(frame.modelFootprints);
    const invModel = new Float64Array(16);
    const localOrig = [0, 0, 0, 0];
    const localDir = [0, 0, 0, 0];
    for (const entry of this.visiblePickProps) {
      if (isInstanceSuppressedByFootprints(entry.instance, activeFootprints)) continue;
      const sphereT = rayIntersectSphere(
        ray.origin[0],
        ray.origin[1],
        ray.origin[2],
        ray.dir[0],
        ray.dir[1],
        ray.dir[2],
        entry.worldX,
        entry.worldY,
        entry.worldZ,
        entry.radiusWorld,
      );
      if (sphereT === null) continue;
      let tWorld = sphereT;
      const asset = this.instancedAssets.get(entry.assetId);
      if (asset !== undefined && asset.aabb.radius > 0) {
        writeEndureInstanceRecord(
          this.pickRecordScratch,
          0,
          entry.worldX,
          entry.worldY,
          entry.worldZ,
          entry.unitsPerMeter,
          entry.instance,
        );
        for (let m = 0; m < 16; m++) this.pickModelScratch[m] = this.pickRecordScratch[m]!;
        if (mat4Invert(invModel, this.pickModelScratch)) {
          mat4TransformInto(localOrig, invModel, ray.origin[0], ray.origin[1], ray.origin[2], 1);
          mat4TransformInto(localDir, invModel, ray.dir[0], ray.dir[1], ray.dir[2], 0);
          const boxT = rayIntersectAabb(
            localOrig[0]!,
            localOrig[1]!,
            localOrig[2]!,
            localDir[0]!,
            localDir[1]!,
            localDir[2]!,
            asset.aabb.minX,
            asset.aabb.minY,
            asset.aabb.minZ,
            asset.aabb.maxX,
            asset.aabb.maxY,
            asset.aabb.maxZ,
          );
          if (boxT === null) continue;
          tWorld = boxT;
        }
      }
      if (!(tWorld > 0) || !Number.isFinite(tWorld)) continue;
      if (bestPrimary === null || tWorld < bestPrimary.tWorld) {
        bestPrimary = { source: "prop", entry, tWorld };
      }
    }

    // 1b. Pack-building kit tiles (lifted via cached spanLiftsM, skipping tiles outside KIT_MAX_DRAW_DISTANCE_METRES or below KIT_MINIMUM_ZOOM)
    if (frame.planningZoom >= KIT_MINIMUM_ZOOM) {
      const relief = frame.relief;
      const reliefActive = relief !== undefined && relief.isActive;
      for (const tile of this.controller.kitTiles.tiles.values()) {
        if (tile.buildingSpans.length === 0) continue;
        const { x: originX, y: originY, unitsPerMeter } = geoToFlatWorld(
          tile.tileLng,
          tile.tileLat,
          flatRenderState.pan,
          flatRenderState.renderMapSize,
        );
        if (!(unitsPerMeter > 0)) continue;
        const ground = reliefActive
          ? resolveEndureGroundRelief(tile.tile, frame.groundPlacements, relief, frame.tileZoomLevel)
          : undefined;
        const aabbLiftWorldZ =
          ground !== undefined && reliefActive ? reliefLiftWorldZ(relief, ground.metresAtTileUV(0.5, 0.5)) : 0;
        if (
          !kitTileAabbWithinDistance(
            originX,
            originY,
            aabbLiftWorldZ,
            unitsPerMeter,
            tile.aabbMin,
            tile.aabbMax,
            frame.cameraEye[0],
            frame.cameraEye[1],
            frame.cameraEye[2],
            metersPerUnit,
            KIT_MAX_DRAW_DISTANCE_METRES,
            unitsPerMeter,
          )
        ) {
          continue;
        }
        const spanLiftsM = reliefActive ? resolveKitTileSpanLiftsM(tile, ground) : null;
        const invXY = 1 / unitsPerMeter;
        const invZ = invXY;
        const lox = (ray.origin[0] - originX) * invXY;
        const loy = (ray.origin[1] - originY) * invXY;
        const loz = ray.origin[2] * invZ;
        const ldx = ray.dir[0] * invXY;
        const ldy = ray.dir[1] * invXY;
        const ldz = ray.dir[2] * invZ;
        for (let spanIdx = 0; spanIdx < tile.buildingSpans.length; spanIdx++) {
          const span = tile.buildingSpans[spanIdx]!;
          const spanLiftLocalZ =
            spanLiftsM !== null && reliefActive ? reliefLiftWorldZ(relief, spanLiftsM[spanIdx]!) * invZ : 0;
          const tWorld = rayIntersectAabb(
            lox,
            loy,
            loz,
            ldx,
            ldy,
            ldz,
            span.minX,
            span.minY,
            span.minZ + spanLiftLocalZ,
            span.maxX,
            span.maxY,
            span.maxZ + spanLiftLocalZ,
          );
          if (tWorld === null || !(tWorld > 0) || !Number.isFinite(tWorld)) continue;
          if (bestPrimary === null || tWorld < bestPrimary.tWorld) {
            bestPrimary = { source: "span", tileKey: tile.tileKey, span, tWorld };
          }
        }
      }
    }

    // 1c. Model-archive / landmark models (via SceneModelPickMath.intersectionDistance, respecting landmarksOnly)
    const modelTileSnap = frame.modelTilesPickData?.() ?? null;
    if (modelTileSnap !== null && modelTileSnap.tiles.length > 0) {
      const pickRay = { origin: ray.origin, direction: ray.dir };
      for (const drawnTile of modelTileSnap.tiles) {
        for (const model of drawnTile.pickableModels) {
          if (drawnTile.landmarksOnly && !model.isLandmark) continue;
          const tWorld = SceneModelPickMath.intersectionDistance(
            pickRay,
            model.boundsMin,
            model.boundsMax,
            drawnTile.inverseModelMatrix,
          );
          if (tWorld === null || !(tWorld > 0) || !Number.isFinite(tWorld)) continue;
          if (bestPrimary === null || tWorld < bestPrimary.tWorld) {
            bestPrimary = { source: "modelTile", tileKey: drawnTile.tileKey, model, tWorld };
          }
        }
      }
    }

    // 1d. Procedural buildings (offset each span by cached GPU upperLiftM in world Z)
    for (const tile of this.buildingTiles.values()) {
      if (tile.buildingSpans.length === 0 || !(tile.lastUnitsPerMeter > 0)) continue;
      const invXY = 1 / tile.lastUnitsPerMeter;
      const invZ = invXY;
      const lox = (ray.origin[0] - tile.lastOriginX) * invXY;
      const loy = (ray.origin[1] - tile.lastOriginY) * invXY;
      const loz = (ray.origin[2] - tile.lastOriginZ) * invZ;
      const ldx = ray.dir[0] * invXY;
      const ldy = ray.dir[1] * invXY;
      const ldz = ray.dir[2] * invZ;
      const tileMinLiftLocalZ = tile.lastLiftMinWorldZ * invZ;
      const tileMaxLiftLocalZ = tile.lastLiftMaxWorldZ * invZ;
      // Coarse tile AABB reject (expanded by min/max building lifts)
      if (
        tile.aabb.radius > 0 &&
        rayIntersectAabb(
          lox,
          loy,
          loz,
          ldx,
          ldy,
          ldz,
          tile.aabb.minX,
          tile.aabb.minY,
          tile.aabb.minZ + tileMinLiftLocalZ,
          tile.aabb.maxX,
          tile.aabb.maxY,
          tile.aabb.maxZ + tileMaxLiftLocalZ,
        ) === null
      ) {
        continue;
      }
      const lifts = tile.lastLifts;
      for (let spanIdx = 0; spanIdx < tile.buildingSpans.length; spanIdx++) {
        const span = tile.buildingSpans[spanIdx]!;
        let spanLiftLocalZ = 0;
        if (lifts !== null && spanIdx < lifts.count && frame.relief?.isActive === true) {
          spanLiftLocalZ = reliefLiftWorldZ(frame.relief, lifts.pairs[spanIdx * 2]!) * invZ;
        } else if (frame.relief?.isActive === true) {
          spanLiftLocalZ = tileMaxLiftLocalZ;
        }
        const tWorld = rayIntersectAabb(
          lox,
          loy,
          loz,
          ldx,
          ldy,
          ldz,
          span.minX,
          span.minY,
          span.minZ + spanLiftLocalZ,
          span.maxX,
          span.maxY,
          span.maxZ + spanLiftLocalZ,
        );
        if (tWorld === null || !(tWorld > 0) || !Number.isFinite(tWorld)) continue;
        if (bestPrimary === null || tWorld < bestPrimary.tWorld) {
          bestPrimary = { source: "span", tileKey: tile.key, span, tWorld };
        }
      }
    }

    if (bestPrimary !== null) {
      if (bestPrimary.source === "prop") {
        const hitX = ray.origin[0] + ray.dir[0] * bestPrimary.tWorld;
        const hitY = ray.origin[1] + ray.dir[1] * bestPrimary.tWorld;
        const geo = flatWorldToGeo(hitX, hitY, flatRenderState.pan, flatRenderState.renderMapSize);
        const elev = frame.elevation(geo.lng, geo.lat) ?? 0;
        return {
          kind: "prop",
          batchKey: bestPrimary.entry.batchKey,
          assetId: bestPrimary.entry.assetId,
          ...(bestPrimary.entry.instance.id === undefined ? {} : { instanceId: bestPrimary.entry.instance.id }),
          instanceIndex: bestPrimary.entry.instanceIndex,
          lng: geo.lng,
          lat: geo.lat,
          elevation: elev,
          distanceMeters: bestPrimary.tWorld * metersPerUnit,
        };
      }
      if (bestPrimary.source === "modelTile") {
        const { model } = bestPrimary;
        const resolvedOsmId =
          model.primaryOsmId !== undefined && model.primaryOsmId > 0
            ? model.primaryOsmId
            : this.lookupSpanOsmIdAtGeo(model.longitude, model.latitude);
        return {
          kind: "building",
          tileKey: bestPrimary.tileKey,
          seed: 0,
          ...(resolvedOsmId === undefined ? {} : { osmId: resolvedOsmId }),
          modelId: model.id,
          ...(model.isLandmark ? { landmarkSlug: model.id } : {}),
          lng: model.longitude,
          lat: model.latitude,
          elevation: model.altitudeMeters,
          distanceMeters: bestPrimary.tWorld * metersPerUnit,
        };
      }
      const hitX = ray.origin[0] + ray.dir[0] * bestPrimary.tWorld;
      const hitY = ray.origin[1] + ray.dir[1] * bestPrimary.tWorld;
      const geo = flatWorldToGeo(hitX, hitY, flatRenderState.pan, flatRenderState.renderMapSize);
      const elev = frame.elevation(geo.lng, geo.lat) ?? 0;
      const resolvedSpanOsmId = this.resolveBuildingSpanOsmId(bestPrimary.tileKey, bestPrimary.span);
      return {
        kind: "building",
        tileKey: bestPrimary.tileKey,
        seed: bestPrimary.span.seed,
        ...(resolvedSpanOsmId === undefined ? {} : { osmId: resolvedSpanOsmId }),
        ...(bestPrimary.span.name === undefined ? {} : { name: bestPrimary.span.name }),
        ...(bestPrimary.span.kind === undefined ? {} : { buildingKind: bestPrimary.span.kind }),
        lng: bestPrimary.span.centerLng ?? geo.lng,
        lat: bestPrimary.span.centerLat ?? geo.lat,
        elevation: elev,
        distanceMeters: bestPrimary.tWorld * metersPerUnit,
      };
    }

    // 2. Water tiles & dynamic water meshes
    let bestWater: { tile: GpuWaterTile; tWorld: number } | null = null;
    for (const map of [this.waterTiles, this.dynamicWaterTiles]) {
      for (const tile of map.values()) {
        if (tile.indexCount < 3 || !(tile.lastUnitsPerMeter > 0)) continue;
        const invXY = 1 / tile.lastUnitsPerMeter;
        const invZ = invXY;
        const lox = (ray.origin[0] - tile.lastOriginX) * invXY;
        const loy = (ray.origin[1] - tile.lastOriginY) * invXY;
        const loz = (ray.origin[2] - (tile.lastOriginZ + tile.lastLiftWorldZ)) * invZ;
        const ldx = ray.dir[0] * invXY;
        const ldy = ray.dir[1] * invXY;
        const ldz = ray.dir[2] * invZ;
        const aabbHit = rayIntersectAabb(
          lox,
          loy,
          loz,
          ldx,
          ldy,
          ldz,
          tile.aabb.minX,
          tile.aabb.minY,
          tile.aabb.minZ - 0.5,
          tile.aabb.maxX,
          tile.aabb.maxY,
          tile.aabb.maxZ + 0.5,
        );
        if (aabbHit === null) continue;
        const verts = tile.verticesCpu;
        const idx = tile.indicesCpu;
        const triCount = Math.floor(idx.length / 3);
        let tileT: number | null = null;
        if (triCount <= 20_000) {
          for (let ti = 0; ti < triCount; ti++) {
            const a = idx[ti * 3]! * 10;
            const b = idx[ti * 3 + 1]! * 10;
            const c = idx[ti * 3 + 2]! * 10;
            const th = rayIntersectTriangle(
              lox,
              loy,
              loz,
              ldx,
              ldy,
              ldz,
              verts[a]!,
              verts[a + 1]!,
              verts[a + 2]!,
              verts[b]!,
              verts[b + 1]!,
              verts[b + 2]!,
              verts[c]!,
              verts[c + 1]!,
              verts[c + 2]!,
            );
            if (th !== null && (tileT === null || th < tileT)) tileT = th;
          }
        } else {
          tileT = aabbHit;
        }
        if (tileT !== null) {
          const tWorld = tileT;
          if (bestWater === null || tWorld < bestWater.tWorld) {
            bestWater = { tile, tWorld };
          }
        }
      }
    }
    if (bestWater !== null) {
      const hitX = ray.origin[0] + ray.dir[0] * bestWater.tWorld;
      const hitY = ray.origin[1] + ray.dir[1] * bestWater.tWorld;
      const geo = flatWorldToGeo(hitX, hitY, flatRenderState.pan, flatRenderState.renderMapSize);
      const elev = frame.elevation(geo.lng, geo.lat) ?? 0;
      return {
        kind: "water",
        tileKey: bestWater.tile.key,
        ...(bestWater.tile.bodyTypes[0] === undefined ? {} : { bodyType: bestWater.tile.bodyTypes[0] }),
        lng: geo.lng,
        lat: geo.lat,
        elevation: elev,
        distanceMeters: bestWater.tWorld * metersPerUnit,
      };
    }

    // 3. Scene models
    const modelSnap = frame.sceneModelsPickData();
    if (modelSnap !== null && modelSnap.entries.length > 0) {
      let bestModel: { id: number; lng: number; lat: number; t: number } | null = null;
      for (const entry of modelSnap.entries) {
        if (!mat4Invert(invModel, entry.modelMatrix)) continue;
        mat4TransformInto(localOrig, invModel, ray.origin[0], ray.origin[1], ray.origin[2], 1);
        mat4TransformInto(localDir, invModel, ray.dir[0], ray.dir[1], ray.dir[2], 0);
        const boxT = rayIntersectAabb(
          localOrig[0]!,
          localOrig[1]!,
          localOrig[2]!,
          localDir[0]!,
          localDir[1]!,
          localDir[2]!,
          entry.boundsMin[0],
          entry.boundsMin[1],
          entry.boundsMin[2],
          entry.boundsMax[0],
          entry.boundsMax[1],
          entry.boundsMax[2],
        );
        if (boxT === null) continue;
        if (bestModel === null || boxT < bestModel.t) {
          bestModel = { id: entry.id, lng: entry.coordinate.longitude, lat: entry.coordinate.latitude, t: boxT };
        }
      }
      if (bestModel !== null) {
        const elev = frame.elevation(bestModel.lng, bestModel.lat) ?? 0;
        return {
          kind: "sceneModel",
          modelId: bestModel.id,
          lng: bestModel.lng,
          lat: bestModel.lat,
          elevation: elev,
          distanceMeters: bestModel.t * metersPerUnit,
        };
      }
    }

    // 4. Ground plane / terrain relief
    if (ray.dir[2] >= -1e-6) return null;
    let planeZ = 0;
    let tGround = -ray.origin[2] / ray.dir[2];
    if (!(tGround > 0) || !Number.isFinite(tGround)) return null;
    let geo = flatWorldToGeo(ray.origin[0] + ray.dir[0] * tGround, ray.origin[1] + ray.dir[1] * tGround, flatRenderState.pan, flatRenderState.renderMapSize);
    if (frame.relief?.isActive === true) {
      for (let iter = 0; iter < 3; iter++) {
        planeZ = this.reliefZAt(frame, geo.lng, geo.lat);
        const nextT = (planeZ - ray.origin[2]) / ray.dir[2];
        if (nextT > 0 && Number.isFinite(nextT)) {
          tGround = nextT;
          geo = flatWorldToGeo(ray.origin[0] + ray.dir[0] * tGround, ray.origin[1] + ray.dir[1] * tGround, flatRenderState.pan, flatRenderState.renderMapSize);
        }
      }
    }
    const elev = frame.elevation(geo.lng, geo.lat) ?? 0;
    return {
      kind: "ground",
      lng: geo.lng,
      lat: geo.lat,
      elevation: elev,
      distanceMeters: tGround * metersPerUnit,
    };
  }

  /**
   * Computes per-object `|objectBaseZ - drawnGroundZ|` across loaded procedural
   * buildings and `relativeToGround` instanced props against the active covering
   * `placement.displacement` terrain.
   */
  debugGroundContactError(): EndureGroundContactErrorReport {
    const frame = this.lastInput;
    const relief = frame?.relief;
    const reliefActive = relief !== undefined && relief.isActive;
    const samples: EndureGroundContactSample[] = [];
    let buildingCount = 0;
    let propCount = 0;
    let maxBuildingErrorMeters = 0;
    let maxPropErrorMeters = 0;

    if (frame === null || frame.renderSurfaceMode !== "flat") {
      return {
        reliefActive: false,
        buildingCount: 0,
        propCount: 0,
        maxBuildingErrorMeters: 0,
        maxPropErrorMeters: 0,
        maxErrorMeters: 0,
        samples,
      };
    }

    const scaleWorldPerMetre =
      reliefActive && relief.strength > 0 && relief.worldUnitsPerMetre > 0
        ? relief.strength * relief.worldUnitsPerMetre
        : ImmersiveMapProjection.worldUnitsPerMeter(
            ImmersiveMapProjection.latitudeFromNormalizedWorldY(frame.centerWorldMercator[1]),
            frame.flatRenderState.renderMapSize,
          );
    const invWorldPerMetre = scaleWorldPerMetre > 1e-12 ? 1 / scaleWorldPerMetre : 1;

    // Procedural buildings
    for (const tile of this.buildingTiles.values()) {
      const anchors = tile.buildingAnchors;
      if (anchors === undefined || anchors.length < 6) continue;
      const ground = resolveEndureGroundRelief(tile.tile, frame.groundPlacements, relief, frame.tileZoomLevel);
      const count = Math.floor(anchors.length / 6);
      const sizeM = tileSizeMetres(tile.tile);
      const invSize = sizeM > 0 ? 1 / sizeM : 0;
      const lifts = tile.lastLifts;

      for (let i = 0; i < count; i++) {
        let drawnGroundZ = 0;
        let objectBaseZ = 0;
        if (reliefActive && ground !== undefined) {
          const b = i * 6;
          const cx = anchors[b]!;
          const cy = anchors[b + 1]!;
          const minE = anchors[b + 2]!;
          const minN = anchors[b + 3]!;
          const maxE = anchors[b + 4]!;
          const maxN = anchors[b + 5]!;
          const sample = (e: number, n: number) =>
            ground.metresAtTileUV(Math.min(Math.max(e * invSize, 0), 1), Math.min(Math.max(1 - n * invSize, 0), 1));
          const centroidM = sample(cx, cy);
          const swM = sample(minE, minN);
          const seM = sample(maxE, minN);
          const nwM = sample(minE, maxN);
          const neM = sample(maxE, maxN);
          const minCorner = Math.min(swM, seM, nwM, neM);
          const maxCorner = Math.max(swM, seM, nwM, neM);
          const expectedUpperM = maxCorner - minCorner > 0.5 ? maxCorner : centroidM;
          drawnGroundZ = reliefLiftWorldZ(relief, expectedUpperM);
          const actualUpperM = lifts !== null && i < lifts.count ? lifts.pairs[i * 2]! : 0;
          objectBaseZ = reliefLiftWorldZ(relief, actualUpperM);
        }
        const absErrorWorld = Math.abs(objectBaseZ - drawnGroundZ);
        const absErrorMeters = absErrorWorld * invWorldPerMetre;
        buildingCount += 1;
        if (absErrorMeters > maxBuildingErrorMeters) maxBuildingErrorMeters = absErrorMeters;
        samples.push({
          kind: "building",
          id: `${tile.key}#${i}`,
          objectBaseZ,
          drawnGroundZ,
          absErrorWorld,
          absErrorMeters,
        });
      }
    }

    // Grounded instanced props
    for (const [batchKey, stored] of this.controller.instancedBatches) {
      for (let i = 0; i < stored.instances.length; i++) {
        const inst = stored.instances[i]!;
        if (inst.relativeToGround !== true && inst.altitudeMeters !== undefined) continue;
        let drawnGroundZ = 0;
        let objectBaseZ = 0;
        if (reliefActive) {
          const groundM = sampleEndureGroundMetresAtGeo(inst.lng, inst.lat, frame.groundPlacements, relief, frame.tileZoomLevel);
          const cachedM = this.propGroundCache.sample(inst, inst.lng, inst.lat, frame.groundPlacements, relief, frame.tileZoomLevel);
          if (groundM !== undefined) {
            const clampedGround = inst.clampSeaLevel === true ? Math.max(0, groundM) : groundM;
            drawnGroundZ = reliefLiftWorldZ(relief, clampedGround);
          }
          if (cachedM !== undefined) {
            const clampedCached = inst.clampSeaLevel === true ? Math.max(0, cachedM) : cachedM;
            objectBaseZ = reliefLiftWorldZ(relief, clampedCached);
          }
        }
        const absErrorWorld = Math.abs(objectBaseZ - drawnGroundZ);
        const absErrorMeters = absErrorWorld * invWorldPerMetre;
        propCount += 1;
        if (absErrorMeters > maxPropErrorMeters) maxPropErrorMeters = absErrorMeters;
        samples.push({
          kind: "prop",
          id: `${batchKey}:${inst.id ?? i}`,
          objectBaseZ,
          drawnGroundZ,
          absErrorWorld,
          absErrorMeters,
        });
      }
    }

    return {
      reliefActive,
      buildingCount,
      propCount,
      maxBuildingErrorMeters,
      maxPropErrorMeters,
      maxErrorMeters: Math.max(maxBuildingErrorMeters, maxPropErrorMeters),
      samples,
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.pipelines.destroy();
    this.pendingSrgbMips.clear();
    this.rasterOverlays.destroy();
    this.mvtRouteOverlays.destroy();
    this.userLocationOverlay.destroy();
    this.kitTilesRenderer.destroy();
    this.envUniformBuffer.destroy();
    this.buildingWorldCameraBuffer.destroy();
    this.buildingNearShadowCameraBuffer.destroy();
    this.buildingFarShadowCameraBuffer.destroy();
    this.kitWorldCameraBuffer.destroy();
    this.kitNearShadowCameraBuffer.destroy();
    this.kitFarShadowCameraBuffer.destroy();
    this.waterCameraBuffer.destroy();
    this.weatherCameraBuffer.destroy();
    this.cloudVertexBuffer.destroy();
    this.cloudIndexBuffer.destroy();
    this.clearLightningBuffer();
    this.volumeOverlayCameraBuffer.destroy();
    this.clearRoutes();
    this.clearVolumes();
    this.ssaoUniformBuffer.destroy();
    this.bloomHUniformBuffer.destroy();
    this.bloomVUniformBuffer.destroy();
    this.bloomCompUniformBuffer.destroy();
    this.releaseBloomTextures();
    this.releaseWaterReflectionTargets();
    this.waterReflFallbackTex.destroy();
    this.shadowMapFallbackTex.destroy();
    if (this.ownsFallbackShadowUniform) this.shadowUniformBuffer.destroy();
    this.lightCameraBuffer.destroy();
    this.lightInstanceBuffer?.destroy();
    this.lightInstanceBuffer = null;
    this.defaultWhiteTex.destroy();
    this.defaultBlackTex.destroy();
    this.fallbackReliefTex.destroy();
    this.fallbackReliefUniformBuffer.destroy();
    this.fallbackBuildingLiftsBuffer.destroy();
    this.buildingReliefLifts.evict();
    this.paletteTex?.destroy();
    this.facadeAtlasTex?.destroy();
    this.paletteTex = null;
    this.facadeAtlasTex = null;
    this.buildingTexturesBytes = 0;
    this.buildingTexturesRevision = -1;
    for (const tile of this.buildingTiles.values()) destroyBuildingTile(tile);
    this.buildingTiles.clear();
    for (const tile of this.waterTiles.values()) destroyWaterTile(tile);
    this.waterTiles.clear();
    for (const tile of this.dynamicWaterTiles.values()) destroyWaterTile(tile);
    this.dynamicWaterTiles.clear();
    for (const asset of this.instancedAssets.values()) this.destroyInstancedAsset(asset);
    this.instancedAssets.clear();
    for (const shared of this.sharedInstancedTextures.values()) shared.texture.destroy();
    this.sharedInstancedTextures.clear();
    for (const batch of this.instancedBatches.values()) {
      destroyInstancedBatch(batch);
    }
    this.instancedBatches.clear();
    for (const camSlot of this.tilePropCameras.values()) {
      camSlot.camWorldBuffer.destroy();
      camSlot.camNearBuffer.destroy();
      camSlot.camFarBuffer.destroy();
    }
    this.tilePropCameras.clear();
    this.sortedPropWorldDraws.length = 0;
    this.sortedPropNearShadowDraws.length = 0;
    this.sortedPropFarShadowDraws.length = 0;
    this.sortedPropDrawPool.length = 0;
    this.sortedPropDrawPoolCursor = 0;
    this.drawnInstancedPropCountLastFrame = 0;
    this.drawnInstancedTriangleCountLastFrame = 0;
    this.visiblePickProps = [];
    this.lastInput = null;
    this.shadowSentinel = null;
    this.baseGpuBytes = 0;
    this.frameCounter = 0;
  }

  // MARK: Sync & Resource Management

  private syncBuildingTextures(): void {
    const tex = this.controller.proceduralBuildingTextures;
    if (tex === null || tex.revision === this.buildingTexturesRevision) return;
    if (this.paletteTex !== null) {
      this.pendingSrgbMips.delete(this.paletteTex);
      this.paletteTex.destroy();
    }
    if (this.facadeAtlasTex !== null) {
      this.pendingSrgbMips.delete(this.facadeAtlasTex);
      this.facadeAtlasTex.destroy();
    }
    const p = this.uploadSrgbMipmappedTexture("endure building palette", tex.palette);
    const f = this.uploadSrgbMipmappedTexture("endure facade atlas", tex.facadeAtlas);
    this.paletteTex = p.texture;
    this.facadeAtlasTex = f.texture;
    this.buildingTexturesBytes = p.bytes + f.bytes;
    this.buildingTexturesRevision = tex.revision;
    this.buildingWorldGroup = this.makeBuildingFrameGroup(this.buildingWorldCameraBuffer, true);
    this.buildingNearShadowGroup = this.makeBuildingFrameGroup(this.buildingNearShadowCameraBuffer, false);
    this.buildingFarShadowGroup = this.makeBuildingFrameGroup(this.buildingFarShadowCameraBuffer, false);
    if (this.buildingReflCameraBuffer !== null) {
      this.buildingReflGroup = this.makeBuildingFrameGroup(this.buildingReflCameraBuffer, false);
    }
  }

  private syncBuildingTiles(): void {
    const desired = this.controller.proceduralBuildingTiles;
    let changed = false;
    for (const [key, gpu] of this.buildingTiles) {
      if (!desired.has(key)) {
        this.buildingReliefLifts.delete(gpu);
        destroyBuildingTile(gpu);
        this.buildingTiles.delete(key);
        changed = true;
      }
    }
    const startMs = performance.now();
    let uploadedCount = 0;
    let uploadedBytes = 0;
    let hasRemaining = false;

    for (const [key, stored] of desired) {
      const existing = this.buildingTiles.get(key);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (
        uploadedCount > 0 &&
        (uploadedCount >= MAX_BUILDING_TILE_UPLOADS_PER_FRAME ||
          uploadedBytes >= MAX_BUILDING_TILE_UPLOAD_BYTES ||
          performance.now() - startMs >= MAX_BUILDING_TILE_UPLOAD_MS)
      ) {
        hasRemaining = true;
        break;
      }
      if (existing !== undefined) {
        this.buildingReliefLifts.delete(existing);
        destroyBuildingTile(existing);
      }
      const { input } = stored;
      if (input.vertices.length === 0) {
        this.buildingTiles.delete(key);
        changed = true;
        continue;
      }
      const vertexBuffer = createDataBuffer(this.device, `endure bldg vb ${key}`, input.vertices, GPUBufferUsage.VERTEX);
      const opaqueIndexBuffer = input.opaqueIndices.length > 0 ? createDataBuffer(this.device, `endure bldg ib ${key}`, input.opaqueIndices, GPUBufferUsage.INDEX) : null;
      const contactIndexBuffer = input.contactIndices.length > 0 ? createDataBuffer(this.device, `endure bldg contact ib ${key}`, input.contactIndices, GPUBufferUsage.INDEX) : null;
      const uniformBuffer = createUniform(this.device, `endure bldg tile ubo ${key}`, ENDURE_BUILDING_TILE_BYTES);
      const reliefUniformBuffer = createUniform(this.device, `endure bldg relief ubo ${key}`, ENDURE_BUILDING_RELIEF_UNIFORM_BYTES);
      const uniformGroup = this.device.createBindGroup({
        label: `endure bldg tile ${key}`,
        layout: this.pipelines.buildingTileLayout,
        entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
      });
      const gpuBytes =
        vertexBuffer.size + (opaqueIndexBuffer?.size ?? 0) + (contactIndexBuffer?.size ?? 0) + uniformBuffer.size + reliefUniformBuffer.size;
      const spans = input.buildingSpans ?? [];
      const spanBounds = computeBuildingSpanBounds(input.tileLat, input.tileLng, spans);
      const aabb = spans.length > 0 ? computeBuildingSpansAabb(spans) : computeVertexAabb(input.vertices, ENDURE_BUILDING_VERTEX_FLOATS);
      this.buildingTiles.set(key, {
        key,
        tile: { z: input.z, x: input.x, y: input.y },
        revision: stored.revision,
        tileLat: input.tileLat,
        tileLng: input.tileLng,
        vertexBuffer,
        opaqueIndexBuffer,
        opaqueIndexCount: input.opaqueIndices.length,
        contactIndexBuffer,
        contactIndexCount: input.contactIndices.length,
        uniformBuffer,
        uniformGroup,
        reliefUniformBuffer,
        buildingAnchors: input.buildingAnchors,
        liftStorageBuffer: null,
        liftStorageCapacityFloats: 0,
        liftUploadedKey: null,
        reliefGroup: null,
        reliefTextureId: -1,
        reliefStorageBufferBound: null,
        activeReliefGroup: this.fallbackBuildingReliefGroup,
        lastLifts: null,
        lastLiftMinWorldZ: 0,
        lastLiftMaxWorldZ: 0,
        aabb,
        buildingSpans: spans,
        spanBounds,
        gpuBytes,
        lastOriginX: 0,
        lastOriginY: 0,
        lastOriginZ: 0,
        lastUnitsPerMeter: 0,
        lastZScale: 0,
        lastUsedFrame: this.frameCounter,
      });
      changed = true;
      uploadedCount += 1;
      uploadedBytes += gpuBytes;
    }
    if (changed) {
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
    }
    if (hasRemaining) {
      this.requestFrameCallback();
    }
  }

  private syncWaterTiles(): void {
    const desired = this.controller.groundWaterTiles;
    for (const [key, gpu] of this.waterTiles) {
      if (!desired.has(key)) {
        destroyWaterTile(gpu);
        this.waterTiles.delete(key);
      }
    }
    for (const [key, stored] of desired) {
      const existing = this.waterTiles.get(key);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (existing !== undefined) destroyWaterTile(existing);
      const { input } = stored;
      if (input.vertices.length === 0 || input.indices.length === 0) {
        this.waterTiles.delete(key);
        continue;
      }
      const tile: Tile =
        input.z !== undefined && input.x !== undefined && input.y !== undefined
          ? { z: input.z, x: input.x, y: input.y }
          : parseSlippyTileKey(key) ?? tileFromGeo(input.tileLng, input.tileLat, 15);
      this.waterTiles.set(
        key,
        this.uploadWaterMesh(key, tile, stored.revision, input.tileLat, input.tileLng, input.vertices, input.indices, input.bodyTypes ?? []),
      );
    }
  }

  private syncDynamicWaterMeshes(): void {
    const desired: ReadonlyMap<string, StoredDynamicWaterMesh> = this.controller.dynamicWaterMeshes;
    for (const [key, gpu] of this.dynamicWaterTiles) {
      if (!desired.has(key)) {
        destroyWaterTile(gpu);
        this.dynamicWaterTiles.delete(key);
      }
    }
    for (const [key, stored] of desired) {
      const existing = this.dynamicWaterTiles.get(key);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (existing !== undefined) destroyWaterTile(existing);
      this.dynamicWaterTiles.set(
        key,
        this.uploadWaterMesh(key, parseSlippyTileKey(key), stored.revision, stored.originLat, stored.originLng, stored.vertices, stored.indices, ["dynamic"]),
      );
    }
  }

  private uploadWaterMesh(
    key: string,
    tile: Tile | null,
    revision: number,
    tileLat: number,
    tileLng: number,
    vertices: Float32Array,
    indices: Uint32Array,
    bodyTypes: readonly string[],
  ): GpuWaterTile {
    const vertexBuffer = createDataBuffer(this.device, `endure water vb ${key}`, vertices, GPUBufferUsage.VERTEX);
    const indexBuffer = createDataBuffer(this.device, `endure water ib ${key}`, indices, GPUBufferUsage.INDEX);
    const uniformBuffer = createUniform(this.device, `endure water ubo ${key}`, ENDURE_WATER_TILE_BYTES);
    const reliefUniformBuffer = createUniform(this.device, `endure water relief ubo ${key}`, ENDURE_RELIEF_UNIFORM_BYTES);
    const uniformGroup = this.device.createBindGroup({
      label: `endure water tile ${key}`,
      layout: this.pipelines.waterTileLayout,
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    });
    const waterStats = computeWaterSurfaceStats(vertices, indices);
    return {
      key,
      tile,
      revision,
      tileLat,
      tileLng,
      bodyTypes,
      verticesCpu: vertices,
      indicesCpu: indices,
      vertexBuffer,
      indexBuffer,
      indexCount: indices.length,
      uniformBuffer,
      uniformGroup,
      reliefUniformBuffer,
      reliefGroup: null,
      reliefTextureId: -1,
      activeReliefGroup: this.fallbackReliefSubrectGroup,
      lastLiftWorldZ: 0,
      aabb: computeVertexAabb(vertices, 10),
      hasAnimatedWater: waterStats.hasAnimatedWater,
      waterAreaM2: waterStats.waterAreaM2,
      waterCentroidLocal: waterStats.waterCentroidLocal,
      waterRadiusM: waterStats.waterRadiusM,
      gpuBytes: vertexBuffer.size + indexBuffer.size + uniformBuffer.size + reliefUniformBuffer.size,
      lastOriginX: 0,
      lastOriginY: 0,
      lastOriginZ: 0,
      lastUnitsPerMeter: 0,
      lastZScale: 0,
    };
  }

  private updateWaterTileUniforms(frame: EndureWorldFrameInput, map: ReadonlyMap<string, GpuWaterTile>): void {
    const { flatRenderState, relief } = frame;
    const anchor = this.waterAnchorMercator ?? [0.5, 0.5];
    const circum = ImmersiveMapProjection.earthCircumferenceMeters;
    for (const tile of map.values()) {
      const { x, y, unitsPerMeter } = geoToFlatWorld(tile.tileLng, tile.tileLat, flatRenderState.pan, flatRenderState.renderMapSize);
      tile.lastOriginX = x;
      tile.lastOriginY = y;
      tile.lastOriginZ = 0;
      tile.lastUnitsPerMeter = unitsPerMeter;
      tile.lastZScale = unitsPerMeter;
      const [mx, my] = ImmersiveMapProjection.worldMercator(tile.tileLat * DEG2RAD, tile.tileLng * DEG2RAD);
      const cosLat = Math.max(0.08, Math.cos(tile.tileLat * DEG2RAD));
      const originMetreX = (mx - anchor[0]) * circum * cosLat;
      const originMetreY = (anchor[1] - my) * circum * cosLat;
      // originMetres.z carries tile_u (`unitsPerMeter`) for clearanceM * tile.originMetres.z in endure-water.wgsl.
      writeTileModelUniform(this.waterTileStaging, x, y, 0, unitsPerMeter, originMetreX, originMetreY, unitsPerMeter, 0, unitsPerMeter);
      this.device.queue.writeBuffer(tile.uniformBuffer, 0, this.waterTileStaging);

      const ground = tile.tile !== null ? resolveEndureGroundRelief(tile.tile, frame.groundPlacements, relief, frame.tileZoomLevel) : undefined;
      if (ground !== undefined && relief !== undefined && relief.isActive) {
        const sizeM = tileSizeMetres(tile.tile!);
        // EndureWaterReliefUniform: subrect = (originX, originY, scale, tileSizeM),
        // frame = (worldUnitsPerMetre, datumMetres, strength, 0).
        this.reliefUniformStaging[0] = ground.originX;
        this.reliefUniformStaging[1] = ground.originY;
        this.reliefUniformStaging[2] = ground.scale;
        this.reliefUniformStaging[3] = sizeM;
        this.reliefUniformStaging[4] = relief.worldUnitsPerMetre;
        this.reliefUniformStaging[5] = relief.datumMetres;
        this.reliefUniformStaging[6] = relief.strength;
        this.reliefUniformStaging[7] = 0;
        this.device.queue.writeBuffer(tile.reliefUniformBuffer, 0, this.reliefUniformStaging);

        const texId = ground.terrain.texture.id;
        if (tile.reliefGroup === null || tile.reliefTextureId !== texId) {
          const view = (ground.terrain.texture as GpuReliefTexture).view ?? this.fallbackReliefView;
          tile.reliefGroup = this.device.createBindGroup({
            label: `endure water relief ${tile.key}`,
            layout: this.pipelines.reliefSubrectLayout,
            entries: [
              { binding: 0, resource: { buffer: tile.reliefUniformBuffer } },
              { binding: 1, resource: view },
              { binding: 2, resource: this.pipelines.linearSampler },
            ],
          });
          tile.reliefTextureId = texId;
        }
        tile.activeReliefGroup = tile.reliefGroup;
        tile.lastLiftWorldZ = reliefLiftWorldZ(relief, ground.metresAtTileUV(0.5, 0.5));
      } else {
        tile.activeReliefGroup = this.fallbackReliefSubrectGroup;
        tile.lastLiftWorldZ = 0;
      }
    }
  }

  private syncInstancedAssets(): void {
    const desired: ReadonlyMap<string, StoredInstancedAsset> = this.controller.instancedAssets;
    for (const [id, gpu] of this.instancedAssets) {
      if (!desired.has(id)) {
        this.destroyInstancedAsset(gpu);
        this.instancedAssets.delete(id);
      }
    }
    const startMs = performance.now();
    let textureUploads = 0;
    let hasRemaining = false;

    for (const [id, stored] of desired) {
      const existing = this.instancedAssets.get(id);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (
        textureUploads > 0 &&
        stored.mesh.texture !== undefined &&
        (textureUploads >= MAX_INSTANCED_ASSET_TEXTURE_UPLOADS_PER_FRAME || performance.now() - startMs >= MAX_INSTANCED_ASSET_UPLOAD_MS)
      ) {
        hasRemaining = true;
        break;
      }
      if (existing !== undefined) this.destroyInstancedAsset(existing);
      const { mesh } = stored;
      if (mesh.vertices.length === 0 || mesh.indices.length === 0) {
        this.instancedAssets.delete(id);
        continue;
      }
      const vertexBuffer = createDataBuffer(this.device, `endure kit vb ${id}`, mesh.vertices, GPUBufferUsage.VERTEX);
      const indexBuffer = createDataBuffer(this.device, `endure kit ib ${id}`, mesh.indices, GPUBufferUsage.INDEX);
      let texture: GPUTexture | null = null;
      let sharedTexture: SharedInstancedTexture | null = null;
      let textureGroup: GPUBindGroup;
      let unsharedTexBytes = 0;
      if (mesh.texture !== undefined) {
        const acquired = this.acquireSharedInstancedTexture(`endure kit tex ${id}`, mesh.texture);
        if (acquired.shared !== null) {
          sharedTexture = acquired.shared;
          texture = acquired.shared.texture;
          textureGroup = acquired.shared.group;
        } else {
          texture = acquired.texture;
          textureGroup = acquired.group;
          unsharedTexBytes = acquired.bytes;
        }
        if (acquired.didUpload) {
          textureUploads += 1;
        }
      } else {
        textureGroup = this.device.createBindGroup({
          label: `endure kit tex ${id}`,
          layout: this.pipelines.kitTextureLayout,
          entries: [
            { binding: 0, resource: this.defaultWhiteTex.createView() },
            { binding: 1, resource: this.pipelines.repeatSampler },
          ],
        });
      }
      const aabb = computeVertexAabb(mesh.vertices, 9);
      const localRadiusXZ = computeVertexHorizontalRadiusXY(mesh.vertices, 9);
      const meshId = this.nextInstancedMeshId++;
      const texSortId =
        sharedTexture !== null ? sharedTexture.id : texture !== null ? (0x80000000 | meshId) >>> 0 : 0;
      this.instancedAssets.set(id, {
        meshId,
        texSortId,
        assetId: id,
        revision: stored.revision,
        vertexBuffer,
        indexBuffer,
        indexCount: mesh.indices.length,
        texture,
        sharedTexture,
        textureGroup,
        aabb,
        localRadiusXZ,
        boundingRadiusMeters: mesh.boundingRadiusMeters ?? Math.max(0.5, aabb.radius),
        maxDrawDistanceMeters: mesh.maxDrawDistanceMeters,
        gpuBytes: vertexBuffer.size + indexBuffer.size + unsharedTexBytes,
      });
    }
    if (hasRemaining) {
      this.requestFrameCallback();
    }
  }

  private acquireSharedInstancedTexture(
    label: string,
    source: EndureTextureSource,
  ):
    | { readonly shared: SharedInstancedTexture; readonly didUpload: boolean }
    | { readonly shared: null; readonly texture: GPUTexture; readonly group: GPUBindGroup; readonly bytes: number; readonly didUpload: boolean } {
    const resolved = resolveDedupTextureSource(source);
    if (resolved !== null) {
      const existing = this.sharedInstancedTextures.get(resolved.key);
      if (existing !== undefined) {
        existing.refCount += 1;
        return { shared: existing, didUpload: false };
      }
      const up = this.uploadSrgbMipmappedTexture(label, resolved.uploadSource);
      const group = this.device.createBindGroup({
        label,
        layout: this.pipelines.kitTextureLayout,
        entries: [
          { binding: 0, resource: up.texture.createView() },
          { binding: 1, resource: this.pipelines.repeatSampler },
        ],
      });
      const entry: SharedInstancedTexture = {
        id: this.nextSharedTextureId++,
        key: resolved.key,
        texture: up.texture,
        group,
        bytes: up.bytes,
        refCount: 1,
      };
      this.sharedInstancedTextures.set(resolved.key, entry);
      return { shared: entry, didUpload: true };
    }
    const up = this.uploadSrgbMipmappedTexture(label, source);
    const group = this.device.createBindGroup({
      label,
      layout: this.pipelines.kitTextureLayout,
      entries: [
        { binding: 0, resource: up.texture.createView() },
        { binding: 1, resource: this.pipelines.repeatSampler },
      ],
    });
    return { shared: null, texture: up.texture, group, bytes: up.bytes, didUpload: true };
  }

  private destroyInstancedAsset(asset: GpuInstancedAsset): void {
    asset.vertexBuffer.destroy();
    asset.indexBuffer.destroy();
    if (asset.sharedTexture !== null) {
      asset.sharedTexture.refCount -= 1;
      if (asset.sharedTexture.refCount <= 0) {
        this.pendingSrgbMips.delete(asset.sharedTexture.texture);
        asset.sharedTexture.texture.destroy();
        this.sharedInstancedTextures.delete(asset.sharedTexture.key);
      }
    } else if (asset.texture !== null) {
      this.pendingSrgbMips.delete(asset.texture);
      asset.texture.destroy();
    }
  }

  private resolveInstancedAssetForDetail(batch: GpuInstancedBatch, detailLevel = batch.activeDetailLevel): GpuInstancedAsset | undefined {
    if (detailLevel >= 1) {
      const lod1 = this.instancedAssets.get(batch.lod1AssetId);
      if (lod1 !== undefined && lod1.indexCount > 0) return lod1;
    }
    return this.instancedAssets.get(batch.assetId);
  }

  /** Dense CHM-covered `z15` tile keys (`"15/x/y"`, `>= 30` Endure trees) suppressing upstream trees at `z >= 15`. */
  get endureTreeCoveredZ15Tiles(): ReadonlySet<string> {
    return this.controller.endureTreeCoveredZ15Tiles;
  }

  /** `8.0 m` normalized Mercator clearance boxes for sparse Endure trees (`1..29` per z15 tile), applied at `z >= 15`. */
  get endureTreeSparseFootprints(): readonly ArchiveModelFootprint[] {
    return this.controller.endureTreeSparseFootprints;
  }

  /** Monotonic revision bumped ONLY when an Endure tree prop batch is added, updated, or removed. */
  get endureTreeSuppressionVersion(): number {
    return this.controller.endureTreeSuppressionVersion;
  }

  private computeGlobalBuildingsFootprintsKey(): string {
    const parts: string[] = [];
    for (const bt of this.buildingTiles.values()) {
      if (bt.buildingSpans.length > 0) {
        parts.push(`b:${bt.key}:${bt.revision}`);
      }
    }
    for (const [k, kt] of this.controller.kitTiles.tiles) {
      if (kt.buildingSpans.length > 0) {
        parts.push(`k:${k}:${kt.revision}`);
      }
    }
    return parts.join("|");
  }

  private getKitTileSpanBounds(kt: { readonly tileLat: number; readonly tileLng: number; readonly buildingSpans: readonly EndureBuildingPickSpan[] }): BuildingSpanBounds | null {
    const cached = this.kitSpanBoundsCache.get(kt);
    if (cached !== undefined) return cached;
    const computed = computeBuildingSpanBounds(kt.tileLat, kt.tileLng, kt.buildingSpans);
    this.kitSpanBoundsCache.set(kt, computed);
    return computed;
  }

  private isSuppressedByBuildingClearance(
    assetId: string,
    localRadiusXZ: number,
    inst: EndureInstanceInput,
    isStaticTileProp: boolean,
    modelFootprints: readonly ArchiveModelFootprint[],
  ): boolean {
    if (inst.landmark === true || inst.category === "landmark") return false;
    const isFoliage = isEndureFoliageAssetId(assetId);
    const crownRM = propBuildingClearanceRadiusMeters(assetId, localRadiusXZ, inst.scale);
    const instLatRad = inst.lat * DEG2RAD;
    const [instNx, instNy] = ImmersiveMapProjection.worldMercator(instLatRad, inst.lng * DEG2RAD);

    if (modelFootprints.length > 0) {
      const elevM = inst.altitudeMeters ?? 0;
      const padNorm =
        crownRM > 0 ? crownRM / (40_075_016.686 * Math.max(1e-6, Math.abs(Math.cos(instLatRad)))) : 0;
      for (let i = 0; i < modelFootprints.length; i++) {
        if (footprintContainsMercatorXYZExpanded(modelFootprints[i]!, instNx, instNy, elevM, padNorm)) {
          return true;
        }
      }
    }

    if (isStaticTileProp || isFoliage) {
      for (const bt of this.buildingTiles.values()) {
        if (bt.spanBounds !== null && buildingSpansHitExpanded(instNx, instNy, crownRM, bt.spanBounds, bt.buildingSpans)) {
          return true;
        }
      }
      for (const kt of this.controller.kitTiles.tiles.values()) {
        if (kt.buildingSpans.length === 0) continue;
        const bounds = this.getKitTileSpanBounds(kt);
        if (bounds !== null && buildingSpansHitExpanded(instNx, instNy, crownRM, bounds, kt.buildingSpans)) {
          return true;
        }
      }
    }
    return false;
  }

  private acquireTilePropCameraSlot(camKey: string): TilePropCameraSlot {
    const existing = this.tilePropCameras.get(camKey);
    if (existing !== undefined) return existing;
    const camWorldBuffer = createUniform(this.device, `endure tile prop cam w ${camKey}`, ENDURE_KIT_CAMERA_BYTES);
    const camNearBuffer = createUniform(this.device, `endure tile prop cam n ${camKey}`, ENDURE_KIT_CAMERA_BYTES);
    const camFarBuffer = createUniform(this.device, `endure tile prop cam f ${camKey}`, ENDURE_KIT_CAMERA_BYTES);
    const slot: TilePropCameraSlot = {
      key: camKey,
      id: this.nextTilePropCameraId++,
      camWorldBuffer,
      camWorldGroup: this.makeKitFrameGroup(camWorldBuffer, true),
      camNearBuffer,
      camNearGroup: this.makeKitFrameGroup(camNearBuffer, false),
      camFarBuffer,
      camFarGroup: this.makeKitFrameGroup(camFarBuffer, false),
      lastComputedFrame: -1,
      lastWorldUploadedFrame: -1,
      lastShadowUploadedFrame: -1,
      eyeLocal: [0, 0, 0],
      shadowOriginScale: [0, 0, 0, 1],
      pvTile: new Float64Array(16),
      nearLightPvTile: new Float64Array(16),
      farLightPvTile: new Float64Array(16),
      hasNearLightPv: false,
      hasFarLightPv: false,
    };
    this.tilePropCameras.set(camKey, slot);
    return slot;
  }

  private pushSortedPropDraw(
    target: SortedPropDraw[],
    asset: GpuInstancedAsset,
    camId: number,
    camGroup: GPUBindGroup,
    instGroup: GPUBindGroup,
    instanceCount: number,
  ): void {
    let entry: SortedPropDraw;
    if (this.sortedPropDrawPoolCursor < this.sortedPropDrawPool.length) {
      entry = this.sortedPropDrawPool[this.sortedPropDrawPoolCursor++]!;
      entry.texSortId = asset.texSortId;
      entry.meshId = asset.meshId;
      entry.camId = camId;
      entry.asset = asset;
      entry.camGroup = camGroup;
      entry.instGroup = instGroup;
      entry.instanceCount = instanceCount;
    } else {
      entry = {
        texSortId: asset.texSortId,
        meshId: asset.meshId,
        camId,
        asset,
        camGroup,
        instGroup,
        instanceCount,
      };
      this.sortedPropDrawPool.push(entry);
      this.sortedPropDrawPoolCursor += 1;
    }
    target.push(entry);
  }

  private buildTilePropQuartersGpu(
    batchKey: string,
    assetId: string,
    localRadiusXZ: number,
    tile: { readonly z: number; readonly x: number; readonly y: number },
    tileLat: number,
    tileLng: number,
    rawInstances: readonly EndureInstanceInput[],
    modelFootprints: readonly ArchiveModelFootprint[],
    frame: EndureWorldFrameInput,
  ): {
    readonly quarters: [TilePropQuarterGpu | null, TilePropQuarterGpu | null, TilePropQuarterGpu | null, TilePropQuarterGpu | null];
    readonly quarterStarts: readonly [number, number, number, number, number];
    readonly gpuBytes: number;
    readonly rejectedCount: number;
  } {
    const { quarters: sortedQ, quarterStarts } = partitionAndSortTileQuarters(tile, rawInstances, TILE_PROP_MAXIMUM_PER_TILE);
    const outQuarters: [TilePropQuarterGpu | null, TilePropQuarterGpu | null, TilePropQuarterGpu | null, TilePropQuarterGpu | null] = [
      null,
      null,
      null,
      null,
    ];
    let totalBytes = 0;
    let rejectedCount = 0;
    const reliefStrength = frame.relief?.isActive === true ? frame.relief.strength : 0;

    for (let q = 0; q < 4; q++) {
      const src = sortedQ[q]!;
      if (src.length === 0) continue;
      const kept: EndureInstanceInput[] = [];
      for (let i = 0; i < src.length; i++) {
        const inst = src[i]!;
        if (this.isSuppressedByBuildingClearance(assetId, localRadiusXZ, inst, true, modelFootprints)) {
          rejectedCount += 1;
          continue;
        }
        kept.push(inst);
      }
      if (kept.length === 0) continue;
      const staging = new Float32Array(kept.length * INSTANCE_FLOATS);
      let minX = Number.POSITIVE_INFINITY;
      let minY = Number.POSITIVE_INFINITY;
      let minZ = Number.POSITIVE_INFINITY;
      let maxX = Number.NEGATIVE_INFINITY;
      let maxY = Number.NEGATIVE_INFINITY;
      let maxZ = Number.NEGATIVE_INFINITY;
      let maxScaleXZ = 0;
      let maxScaleY = 0;
      for (let i = 0; i < kept.length; i++) {
        const inst = kept[i]!;
        let groundM = 0;
        if (reliefStrength > 0 && (inst.relativeToGround === true || inst.altitudeMeters === undefined)) {
          const sampled = this.propGroundCache.sample(inst, inst.lng, inst.lat, frame.groundPlacements, frame.relief, frame.tileZoomLevel);
          if (sampled !== undefined) {
            groundM = inst.clampSeaLevel === true ? Math.max(0, sampled) : sampled;
          }
        }
        const off = i * INSTANCE_FLOATS;
        writeTileLocalInstanceRecord(staging, off, tileLat, tileLng, inst, groundM, reliefStrength);
        const tx = staging[off + 12]!;
        const ty = staging[off + 13]!;
        const tz = staging[off + 14]!;
        if (tx < minX) minX = tx;
        if (tx > maxX) maxX = tx;
        if (ty < minY) minY = ty;
        if (ty > maxY) maxY = ty;
        if (tz < minZ) minZ = tz;
        if (tz > maxZ) maxZ = tz;
        let sHoriz = 1;
        let sVert = 1;
        if (typeof inst.scale === "number") {
          sHoriz = Math.abs(inst.scale);
          sVert = Math.abs(inst.scale);
        } else if (inst.scale !== undefined) {
          sHoriz = Math.max(Math.abs(inst.scale[0]), Math.abs(inst.scale[1]));
          sVert = Math.abs(inst.scale[2]);
        }
        if (sHoriz > maxScaleXZ) maxScaleXZ = sHoriz;
        if (sVert > maxScaleY) maxScaleY = sVert;
      }
      const padXY = maxScaleXZ * 4.0;
      const buf = createInstanceStorage(this.device, `endure tile prop ${batchKey} q${q}`, kept.length);
      this.device.queue.writeBuffer(buf, 0, staging, 0, kept.length * INSTANCE_FLOATS);
      const grp = this.makeKitInstanceGroup(buf);
      totalBytes += buf.size;
      outQuarters[q] = {
        count: kept.length,
        buffer: buf,
        group: grp,
        aabbMinX: minX - padXY,
        aabbMinY: minY - padXY,
        aabbMinZ: minZ - 2.0,
        aabbMaxX: maxX + padXY,
        aabbMaxY: maxY + padXY,
        aabbMaxZ: maxZ + maxScaleY * 12.0,
        gpuBytes: buf.size,
        instances: kept,
      };
    }
    return { quarters: outQuarters, quarterStarts, gpuBytes: totalBytes, rejectedCount };
  }

  private updateInstancedBatches(frame: EndureWorldFrameInput, camMetersPerUnit: number, hasShadows: boolean): void {
    const desired: ReadonlyMap<string, StoredInstancedBatch> = this.controller.instancedBatches;
    let batchTopologyChanged = false;
    for (const [key, gpu] of this.instancedBatches) {
      if (!desired.has(key)) {
        destroyInstancedBatch(gpu);
        this.instancedBatches.delete(key);
        batchTopologyChanged = true;
      }
    }

    this.sortedPropDrawPoolCursor = 0;
    this.sortedPropWorldDraws.length = 0;
    this.sortedPropNearShadowDraws.length = 0;
    this.sortedPropFarShadowDraws.length = 0;

    const { flatRenderState, cameraEye } = frame;
    const modelFootprints = resolveModelFootprints(frame.modelFootprints);
    const footprintsKey = computeModelFootprintsKey(modelFootprints);
    const globalBuildingsKey = this.computeGlobalBuildingsFootprintsKey();
    const detailLevel = tilePropDetailLevel(frame.planningZoom);
    const reliefKey =
      frame.relief?.isActive === true
        ? `1:${frame.relief.strength.toFixed(4)}:${frame.tileZoomLevel}`
        : "0";
    const resolvedShadows = frame.resolvedShadowFrameState;
    const nearLightPv = resolvedShadows?.lightProjectionView;
    const farLightPv = resolvedShadows?.farLightProjectionView;

    // First pass: ensure tile-prop static quarter buffers exist & count per-tile totals for maximumPerTile=4000.
    const tileTotals = new Map<string, number>();
    const activeCamKeys = new Set<string>();
    for (const [batchKey, stored] of desired) {
      const asset = this.instancedAssets.get(stored.assetId);
      if (asset === undefined || stored.instances.length === 0) {
        const prev = this.instancedBatches.get(batchKey);
        if (prev !== undefined) {
          if (prev.casterCount > 0) batchTopologyChanged = true;
          prev.visibleCount = 0;
          prev.casterCount = 0;
        }
        continue;
      }

      let gpuBatch = this.instancedBatches.get(batchKey);
      let boundsDirty = false;
      if (gpuBatch === undefined) {
        gpuBatch = this.createInstancedBatch(batchKey, stored.assetId, Math.max(16, stored.instances.length));
        this.instancedBatches.set(batchKey, gpuBatch);
        batchTopologyChanged = true;
        boundsDirty = true;
      } else if (gpuBatch.revision !== stored.revision || gpuBatch.assetId !== stored.assetId) {
        gpuBatch.assetId = stored.assetId;
        gpuBatch.lod1AssetId = `${stored.assetId}_lod1`;
        gpuBatch.revision = stored.revision;
        batchTopologyChanged = true;
        boundsDirty = true;
      }
      if (boundsDirty || gpuBatch.boundsAssetRevision !== asset.revision) {
        gpuBatch.bounds = computeInstancedBatchBounds(stored.instances, asset.boundingRadiusMeters, asset.maxDrawDistanceMeters);
        gpuBatch.boundsAssetRevision = asset.revision;
        gpuBatch.revision = stored.revision;
      }
      gpuBatch.activeDetailLevel = detailLevel;

      const parsedTile = parseTilePropKey(batchKey);
      const isStaticTileProp = parsedTile !== null && gpuBatch.bounds.maxDrawDistanceMeters <= 700;
      if (isStaticTileProp && parsedTile !== null) {
        const batchReliefKey = gpuBatch.bounds.hasRelativeToGround ? reliefKey : "0";
        const camKey = `${parsedTile.z}/${parsedTile.x}/${parsedTile.y}:${gpuBatch.bounds.hasRelativeToGround ? 1 : 0}`;
        activeCamKeys.add(camKey);
        let tp = gpuBatch.tileProp;
        if (tp === null || tp.camKey !== camKey) {
          if (tp !== null) {
            for (const q of tp.quarters) q?.buffer.destroy();
          }
          const { lat: tileLat, lng: tileLng } = tileCenterGeo(parsedTile.z, parsedTile.x, parsedTile.y);
          tp = {
            tile: parsedTile,
            tileLat,
            tileLng,
            camKey,
            quarterStarts: [0, 0, 0, 0, 0],
            quarters: [null, null, null, null],
            builtFootprintsKey: "\u0000",
            builtBuildingsKey: "\u0000",
            builtReliefKey: "\u0000",
            builtLocalRadiusXZ: -1,
            quarterGpuBytes: 0,
          };
          gpuBatch.tileProp = tp;
        }
        this.acquireTilePropCameraSlot(camKey);
        const needsRebuild =
          boundsDirty ||
          tp.builtFootprintsKey !== footprintsKey ||
          tp.builtBuildingsKey !== globalBuildingsKey ||
          tp.builtReliefKey !== batchReliefKey ||
          tp.builtLocalRadiusXZ !== asset.localRadiusXZ;
        if (needsRebuild) {
          for (const q of tp.quarters) q?.buffer.destroy();
          const built = this.buildTilePropQuartersGpu(
            batchKey,
            stored.assetId,
            asset.localRadiusXZ,
            parsedTile,
            tp.tileLat,
            tp.tileLng,
            stored.instances,
            modelFootprints,
            frame,
          );
          tp.quarters = built.quarters;
          (tp as { quarterStarts: readonly [number, number, number, number, number] }).quarterStarts = built.quarterStarts;
          tp.builtFootprintsKey = footprintsKey;
          tp.builtBuildingsKey = globalBuildingsKey;
          tp.builtReliefKey = batchReliefKey;
          tp.builtLocalRadiusXZ = asset.localRadiusXZ;
          tp.quarterGpuBytes = built.gpuBytes;
          gpuBatch.gpuBytes = built.gpuBytes;
          gpuBatch.rejectedByBuildingClearance = built.rejectedCount;
          this.instancedBatchRebuildsTotalCount += 1;
          batchTopologyChanged = true;
        }
        const tKey = `${parsedTile.z}/${parsedTile.x}/${parsedTile.y}`;
        let c = 0;
        for (const q of tp.quarters) if (q !== null) c += q.count;
        tileTotals.set(tKey, (tileTotals.get(tKey) ?? 0) + c);
      } else {
        // Non-tile prop batch: cache per-instance building-clearance suppression mask and recompute
        // ONLY when batch/footprints/buildings/mesh-radius versions change (0 per-frame allocation churn).
        const maskDirty =
          boundsDirty ||
          gpuBatch.suppressedMask === null ||
          gpuBatch.suppressedMask.length !== stored.instances.length ||
          gpuBatch.suppressedFootprintsKey !== footprintsKey ||
          gpuBatch.suppressedBuildingsKey !== globalBuildingsKey ||
          gpuBatch.suppressedLocalRadiusXZ !== asset.localRadiusXZ;
        if (maskDirty) {
          let mask = gpuBatch.suppressedMask;
          if (mask === null || mask.length !== stored.instances.length) {
            mask = new Uint8Array(stored.instances.length);
            gpuBatch.suppressedMask = mask;
          }
          let rejected = 0;
          for (let i = 0; i < stored.instances.length; i++) {
            const sup = this.isSuppressedByBuildingClearance(
              stored.assetId,
              asset.localRadiusXZ,
              stored.instances[i]!,
              false,
              modelFootprints,
            );
            mask[i] = sup ? 1 : 0;
            if (sup) rejected += 1;
          }
          gpuBatch.suppressedFootprintsKey = footprintsKey;
          gpuBatch.suppressedBuildingsKey = globalBuildingsKey;
          gpuBatch.suppressedLocalRadiusXZ = asset.localRadiusXZ;
          gpuBatch.rejectedByBuildingClearance = rejected;
        }
      }
    }

    // Prune stale per-tile camera uniform slots for unloaded tiles.
    for (const [camKey, camSlot] of this.tilePropCameras) {
      if (!activeCamKeys.has(camKey)) {
        camSlot.camWorldBuffer.destroy();
        camSlot.camNearBuffer.destroy();
        camSlot.camFarBuffer.destroy();
        this.tilePropCameras.delete(camKey);
      }
    }

    let totalDrawnProps = 0;
    let totalDrawnTris = 0;

    for (const [batchKey, stored] of desired) {
      const gpuBatch = this.instancedBatches.get(batchKey);
      if (gpuBatch === undefined) continue;
      const lod0Asset = this.resolveInstancedAssetForDetail(gpuBatch, 0);
      const lod1Asset = this.resolveInstancedAssetForDetail(gpuBatch, 1) ?? lod0Asset;
      const asset = gpuBatch.activeDetailLevel >= 1 ? (lod1Asset ?? lod0Asset) : (lod0Asset ?? lod1Asset);
      const shadowAsset = lod1Asset ?? lod0Asset;
      if (asset === undefined || stored.instances.length === 0) {
        gpuBatch.visibleCount = 0;
        gpuBatch.casterCount = 0;
        continue;
      }

      if (gpuBatch.tileProp !== null) {
        const tp = gpuBatch.tileProp;
        const rawShare = tilePropDensityShare(gpuBatch.bounds.maxDrawDistanceMeters, frame.planningZoom);
        const tKey = `${tp.tile.z}/${tp.tile.x}/${tp.tile.y}`;
        const tileTotal = tileTotals.get(tKey) ?? 0;
        const capScale = tileTotal > TILE_PROP_MAXIMUM_PER_TILE ? TILE_PROP_MAXIMUM_PER_TILE / tileTotal : 1;
        const effectiveShare = rawShare * capScale;

        let batchVisible = 0;
        let batchVisibleTris = 0;
        let batchNearCasters = 0;
        const castsNearShadow = hasShadows && !isLowGroundcoverAssetId(stored.assetId);
        if (effectiveShare > 0) {
          // Shared per-tile camera uniform: compute `pvTile`, `eyeLocal`, `lightPvTile`
          // AT MOST ONCE per active tile per frame (<= 4 tiles instead of 91 batches!).
          const camSlot = this.acquireTilePropCameraSlot(tp.camKey);
          if (camSlot.lastComputedFrame !== this.frameCounter) {
            const { x: ox, y: oy, unitsPerMeter: tileU } = geoToFlatWorld(
              tp.tileLng,
              tp.tileLat,
              flatRenderState.pan,
              flatRenderState.renderMapSize,
            );
            const originZ =
              frame.relief?.isActive === true && gpuBatch.bounds.hasRelativeToGround
                ? -frame.relief.datumMetres * frame.relief.strength * frame.relief.worldUnitsPerMetre
                : 0;
            const m = this.tileModelMatScratch;
            m.fill(0);
            m[0] = tileU;
            m[5] = tileU;
            m[10] = tileU;
            m[12] = ox;
            m[13] = oy;
            m[14] = originZ;
            m[15] = 1;
            const invU = tileU > 1e-12 ? 1 / tileU : 1;
            camSlot.eyeLocal[0] = (cameraEye[0] - ox) * invU;
            camSlot.eyeLocal[1] = (cameraEye[1] - oy) * invU;
            camSlot.eyeLocal[2] = (cameraEye[2] - originZ) * invU;
            camSlot.shadowOriginScale[0] = ox;
            camSlot.shadowOriginScale[1] = oy;
            camSlot.shadowOriginScale[2] = originZ;
            camSlot.shadowOriginScale[3] = tileU;
            mat4Multiply(camSlot.pvTile, this.gpuPvScratch, m);
            if (nearLightPv !== undefined) {
              mat4Multiply(camSlot.nearLightPvTile, nearLightPv, m);
              camSlot.hasNearLightPv = true;
            } else {
              camSlot.hasNearLightPv = false;
            }
            if (farLightPv !== undefined) {
              mat4Multiply(camSlot.farLightPvTile, farLightPv, m);
              camSlot.hasFarLightPv = true;
            } else {
              camSlot.hasFarLightPv = false;
            }
            camSlot.lastComputedFrame = this.frameCounter;
          }

          const reliefPadM = frame.relief?.isActive === true && gpuBatch.bounds.hasRelativeToGround ? 250 : 0;
          const eyeLocalX = camSlot.eyeLocal[0];
          const eyeLocalY = camSlot.eyeLocal[1];
          for (let q = 0; q < 4; q++) {
            const quarter = tp.quarters[q];
            if (quarter === null || quarter === undefined || quarter.count === 0) continue;
            const quarterDistM = tileAabbXyDistance(
              eyeLocalX,
              eyeLocalY,
              quarter.aabbMinX,
              quarter.aabbMinY,
              quarter.aabbMaxX,
              quarter.aabbMaxY,
            );
            if (quarterDistM > gpuBatch.bounds.maxDrawDistanceMeters) {
              continue;
            }
            const quarterCenterDistM = tileAabbCenterXyDistance(
              eyeLocalX,
              eyeLocalY,
              quarter.aabbMinX,
              quarter.aabbMinY,
              quarter.aabbMaxX,
              quarter.aabbMaxY,
            );
            const qDetail = tilePropQuarterDetailLevel(frame.planningZoom, quarterCenterDistM);
            const qAsset = qDetail >= 1 ? (lod1Asset ?? lod0Asset) : (lod0Asset ?? lod1Asset);
            if (qAsset === undefined) continue;
            const inView = isTileAabbVisibleInClip(
              camSlot.pvTile,
              quarter.aabbMinX,
              quarter.aabbMinY,
              quarter.aabbMinZ,
              quarter.aabbMaxX,
              quarter.aabbMaxY,
              quarter.aabbMaxZ,
              reliefPadM,
            );
            // Static tile props (<= 700 m) cast NEAR shadows only (never FarShadowCasters),
            // and low groundcover (grass/flower/bush) skips shadow-map rendering.
            const inNearShadow =
              castsNearShadow &&
              camSlot.hasNearLightPv &&
              isTileAabbVisibleInClip(
                camSlot.nearLightPvTile,
                quarter.aabbMinX,
                quarter.aabbMinY,
                quarter.aabbMinZ,
                quarter.aabbMaxX,
                quarter.aabbMaxY,
                quarter.aabbMaxZ,
                reliefPadM,
              );
            const drawn = tilePropQuarterDrawnCount(quarter.count, effectiveShare);
            if (inView && drawn > 0) {
              batchVisible += drawn;
              batchVisibleTris += Math.floor(qAsset.indexCount / 3) * drawn;
              this.pushSortedPropDraw(
                this.sortedPropWorldDraws,
                qAsset,
                camSlot.id,
                camSlot.camWorldGroup,
                quarter.group,
                drawn,
              );
            }
            if (inNearShadow && drawn > 0 && shadowAsset !== undefined) {
              batchNearCasters += drawn;
              this.activeHasShadowCasters = true;
              this.pushSortedPropDraw(
                this.sortedPropNearShadowDraws,
                shadowAsset,
                camSlot.id,
                camSlot.camNearGroup,
                quarter.group,
                drawn,
              );
            }
          }

          if (batchVisible > 0 && camSlot.lastWorldUploadedFrame !== this.frameCounter) {
            this.writeBuildingKitCamera(
              camSlot.camWorldBuffer,
              camSlot.pvTile,
              camSlot.eyeLocal,
              1.0,
              camSlot.hasNearLightPv ? camSlot.nearLightPvTile : undefined,
              camSlot.shadowOriginScale,
            );
            camSlot.lastWorldUploadedFrame = this.frameCounter;
          }
          if (batchNearCasters > 0 && camSlot.lastShadowUploadedFrame !== this.frameCounter) {
            if (camSlot.hasNearLightPv) {
              this.writeBuildingKitCamera(
                camSlot.camNearBuffer,
                camSlot.pvTile,
                camSlot.eyeLocal,
                1.0,
                camSlot.nearLightPvTile,
                camSlot.shadowOriginScale,
              );
            }
            camSlot.lastShadowUploadedFrame = this.frameCounter;
          }
        }

        if (gpuBatch.casterCount !== batchNearCasters) {
          batchTopologyChanged = true;
        }
        gpuBatch.visibleCount = batchVisible;
        gpuBatch.casterCount = batchNearCasters;
        totalDrawnProps += batchVisible;
        totalDrawnTris += batchVisibleTris;
        continue;
      }

      // 1. Zoom prefix-thinning by maxDrawDistanceMeters tier (priority-ordered blue-noise prefix slice).
      const share = propDensityShare(gpuBatch.bounds.maxDrawDistanceMeters, frame.planningZoom);
      const prefixCount = propThinnedCount(stored.instances.length, share);
      if (prefixCount === 0) {
        if (gpuBatch.casterCount !== 0) batchTopologyChanged = true;
        gpuBatch.visibleCount = 0;
        gpuBatch.casterCount = 0;
        continue;
      }

      // 2. Fast per-tile bounding-sphere distance + frustum early-out (skips distant/off-screen tiles in O(1)).
      if (Number.isFinite(gpuBatch.bounds.boundingRadiusMeters)) {
        const { x: cx, y: cy, unitsPerMeter: cu } = geoToFlatWorld(
          gpuBatch.bounds.centerLng,
          gpuBatch.bounds.centerLat,
          flatRenderState.pan,
          flatRenderState.renderMapSize,
        );
        const horizDistMeters = Math.hypot(cx - cameraEye[0], cy - cameraEye[1]) * camMetersPerUnit;
        if (horizDistMeters - gpuBatch.bounds.boundingRadiusMeters > gpuBatch.bounds.maxDrawDistanceMeters) {
          if (gpuBatch.casterCount !== 0) batchTopologyChanged = true;
          gpuBatch.visibleCount = 0;
          gpuBatch.casterCount = 0;
          continue;
        }
        let cz: number;
        if (gpuBatch.bounds.hasRelativeToGround && frame.relief?.isActive === true) {
          const groundM = sampleEndureGroundMetresAtGeo(
            gpuBatch.bounds.centerLng,
            gpuBatch.bounds.centerLat,
            frame.groundPlacements,
            frame.relief,
            frame.tileZoomLevel,
          );
          cz = (groundM !== undefined ? reliefLiftWorldZ(frame.relief, groundM) : 0) + gpuBatch.bounds.centerElevM * cu;
        } else {
          cz = this.reliefZFromMetres(frame, gpuBatch.bounds.centerElevM, cu);
        }
        const reliefPadM = frame.relief?.isActive === true && gpuBatch.bounds.hasRelativeToGround ? 250 : 0;
        const sphereRadiusWorld = (gpuBatch.bounds.boundingRadiusMeters + gpuBatch.bounds.halfElevSpanM + reliefPadM) * cu;
        const sphereCenter: Vec3 = [cx, cy, cz];
        const inViewFrustum = this.frustum.isSphereVisible(sphereCenter, sphereRadiusWorld);
        const inShadowFrustum = hasShadows && this.shadowFrustum.isSphereVisible(sphereCenter, sphereRadiusWorld);
        if (!inViewFrustum && !inShadowFrustum) {
          if (gpuBatch.casterCount !== 0) batchTopologyChanged = true;
          gpuBatch.visibleCount = 0;
          gpuBatch.casterCount = 0;
          continue;
        }
      }

      if (prefixCount * INSTANCE_FLOATS > this.instanceStaging.length) {
        this.instanceStaging = new Float32Array(nextPow2(prefixCount) * INSTANCE_FLOATS);
        this.casterStaging = new Float32Array(nextPow2(prefixCount) * INSTANCE_FLOATS);
      }

      let visibleCount = 0;
      let casterCount = 0;
      const suppressedMask = gpuBatch.suppressedMask;

      for (let i = 0; i < prefixCount; i++) {
        if (suppressedMask !== null && suppressedMask[i] === 1) continue;
        const inst = stored.instances[i]!;
        const { x, y, unitsPerMeter } = geoToFlatWorld(inst.lng, inst.lat, flatRenderState.pan, flatRenderState.renderMapSize);
        let z: number;
        if (inst.relativeToGround === true || inst.altitudeMeters === undefined) {
          const groundM = this.propGroundCache.sample(inst, inst.lng, inst.lat, frame.groundPlacements, frame.relief, frame.tileZoomLevel);
          const liftWorldZ =
            groundM !== undefined && frame.relief?.isActive === true
              ? reliefLiftWorldZ(frame.relief, inst.clampSeaLevel === true ? Math.max(0, groundM) : groundM)
              : 0;
          z = liftWorldZ + (inst.altitudeMeters ?? 0) * unitsPerMeter;
        } else {
          const altM = inst.clampSeaLevel === true ? Math.max(0, inst.altitudeMeters) : inst.altitudeMeters;
          z = this.reliefZFromMetres(frame, altM, unitsPerMeter);
        }

        const distWorld = Math.hypot(x - cameraEye[0], y - cameraEye[1], z - cameraEye[2]);
        const distMeters = distWorld * camMetersPerUnit;
        const maxDist = resolveInstanceMaxDistance(inst, asset.maxDrawDistanceMeters);
        if (distMeters > maxDist) continue;

        let maxScale = 1;
        if (typeof inst.scale === "number") maxScale = Math.abs(inst.scale);
        else if (inst.scale !== undefined) maxScale = Math.max(Math.abs(inst.scale[0]), Math.abs(inst.scale[1]), Math.abs(inst.scale[2]));
        const radiusMeters = inst.radiusMeters ?? asset.boundingRadiusMeters * maxScale;
        const radiusWorld = Math.max(0.25, radiusMeters) * unitsPerMeter;
        const center: Vec3 = [x, y, z + radiusWorld * 0.5];

        const inView = this.frustum.isSphereVisible(center, radiusWorld);
        const castsShadow = hasShadows && inst.castsShadow !== false && this.shadowFrustum.isSphereVisible(center, radiusWorld);
        if (!inView && !castsShadow) continue;

        if (inView) {
          const offset = visibleCount * INSTANCE_FLOATS;
          writeEndureInstanceRecord(this.instanceStaging, offset, x, y, z, unitsPerMeter, inst);
          this.visiblePickProps.push({
            batchKey,
            assetId: stored.assetId,
            instanceIndex: i,
            instance: inst,
            worldX: x,
            worldY: y,
            worldZ: z,
            unitsPerMeter,
            radiusWorld,
          });
          visibleCount += 1;
        }
        if (castsShadow) {
          const offset = casterCount * INSTANCE_FLOATS;
          writeEndureInstanceRecord(this.casterStaging, offset, x, y, z, unitsPerMeter, inst);
          casterCount += 1;
          if (inst.windEnabled && this.controller.environment.windSpeed > 0.1) {
            this.activeHasDynamicShadowCasters = true;
          }
        }
      }

      if (visibleCount > 0) {
        if (visibleCount > gpuBatch.capacity) {
          const nextCap = nextPow2(visibleCount);
          gpuBatch.buffer.destroy();
          gpuBatch.buffer = createInstanceStorage(this.device, `endure kit inst ${batchKey}`, nextCap);
          gpuBatch.capacity = nextCap;
          gpuBatch.group = this.makeKitInstanceGroup(gpuBatch.buffer);
          gpuBatch.gpuBytes = gpuBatch.buffer.size + gpuBatch.casterBuffer.size;
        }
        this.device.queue.writeBuffer(gpuBatch.buffer, 0, this.instanceStaging, 0, visibleCount * INSTANCE_FLOATS);
      }
      if (casterCount > 0) {
        if (casterCount > gpuBatch.casterCapacity) {
          const nextCap = nextPow2(casterCount);
          gpuBatch.casterBuffer.destroy();
          gpuBatch.casterBuffer = createInstanceStorage(this.device, `endure kit caster ${batchKey}`, nextCap);
          gpuBatch.casterCapacity = nextCap;
          gpuBatch.casterGroup = this.makeKitInstanceGroup(gpuBatch.casterBuffer);
          gpuBatch.gpuBytes = gpuBatch.buffer.size + gpuBatch.casterBuffer.size;
        }
        this.device.queue.writeBuffer(gpuBatch.casterBuffer, 0, this.casterStaging, 0, casterCount * INSTANCE_FLOATS);
        this.activeHasShadowCasters = true;
      }

      if (gpuBatch.casterCount !== casterCount) {
        batchTopologyChanged = true;
      }
      gpuBatch.visibleCount = visibleCount;
      gpuBatch.casterCount = casterCount;
      if (visibleCount > 0) {
        this.pushSortedPropDraw(this.sortedPropWorldDraws, asset, 0, this.kitWorldGroup, gpuBatch.group, visibleCount);
      }
      if (casterCount > 0 && shadowAsset !== undefined) {
        this.pushSortedPropDraw(this.sortedPropNearShadowDraws, shadowAsset, 0, this.kitNearShadowGroup, gpuBatch.casterGroup, casterCount);
        this.pushSortedPropDraw(this.sortedPropFarShadowDraws, shadowAsset, 0, this.kitFarShadowGroup, gpuBatch.casterGroup, casterCount);
      }
      totalDrawnProps += visibleCount;
      totalDrawnTris += Math.floor(asset.indexCount / 3) * visibleCount;
    }

    this.sortedPropWorldDraws.sort(compareSortedPropDraws);
    this.sortedPropNearShadowDraws.sort(compareSortedPropDraws);
    this.sortedPropFarShadowDraws.sort(compareSortedPropDraws);
    this.drawnInstancedPropCountLastFrame = totalDrawnProps;
    this.drawnInstancedTriangleCountLastFrame = totalDrawnTris;

    if (batchTopologyChanged) {
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
    }
  }

  private syncLightningBolts(frame: EndureWorldFrameInput, camRight: Vec3): void {
    const bolts = this.controller.weather.config.lightningBolts;
    if (bolts === undefined || bolts.length === 0) {
      this.clearLightningBuffer();
      return;
    }
    const { flatRenderState } = frame;
    const verts = buildLightningBoltVertices(bolts, camRight, (lng, lat, altM) => {
      const { x, y, unitsPerMeter } = geoToFlatWorld(lng, lat, flatRenderState.pan, flatRenderState.renderMapSize);
      const z = this.reliefZAt(frame, lng, lat) + altM * unitsPerMeter;
      return [x, y, z, unitsPerMeter];
    });
    if (verts.length === 0) {
      this.clearLightningBuffer();
      return;
    }
    this.clearLightningBuffer();
    this.lightningVertexBuffer = createDataBuffer(this.device, "endure lightning vb", verts, GPUBufferUsage.VERTEX);
    this.lightningVertexCount = verts.length / 4;
    this.lightningGpuBytes = this.lightningVertexBuffer.size;
  }

  private clearLightningBuffer(): void {
    this.lightningVertexBuffer?.destroy();
    this.lightningVertexBuffer = null;
    this.lightningVertexCount = 0;
    this.lightningGpuBytes = 0;
  }

  private syncDrapedRoutes(frame: EndureWorldFrameInput, camMetersPerUnit: number): void {
    const { routes, revision } = this.controller.drapedRoutes;
    if (routes.length === 0) {
      if (this.routeDraws.length > 0) this.clearRoutes();
      this.lastRoutesKey = "";
      return;
    }
    const { flatRenderState, relief } = frame;
    const key = `${revision}|${flatRenderState.pan[0].toFixed(9)}|${flatRenderState.pan[1].toFixed(9)}|${flatRenderState.renderMapSize.toFixed(6)}|${relief?.version ?? -1}`;
    const needsRebuild = key !== this.lastRoutesKey;
    if (needsRebuild) {
      this.clearRoutes();
      this.lastRoutesKey = key;
      for (const route of routes) {
        const mesh = buildDrapedRouteMesh(route, (lng, lat, altOffset) => {
          const { x, y, unitsPerMeter } = geoToFlatWorld(lng, lat, flatRenderState.pan, flatRenderState.renderMapSize);
          const z = this.reliefZAt(frame, lng, lat) + altOffset * unitsPerMeter;
          return [x, y, z, unitsPerMeter];
        });
        if (mesh.indices.length === 0) continue;
        const vertexBuffer = createDataBuffer(this.device, `endure route vb ${route.id}`, mesh.vertices, GPUBufferUsage.VERTEX);
        const indexBuffer = createDataBuffer(this.device, `endure route ib ${route.id}`, mesh.indices, GPUBufferUsage.INDEX);
        const overlayBuffer = createUniform(this.device, `endure route cam ${route.id}`, ENDURE_OVERLAY_CAMERA_BYTES);
        const overlayGroup = this.device.createBindGroup({
          label: `endure route frame ${route.id}`,
          layout: this.pipelines.overlayFrameLayout,
          entries: [
            { binding: 0, resource: { buffer: overlayBuffer } },
            { binding: 1, resource: { buffer: this.envUniformBuffer } },
          ],
        });
        this.routeDraws.push({
          vertexBuffer,
          indexBuffer,
          indexCount: mesh.indices.length,
          overlayBuffer,
          overlayGroup,
          gpuBytes: vertexBuffer.size + indexBuffer.size + overlayBuffer.size,
        });
      }
    }
    // Always update per-route camera & progress uniform
    let drawIdx = 0;
    for (const route of routes) {
      if (route.points.length < 2) continue;
      const draw = this.routeDraws[drawIdx++];
      if (draw === undefined) break;
      this.writeOverlayCamera(
        draw.overlayBuffer,
        this.gpuPvScratch,
        frame.cameraEye,
        camMetersPerUnit,
        route.activeProgress ?? 1,
        route.pulseSpeed ?? 1,
        route.glowIntensity ?? 1,
        route.opacity ?? 1,
      );
    }
  }

  private clearRoutes(): void {
    for (const draw of this.routeDraws) {
      draw.vertexBuffer.destroy();
      draw.indexBuffer.destroy();
      draw.overlayBuffer.destroy();
    }
    this.routeDraws = [];
  }

  private syncOverlayVolumes(frame: EndureWorldFrameInput, camMetersPerUnit: number): void {
    const { volumes, revision } = this.controller.overlayVolumes;
    if (volumes.length === 0) {
      if (this.volumeIndexCount > 0) this.clearVolumes();
      this.lastVolumesKey = "";
      return;
    }
    const { flatRenderState, relief } = frame;
    const key = `${revision}|${flatRenderState.pan[0].toFixed(9)}|${flatRenderState.pan[1].toFixed(9)}|${flatRenderState.renderMapSize.toFixed(6)}|${relief?.version ?? -1}`;
    if (key !== this.lastVolumesKey) {
      this.clearVolumes();
      this.lastVolumesKey = key;
      const mesh = buildOverlayVolumesMesh(volumes, (lng, lat, altOffset) => {
        const { x, y, unitsPerMeter } = geoToFlatWorld(lng, lat, flatRenderState.pan, flatRenderState.renderMapSize);
        const z = this.reliefZAt(frame, lng, lat) + altOffset * unitsPerMeter;
        return [x, y, z, unitsPerMeter];
      });
      if (mesh.indices.length > 0) {
        this.volumeVertexBuffer = createDataBuffer(this.device, "endure volumes vb", mesh.vertices, GPUBufferUsage.VERTEX);
        this.volumeIndexBuffer = createDataBuffer(this.device, "endure volumes ib", mesh.indices, GPUBufferUsage.INDEX);
        this.volumeIndexCount = mesh.indices.length;
        this.volumeGpuBytes = this.volumeVertexBuffer.size + this.volumeIndexBuffer.size;
      }
    }
    if (this.volumeIndexCount > 0) {
      this.writeOverlayCamera(this.volumeOverlayCameraBuffer, this.gpuPvScratch, frame.cameraEye, camMetersPerUnit, 1, 0, 1, 1);
    }
  }

  private clearVolumes(): void {
    this.volumeVertexBuffer?.destroy();
    this.volumeIndexBuffer?.destroy();
    this.volumeVertexBuffer = null;
    this.volumeIndexBuffer = null;
    this.volumeIndexCount = 0;
    this.volumeGpuBytes = 0;
  }

  // MARK: Encoding Passes

  private encodeProceduralBuildingsOpaque(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
    if (p === undefined || this.buildingTiles.size === 0) return;
    const env = this.controller.environment;
    const bldgPipe =
      (this.envStaging[23] ?? 0) < -1.5
        ? p.buildingOpaque
        : env.night <= 0.001
          ? p.buildingOpaqueDay
          : env.night >= 0.999
            ? p.buildingOpaqueNight
            : p.buildingOpaque;
    let bound = false;
    for (const tile of this.buildingTiles.values()) {
      if (tile.opaqueIndexBuffer === null || tile.opaqueIndexCount === 0) continue;
      if (!bound) {
        pass.setPipeline(bldgPipe);
        pass.setBindGroup(0, this.buildingWorldGroup);
        pass.setStencilReference(TileSourceStencilPriority.surfaceMaskBit);
        bound = true;
      }
      pass.setBindGroup(1, tile.uniformGroup);
      pass.setBindGroup(2, tile.activeReliefGroup);
      pass.setVertexBuffer(0, tile.vertexBuffer);
      pass.setIndexBuffer(tile.opaqueIndexBuffer, "uint32");
      pass.drawIndexed(tile.opaqueIndexCount);
    }
  }

  private encodeProceduralBuildingsContact(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
    if (p === undefined || this.buildingTiles.size === 0) return;
    let bound = false;
    for (const tile of this.buildingTiles.values()) {
      if (tile.contactIndexBuffer === null || tile.contactIndexCount === 0) continue;
      if (!bound) {
        pass.setPipeline(p.buildingContact);
        pass.setBindGroup(0, this.buildingWorldGroup);
        bound = true;
      }
      pass.setBindGroup(1, tile.uniformGroup);
      pass.setBindGroup(2, tile.activeReliefGroup);
      pass.setVertexBuffer(0, tile.vertexBuffer);
      pass.setIndexBuffer(tile.contactIndexBuffer, "uint32");
      pass.drawIndexed(tile.contactIndexCount);
    }
  }

  private encodeWater(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
    if (p === undefined || (this.waterTiles.size === 0 && this.dynamicWaterTiles.size === 0)) return;
    let bound = false;
    for (const map of [this.waterTiles, this.dynamicWaterTiles]) {
      for (const tile of map.values()) {
        if (tile.indexCount === 0) continue;
        if (!bound) {
          pass.setPipeline(p.water);
          pass.setBindGroup(0, this.waterReflectionActive && this.waterReflFrameGroup !== null ? this.waterReflFrameGroup : this.waterFrameGroup);
          bound = true;
        }
        pass.setBindGroup(1, tile.uniformGroup);
        pass.setBindGroup(2, tile.activeReliefGroup);
        pass.setVertexBuffer(0, tile.vertexBuffer);
        pass.setIndexBuffer(tile.indexBuffer, "uint32");
        pass.drawIndexed(tile.indexCount);
      }
    }
  }

  private encodeInstancedKits(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
    const draws = this.sortedPropWorldDraws;
    if (p === undefined || draws.length === 0) return;
    pass.setPipeline(p.kitOpaque);
    pass.setStencilReference(TileSourceStencilPriority.surfaceMaskBit);
    let lastTexId = -1;
    let lastMeshId = -1;
    let lastCamId = -1;
    for (let i = 0; i < draws.length; i++) {
      const d = draws[i]!;
      const asset = d.asset;
      if (asset === null || asset.indexCount === 0 || d.camGroup === null || d.instGroup === null) continue;
      if (d.texSortId !== lastTexId) {
        pass.setBindGroup(2, asset.textureGroup);
        lastTexId = d.texSortId;
      }
      if (d.meshId !== lastMeshId) {
        pass.setVertexBuffer(0, asset.vertexBuffer);
        pass.setIndexBuffer(asset.indexBuffer, "uint32");
        lastMeshId = d.meshId;
      }
      if (d.camId !== lastCamId) {
        pass.setBindGroup(0, d.camGroup);
        lastCamId = d.camId;
      }
      pass.setBindGroup(1, d.instGroup);
      pass.drawIndexed(asset.indexCount, d.instanceCount);
    }
  }

  private encodeShadowCasters(pass: GPURenderPassEncoder, slot: ShadowCascadeSlot): void {
    const p = this.pipelines.pipelines;
    const shadows = this.lastInput?.shadowFrameState;
    if (p === undefined || shadows === undefined || ShadowFrameState.lightProjectionView(shadows, slot) === undefined) return;
    const isNear = slot === "near";

    // Procedural building casters
    if (this.buildingTiles.size > 0) {
      let bound = false;
      for (const tile of this.buildingTiles.values()) {
        if (tile.opaqueIndexBuffer === null || tile.opaqueIndexCount === 0) continue;
        if (!bound) {
          pass.setPipeline(p.buildingShadow);
          pass.setBindGroup(0, isNear ? this.buildingNearShadowGroup : this.buildingFarShadowGroup);
          bound = true;
        }
        pass.setBindGroup(1, tile.uniformGroup);
        pass.setBindGroup(2, tile.activeReliefGroup);
        pass.setVertexBuffer(0, tile.vertexBuffer);
        pass.setIndexBuffer(tile.opaqueIndexBuffer, "uint32");
        pass.drawIndexed(tile.opaqueIndexCount);
      }
    }

    // Tree-pattern pack-building kit tile casters
    this.kitTilesRenderer.encodeShadow(pass, isNear ? this.kitNearShadowGroup : this.kitFarShadowGroup);

    // Instanced kit/prop casters
    const shadowDraws = isNear ? this.sortedPropNearShadowDraws : this.sortedPropFarShadowDraws;
    if (shadowDraws.length > 0) {
      pass.setPipeline(p.kitShadow);
      let lastMeshId = -1;
      let lastCamId = -1;
      for (let i = 0; i < shadowDraws.length; i++) {
        const d = shadowDraws[i]!;
        const asset = d.asset;
        if (asset === null || asset.indexCount === 0 || d.camGroup === null || d.instGroup === null) continue;
        if (d.meshId !== lastMeshId) {
          pass.setVertexBuffer(0, asset.vertexBuffer);
          pass.setIndexBuffer(asset.indexBuffer, "uint32");
          lastMeshId = d.meshId;
        }
        if (d.camId !== lastCamId) {
          pass.setBindGroup(0, d.camGroup);
          lastCamId = d.camId;
        }
        pass.setBindGroup(1, d.instGroup);
        pass.drawIndexed(asset.indexCount, d.instanceCount);
      }
    }
  }

  private encodeOverlays(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
    if (p === undefined) return;
    if (this.routeDraws.length > 0) {
      pass.setPipeline(p.overlayRoute);
      for (const draw of this.routeDraws) {
        pass.setBindGroup(0, draw.overlayGroup);
        pass.setVertexBuffer(0, draw.vertexBuffer);
        pass.setIndexBuffer(draw.indexBuffer, "uint32");
        pass.drawIndexed(draw.indexCount);
      }
    }
    if (this.volumeVertexBuffer !== null && this.volumeIndexBuffer !== null && this.volumeIndexCount > 0) {
      pass.setPipeline(p.overlayVolume);
      pass.setBindGroup(0, this.volumeOverlayGroup);
      pass.setVertexBuffer(0, this.volumeVertexBuffer);
      pass.setIndexBuffer(this.volumeIndexBuffer, "uint32");
      pass.drawIndexed(this.volumeIndexCount);
    }
  }

  private encodeWeather(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
    if (p === undefined) return;
    // 1. Cloud strata dome
    if (this.activeCloudCover > 0.01) {
      pass.setPipeline(p.weatherClouds);
      pass.setBindGroup(0, this.weatherFrameGroup);
      pass.setVertexBuffer(0, this.cloudVertexBuffer);
      pass.setIndexBuffer(this.cloudIndexBuffer, "uint32");
      pass.drawIndexed(this.cloudIndexCount);
    }
    // 2. Additive branching lightning bolts
    if (this.lightningVertexBuffer !== null && this.lightningVertexCount > 0 && this.activeLightningFlash > 0.005) {
      pass.setPipeline(p.weatherLightning);
      pass.setBindGroup(0, this.weatherFrameGroup);
      pass.setVertexBuffer(0, this.lightningVertexBuffer);
      pass.draw(this.lightningVertexCount);
    }
    // 3. Instanced precipitation particles (3600 quads)
    if (this.activeWeatherSpecies >= 0 && this.activeWeatherIntensity > 0.001 && this.activeParticleCount > 0) {
      pass.setPipeline(p.weatherPrecip);
      pass.setBindGroup(0, this.weatherFrameGroup);
      pass.draw(6, this.activeParticleCount);
    }
  }

  private encodePostProcessing(
    encoder: GPUCommandEncoder,
    sceneColor: GPUTexture,
    sceneDepth: GPUTextureView | undefined,
    target: GPUTextureView,
  ): void {
    const env = this.controller.environment;
    const p = this.pipelines.pipelines;
    if (p === undefined) return;
    const w = sceneColor.width;
    const h = sceneColor.height;
    const hasLights = env.night > 0.02 && this.lightInstanceCount > 0 && sceneDepth !== undefined && this.lightInstanceBuffer !== null;
    const hasSsao = env.ssaoStrength > 0.001 && sceneDepth !== undefined;
    const hasBloom = env.bloomStrength > 0.001;

    // 0. Night streetlamp & stadium-lamp additive light pools reading scene depth (before bloom)
    if (hasLights) {
      const lightGroup = this.device.createBindGroup({
        label: "endure lights depth",
        layout: this.pipelines.lightLayout,
        entries: [
          { binding: 0, resource: { buffer: this.lightCameraBuffer } },
          { binding: 1, resource: sceneDepth },
        ],
      });
      const lightPass = encoder.beginRenderPass({
        label: "endure night lamp lights",
        colorAttachments: [{ view: sceneColor.createView(), loadOp: "load", storeOp: "store" }],
      });
      lightPass.setPipeline(p.lights);
      lightPass.setBindGroup(0, lightGroup);
      lightPass.setVertexBuffer(0, this.lightInstanceBuffer!);
      lightPass.draw(4, this.lightInstanceCount);
      lightPass.end();
    }

    // 1. Optional depth-based 12-tap Vogel-disk SSAO multiplied directly onto sceneColor
    if (hasSsao) {
      this.postStaging[0] = 1 / w;
      this.postStaging[1] = 1 / h;
      this.postStaging[2] = 0;
      this.postStaging[3] = 0;
      this.postStaging[4] = env.ssaoRadiusPx;
      this.postStaging[5] = env.ssaoStrength;
      this.postStaging[6] = 0;
      this.postStaging[7] = 0;
      this.postStaging[8] = RenderCamera.nearPlane;
      this.postStaging[9] = RenderCamera.gpuFarPlane;
      this.postStaging[10] = 0.03;
      this.postStaging[11] = 1.0;
      this.device.queue.writeBuffer(this.ssaoUniformBuffer, 0, this.postStaging);

      const ssaoGroup = this.device.createBindGroup({
        label: "endure post ssao",
        layout: this.pipelines.postSsaoLayout,
        entries: [
          { binding: 0, resource: { buffer: this.ssaoUniformBuffer } },
          { binding: 1, resource: { buffer: this.envUniformBuffer } },
          { binding: 2, resource: this.defaultWhiteTex.createView() },
          { binding: 3, resource: sceneDepth },
          { binding: 4, resource: this.pipelines.linearSampler },
        ],
      });
      const ssaoPass = encoder.beginRenderPass({
        label: "endure ssao",
        colorAttachments: [{ view: sceneColor.createView(), loadOp: "load", storeOp: "store" }],
      });
      ssaoPass.setPipeline(p.postSsao);
      ssaoPass.setBindGroup(0, ssaoGroup);
      ssaoPass.draw(3);
      ssaoPass.end();
    }

    // 2. Separable half-res Gaussian bloom extract & blur
    let bloomAuxView = this.defaultBlackTex.createView();
    if (hasBloom) {
      this.ensureBloomTextures(w, h);
      const bw = this.bloomWidth;
      const bh = this.bloomHeight;

      // Horizontal bright-pass extract + blur
      this.postStaging.set([1 / bw, 1 / bh, 1, 0, 0, 0, env.bloomThreshold, env.bloomStrength, 0, 0, 0, 0]);
      this.device.queue.writeBuffer(this.bloomHUniformBuffer, 0, this.postStaging);
      const hGroup = this.device.createBindGroup({
        label: "endure bloom H",
        layout: this.pipelines.postBloomLayout,
        entries: [
          { binding: 0, resource: { buffer: this.bloomHUniformBuffer } },
          { binding: 1, resource: { buffer: this.envUniformBuffer } },
          { binding: 2, resource: sceneColor.createView() },
          { binding: 3, resource: this.defaultBlackTex.createView() },
          { binding: 4, resource: this.pipelines.linearSampler },
        ],
      });
      const hPass = encoder.beginRenderPass({
        label: "endure bloom H",
        colorAttachments: [{ view: this.bloomTexA!.createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }],
      });
      hPass.setPipeline(p.postBloomBlur);
      hPass.setBindGroup(0, hGroup);
      hPass.draw(3);
      hPass.end();

      // Vertical blur (threshold = 0)
      this.postStaging.set([1 / bw, 1 / bh, 0, 1, 0, 0, 0, env.bloomStrength, 0, 0, 0, 0]);
      this.device.queue.writeBuffer(this.bloomVUniformBuffer, 0, this.postStaging);
      const vGroup = this.device.createBindGroup({
        label: "endure bloom V",
        layout: this.pipelines.postBloomLayout,
        entries: [
          { binding: 0, resource: { buffer: this.bloomVUniformBuffer } },
          { binding: 1, resource: { buffer: this.envUniformBuffer } },
          { binding: 2, resource: this.bloomTexA!.createView() },
          { binding: 3, resource: this.defaultBlackTex.createView() },
          { binding: 4, resource: this.pipelines.linearSampler },
        ],
      });
      const vPass = encoder.beginRenderPass({
        label: "endure bloom V",
        colorAttachments: [{ view: this.bloomTexB!.createView(), clearValue: { r: 0, g: 0, b: 0, a: 1 }, loadOp: "clear", storeOp: "store" }],
      });
      vPass.setPipeline(p.postBloomBlur);
      vPass.setBindGroup(0, vGroup);
      vPass.draw(3);
      vPass.end();

      bloomAuxView = this.bloomTexB!.createView();
    } else {
      this.releaseBloomTextures();
    }

    // 3. Final composite into target (drawable or FXAA input)
    this.postStaging.set([1 / w, 1 / h, 0, 0, 0, 0, 0, hasBloom ? env.bloomStrength : 0, 0, 0, 0, 0]);
    this.device.queue.writeBuffer(this.bloomCompUniformBuffer, 0, this.postStaging);
    const compGroup = this.device.createBindGroup({
      label: "endure bloom composite",
      layout: this.pipelines.postBloomLayout,
      entries: [
        { binding: 0, resource: { buffer: this.bloomCompUniformBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
        { binding: 2, resource: sceneColor.createView() },
        { binding: 3, resource: bloomAuxView },
        { binding: 4, resource: this.pipelines.linearSampler },
      ],
    });
    const compPass = encoder.beginRenderPass({
      label: "endure post composite",
      colorAttachments: [{ view: target, clearValue: { r: 0, g: 0, b: 0, a: 0 }, loadOp: "clear", storeOp: "store" }],
    });
    compPass.setPipeline(p.postBloomComposite);
    compPass.setBindGroup(0, compGroup);
    compPass.draw(3);
    compPass.end();
  }

  private releaseBloomTextures(): void {
    if (this.bloomTexA === null && this.bloomTexB === null && this.postGpuBytes === 0) return;
    this.bloomTexA?.destroy();
    this.bloomTexB?.destroy();
    this.bloomTexA = null;
    this.bloomTexB = null;
    this.bloomWidth = 0;
    this.bloomHeight = 0;
    this.postGpuBytes = 0;
  }

  private ensureBloomTextures(width: number, height: number): void {
    const bw = Math.max(1, Math.floor(width / 2));
    const bh = Math.max(1, Math.floor(height / 2));
    if (this.bloomTexA !== null && this.bloomWidth === bw && this.bloomHeight === bh) return;
    this.bloomTexA?.destroy();
    this.bloomTexB?.destroy();
    const desc: GPUTextureDescriptor = {
      label: "endure bloom half",
      size: [bw, bh],
      format: "rgba8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    };
    this.bloomTexA = this.device.createTexture(desc);
    this.bloomTexB = this.device.createTexture(desc);
    this.bloomWidth = bw;
    this.bloomHeight = bh;
    this.postGpuBytes = bw * bh * 4 * 2;
  }

  // MARK: Helpers

  private reliefZFromMetres(frame: EndureWorldFrameInput, metres: number, unitsPerMeter: number): number {
    return reliefZFromMetres(frame.relief, metres, unitsPerMeter);
  }

  private reliefZAt(frame: EndureWorldFrameInput, lngDeg: number, latDeg: number): number {
    const relief = frame.relief;
    if (relief === undefined || !relief.isActive) return 0;
    const metres = sampleEndureGroundMetresAtGeo(lngDeg, latDeg, frame.groundPlacements, relief, frame.tileZoomLevel);
    if (metres === undefined) return 0;
    return (metres - relief.datumMetres) * relief.strength * relief.worldUnitsPerMetre;
  }

  private releaseWaterReflectionTargets(): void {
    this.waterReflColorTex?.destroy();
    this.waterReflDepthTex?.destroy();
    this.buildingReflCameraBuffer?.destroy();
    this.kitReflCameraBuffer?.destroy();
    this.waterReflColorTex = null;
    this.waterReflDepthTex = null;
    this.waterReflFrameGroup = null;
    this.buildingReflCameraBuffer = null;
    this.buildingReflGroup = null;
    this.kitReflCameraBuffer = null;
    this.kitReflGroup = null;
    this.waterReflWidth = 0;
    this.waterReflHeight = 0;
  }

  private ensureWaterReflectionTargets(width: number, height: number): void {
    const rw = Math.max(1, Math.floor(width / 2));
    const rh = Math.max(1, Math.floor(height / 2));
    if (this.waterReflColorTex !== null && this.waterReflWidth === rw && this.waterReflHeight === rh) return;
    this.waterReflColorTex?.destroy();
    this.waterReflDepthTex?.destroy();
    this.waterReflColorTex = this.device.createTexture({
      label: "endure water refl color",
      size: [rw, rh],
      format: this.colorFormat,
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    this.waterReflDepthTex = this.device.createTexture({
      label: "endure water refl depth",
      size: [rw, rh],
      format: "depth32float",
      usage: GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.waterReflWidth = rw;
    this.waterReflHeight = rh;
    this.waterReflFrameGroup = this.device.createBindGroup({
      label: "endure water frame reflection",
      layout: this.pipelines.waterFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.waterCameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
        { binding: 2, resource: this.waterReflColorTex.createView() },
        { binding: 3, resource: this.pipelines.linearSampler },
      ],
    });
    if (this.buildingReflCameraBuffer === null) {
      this.buildingReflCameraBuffer = createUniform(this.device, "endure building refl cam", ENDURE_BUILDING_CAMERA_BYTES);
      this.buildingReflGroup = this.makeBuildingFrameGroup(this.buildingReflCameraBuffer, false);
    }
    if (this.kitReflCameraBuffer === null) {
      this.kitReflCameraBuffer = createUniform(this.device, "endure kit refl cam", ENDURE_KIT_CAMERA_BYTES);
      this.kitReflGroup = this.makeKitFrameGroup(this.kitReflCameraBuffer, false);
    }
  }

  private updateLampLights(frame: EndureWorldFrameInput, metersPerUnit: number): void {
    this.lightInstanceCount = 0;
    const night = Math.max(0, Math.min(1, this.controller.environment.night));
    if (night <= 0.02 || !mat4Invert(this.invPvScratch, frame.projectionView)) return;

    const { flatRenderState, cameraEye } = frame;
    const neededFloats: number[] = [];
    for (const stored of this.controller.instancedBatches.values()) {
      const kind = classifyLampAssetId(stored.assetId);
      if (kind === undefined) continue;
      const isStadium = kind === "stadium";
      const maxDistM = isStadium ? 900 : 420;
      for (let i = 0; i < stored.instances.length; i++) {
        if (neededFloats.length / 8 >= MAX_LAMP_LIGHTS) break;
        const inst = stored.instances[i]!;
        const { x: wx, y: wy, unitsPerMeter } = geoToFlatWorld(inst.lng, inst.lat, flatRenderState.pan, flatRenderState.renderMapSize);
        if (Math.hypot(wx - cameraEye[0], wy - cameraEye[1]) * metersPerUnit > maxDistM) continue;
        const groundZ = inst.relativeToGround ? this.reliefZAt(frame, inst.lng, inst.lat) : 0;
        const baseZ = groundZ + (inst.altitudeMeters ?? 0) * unitsPerMeter;
        const scaleY = Array.isArray(inst.scale) ? inst.scale[2]! : typeof inst.scale === "number" ? inst.scale : 1;
        const bulbHeightM = isStadium ? Math.max(12, 18 * scaleY) : Math.max(3.8, 6.2 * scaleY);
        const wz = baseZ + bulbHeightM * unitsPerMeter;
        const distM = Math.hypot(wx - cameraEye[0], wy - cameraEye[1], wz - cameraEye[2]) * metersPerUnit;
        if (distM > maxDistM) continue;
        const distFade = 1 - Math.max(0, Math.min(1, (distM - maxDistM * 0.65) / (maxDistM * 0.35)));
        const radiusM = isStadium ? 32 : 12.5;
        const radiusW = radiusM * unitsPerMeter;
        const brightness = (isStadium ? 1.55 : 1.05) * night * distFade;
        if (brightness <= 0.01) continue;
        const cr = isStadium ? 0.94 : 1.0;
        const cg = isStadium ? 0.96 : 0.78;
        const cb = isStadium ? 1.0 : 0.46;
        neededFloats.push(wx, wy, wz, radiusW, cr * brightness, cg * brightness, cb * brightness, isStadium ? 1.0 : 0.65);
      }
      if (neededFloats.length / 8 >= MAX_LAMP_LIGHTS) break;
    }

    const count = neededFloats.length / 8;
    if (count === 0) return;

    const nearC = unprojectNdc(this.invPvScratch, 0, 0, 0);
    const farC = unprojectNdc(this.invPvScratch, 0, 0, 1);
    const fdx = farC[0] - nearC[0];
    const fdy = farC[1] - nearC[1];
    const fdz = farC[2] - nearC[2];
    const flen = Math.hypot(fdx, fdy, fdz) || 1;
    const camFwd: [number, number, number] = [fdx / flen, fdy / flen, fdz / flen];
    const midC = unprojectNdc(this.invPvScratch, 0, 0, 0.5);
    const midR = unprojectNdc(this.invPvScratch, 1, 0, 0.5);
    const midT = unprojectNdc(this.invPvScratch, 0, 1, 0.5);
    const midD = Math.max(1e-9, Math.hypot(midC[0] - cameraEye[0], midC[1] - cameraEye[1], midC[2] - cameraEye[2]));
    const rdx = midR[0] - midC[0];
    const rdy = midR[1] - midC[1];
    const rdz = midR[2] - midC[2];
    const rlen = Math.hypot(rdx, rdy, rdz) || 1;
    const udx = midT[0] - midC[0];
    const udy = midT[1] - midC[1];
    const udz = midT[2] - midC[2];
    const ulen = Math.hypot(udx, udy, udz) || 1;
    const tanFovX = Math.max(0.05, Math.min(4.0, rlen / midD));
    const tanFovY = Math.max(0.05, Math.min(4.0, ulen / midD));

    const lc = this.lightCameraStaging;
    for (let i = 0; i < 16; i++) lc[i] = this.gpuPvScratch[i]!;
    lc[16] = cameraEye[0];
    lc[17] = cameraEye[1];
    lc[18] = cameraEye[2];
    lc[19] = metersPerUnit;
    lc[20] = rdx / rlen;
    lc[21] = rdy / rlen;
    lc[22] = rdz / rlen;
    lc[23] = tanFovX;
    lc[24] = udx / ulen;
    lc[25] = udy / ulen;
    lc[26] = udz / ulen;
    lc[27] = tanFovY;
    lc[28] = camFwd[0];
    lc[29] = camFwd[1];
    lc[30] = camFwd[2];
    lc[31] = RenderCamera.nearPlane;
    lc[32] = RenderCamera.gpuFarPlane;
    lc[33] = Math.max(1, frame.drawWidth);
    lc[34] = Math.max(1, frame.drawHeight);
    lc[35] = night;
    this.device.queue.writeBuffer(this.lightCameraBuffer, 0, lc);

    if (count > this.lightInstanceCapacity) {
      this.lightInstanceBuffer?.destroy();
      const cap = nextPow2(Math.max(32, count));
      this.lightInstanceBuffer = this.device.createBuffer({
        label: "endure lamp light instances",
        size: cap * ENDURE_LIGHT_INSTANCE_STRIDE,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.lightInstanceCapacity = cap;
      this.lightScratch = new Float32Array(cap * 8);
    }
    this.lightScratch.set(neededFloats, 0);
    this.device.queue.writeBuffer(this.lightInstanceBuffer!, 0, this.lightScratch.subarray(0, neededFloats.length));
    this.lightInstanceCount = count;
  }

  private writeBuildingKitCamera(
    buffer: GPUBuffer,
    pv: ArrayLike<number>,
    eye: Vec3,
    metersPerUnit: number,
    lightPv: Mat4 | undefined,
    tail4: readonly [number, number, number, number] = [0, 0, 0, 1],
  ): void {
    const s = this.buildingCameraStaging;
    for (let i = 0; i < 16; i++) s[i] = pv[i]!;
    s[16] = eye[0];
    s[17] = eye[1];
    s[18] = eye[2];
    s[19] = metersPerUnit;
    if (lightPv !== undefined) {
      for (let i = 0; i < 16; i++) s[20 + i] = lightPv[i]!;
    } else {
      for (let i = 0; i < 16; i++) s[20 + i] = pv[i]!;
    }
    s[36] = tail4[0];
    s[37] = tail4[1];
    s[38] = tail4[2];
    s[39] = tail4[3];
    this.device.queue.writeBuffer(buffer, 0, s);
  }

  private writeOverlayCamera(
    buffer: GPUBuffer,
    pv: Mat4,
    eye: Vec3,
    metersPerUnit: number,
    activeProgress: number,
    pulseSpeed: number,
    glowIntensity: number,
    globalOpacity: number,
  ): void {
    const s = this.overlayCameraStaging;
    for (let i = 0; i < 16; i++) s[i] = pv[i]!;
    s[16] = eye[0];
    s[17] = eye[1];
    s[18] = eye[2];
    s[19] = metersPerUnit;
    s[20] = activeProgress;
    s[21] = pulseSpeed;
    s[22] = glowIntensity;
    s[23] = globalOpacity;
    this.device.queue.writeBuffer(buffer, 0, s);
  }

  private makeBuildingFrameGroup(cameraBuffer: GPUBuffer, samplesShadowMap: boolean): GPUBindGroup {
    return this.device.createBindGroup({
      label: "endure building frame",
      layout: this.pipelines.buildingFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: cameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
        { binding: 2, resource: (this.paletteTex ?? this.defaultWhiteTex).createView() },
        { binding: 3, resource: (this.facadeAtlasTex ?? this.defaultWhiteTex).createView() },
        { binding: 4, resource: this.pipelines.nearestSampler },
        { binding: 5, resource: this.pipelines.linearSampler },
        { binding: 6, resource: { buffer: this.shadowUniformBuffer } },
        { binding: 7, resource: samplesShadowMap ? this.shadowMapWorldView : this.shadowMapFallbackView },
        { binding: 8, resource: this.shadowComparisonSampler },
      ],
    });
  }

  /**
   * Evicts oldest off-screen procedural building tiles when resident GPU bytes
   * exceed `proceduralBuildingBudgetBytes` (nearest pattern: `ModelTileStore.evict`).
   */
  private evictProceduralBuildingTilesOverBudget(): void {
    const budget = this.controller.proceduralBuildingBudgetBytes;
    if (budget === null) return;
    let totalBytes = 0;
    for (const tile of this.buildingTiles.values()) totalBytes += tile.gpuBytes;
    if (totalBytes <= budget) return;
    const candidates: GpuBuildingTile[] = [];
    for (const tile of this.buildingTiles.values()) {
      if (tile.lastUsedFrame < this.frameCounter) candidates.push(tile);
    }
    candidates.sort((a, b) => a.lastUsedFrame - b.lastUsedFrame);
    let evicted = false;
    for (const tile of candidates) {
      if (totalBytes <= budget) break;
      totalBytes -= tile.gpuBytes;
      this.buildingReliefLifts.delete(tile);
      destroyBuildingTile(tile);
      this.buildingTiles.delete(tile.key);
      this.controller.evictProceduralBuildingTile(tile.key);
      evicted = true;
    }
    if (evicted) {
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
    }
  }

  /**
   * Uploads a texture as `rgba8unorm-srgb` with a full GPU mip chain using
   * `scene-model-mip.wgsl` (nearest pattern: `SceneModelGpuMeshFactory.texture`).
   * PNG inputs are decoded byte-exact via `model_wasm` so alpha masks stay
   * completely unpremultiplied.
   */
  private uploadSrgbMipmappedTexture(label: string, source: EndureTextureSource): { readonly texture: GPUTexture; readonly bytes: number } {
    const { device } = this;
    let width: number;
    let height: number;
    let rgba: Uint8Array | null = null;
    if ("png" in source) {
      const decoded = decodePngRgba(source.png);
      width = Math.max(1, decoded.width);
      height = Math.max(1, decoded.height);
      rgba = decoded.rgba;
    } else if ("rgba" in source) {
      width = Math.max(1, source.width);
      height = Math.max(1, source.height);
      rgba = source.rgba;
    } else {
      width = Math.max(1, source.width);
      height = Math.max(1, source.height);
    }
    const levels = Math.floor(Math.log2(Math.max(1, width, height))) + 1;
    const texture = device.createTexture({
      label,
      size: [width, height],
      format: "rgba8unorm-srgb",
      mipLevelCount: levels,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    if (rgba !== null) {
      device.queue.writeTexture(
        { texture },
        rgba.buffer as ArrayBuffer,
        { offset: rgba.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
        [width, height],
      );
    } else {
      device.queue.copyExternalImageToTexture({ source: source as ImageBitmap | HTMLCanvasElement }, { texture, premultipliedAlpha: false }, [width, height]);
    }
    let bytes = 0;
    for (let level = 0; level < levels; level++) {
      bytes += Math.max(1, width >> level) * Math.max(1, height >> level) * 4;
    }
    if (levels > 1) {
      if (this.srgbMipPipelineState !== undefined) {
        this.encodeSrgbMips(label, texture, levels, this.srgbMipPipelineState);
      } else {
        this.pendingSrgbMips.set(texture, { label, levels });
      }
    }
    return { texture, bytes };
  }

  private encodeSrgbMips(label: string, texture: GPUTexture, levels: number, pipeline: GPURenderPipeline): void {
    const { device } = this;
    const encoder = device.createCommandEncoder({ label: `${label} mips` });
    for (let level = 1; level < levels; level++) {
      const group = device.createBindGroup({
        label: `${label} mip ${level}`,
        layout: this.srgbMipLayout,
        entries: [
          { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
          { binding: 1, resource: this.srgbMipSampler },
        ],
      });
      const pass = encoder.beginRenderPass({
        label: `${label} mip ${level}`,
        colorAttachments: [{ view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }), loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: "store" }],
      });
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.draw(3);
      pass.end();
    }
    device.queue.submit([encoder.finish()]);
  }

  private prewarmSrgbMip(): Promise<void> {
    const { device } = this;
    const module = device.createShaderModule({ label: "endure srgb mip", code: mipSource });
    return device
      .createRenderPipelineAsync({
        label: "endure srgb mip",
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.srgbMipLayout] }),
        vertex: { module, entryPoint: "sceneModelMipVertex" },
        fragment: { module, entryPoint: "sceneModelMipFragment", targets: [{ format: "rgba8unorm-srgb" }] },
        primitive: { topology: "triangle-list" },
      })
      .then((pipeline) => {
        if (this.destroyed) return;
        this.srgbMipPipelineState = pipeline;
        if (this.pendingSrgbMips.size > 0) {
          for (const [texture, info] of this.pendingSrgbMips) {
            this.encodeSrgbMips(info.label, texture, info.levels, pipeline);
          }
          this.pendingSrgbMips.clear();
          this.requestFrameCallback();
        }
      })
      .catch((error: unknown) => {
        if (!this.destroyed) {
          console.error(`ImmersiveMap Endure sRGB mip pipeline could not compile: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
  }

  private refreshShadowBindGroups(): void {
    if (this.shadowResources === undefined) return;
    const gen = this.shadowResources.generation;
    if (gen === this.shadowMapGeneration) return;
    this.shadowMapGeneration = gen;
    this.shadowMapWorldView = this.shadowResources.shadowMapView;
    this.buildingWorldGroup = this.makeBuildingFrameGroup(this.buildingWorldCameraBuffer, true);
    this.kitWorldGroup = this.makeKitFrameGroup(this.kitWorldCameraBuffer, true);
    for (const slot of this.tilePropCameras.values()) {
      slot.camWorldGroup = this.makeKitFrameGroup(slot.camWorldBuffer, true);
    }
  }

  private makeKitFrameGroup(cameraBuffer: GPUBuffer, samplesShadowMap: boolean): GPUBindGroup {
    return this.device.createBindGroup({
      label: "endure kit frame",
      layout: this.pipelines.kitFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: cameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
        { binding: 2, resource: { buffer: this.shadowUniformBuffer } },
        { binding: 3, resource: samplesShadowMap ? this.shadowMapWorldView : this.shadowMapFallbackView },
        { binding: 4, resource: this.shadowComparisonSampler },
      ],
    });
  }

  private makeKitInstanceGroup(buffer: GPUBuffer): GPUBindGroup {
    return this.device.createBindGroup({
      label: "endure kit instances",
      layout: this.pipelines.kitInstanceLayout,
      entries: [{ binding: 0, resource: { buffer } }],
    });
  }

  private createInstancedBatch(batchKey: string, assetId: string, initialCapacity: number): GpuInstancedBatch {
    const cap = nextPow2(Math.max(16, initialCapacity));
    const buffer = createInstanceStorage(this.device, `endure kit inst ${batchKey}`, cap);
    const casterBuffer = createInstanceStorage(this.device, `endure kit caster ${batchKey}`, cap);
    return {
      batchKey,
      assetId,
      lod1AssetId: `${assetId}_lod1`,
      activeDetailLevel: 0,
      revision: -1,
      boundsAssetRevision: -1,
      bounds: {
        centerLng: 0,
        centerLat: 0,
        centerElevM: 0,
        boundingRadiusMeters: 0,
        halfElevSpanM: 0,
        maxDrawDistanceMeters: 0,
        hasRelativeToGround: false,
      },
      buffer,
      capacity: cap,
      group: this.makeKitInstanceGroup(buffer),
      visibleCount: 0,
      casterBuffer,
      casterCapacity: cap,
      casterGroup: this.makeKitInstanceGroup(casterBuffer),
      casterCount: 0,
      tileProp: null,
      suppressedMask: null,
      suppressedFootprintsKey: "\u0000",
      suppressedBuildingsKey: "\u0000",
      suppressedLocalRadiusXZ: -1,
      rejectedByBuildingClearance: 0,
      gpuBytes: buffer.size + casterBuffer.size,
    };
  }

  private hasAnyContactShadows(): boolean {
    for (const tile of this.buildingTiles.values()) {
      if (tile.contactIndexCount > 0) return true;
    }
    return false;
  }

  private resolveBuildingSpanOsmId(tileKey: string, span: EndureBuildingPickSpan): number | undefined {
    if (typeof span.osmId === "number" && Number.isFinite(span.osmId) && span.osmId > 0) {
      return span.osmId;
    }
    const cx = (span.minX + span.maxX) * 0.5;
    const cy = (span.minY + span.maxY) * 0.5;
    const lookupIn = (spans: readonly EndureBuildingPickSpan[] | undefined): number | undefined => {
      if (spans === undefined || spans.length === 0) return undefined;
      if (span.seed > 0) {
        for (const s of spans) {
          if (typeof s.osmId === "number" && s.osmId > 0 && Math.abs(s.seed - span.seed) < 0.001) {
            return s.osmId;
          }
        }
      }
      for (const s of spans) {
        if (
          typeof s.osmId === "number" &&
          s.osmId > 0 &&
          s.maxX > s.minX &&
          s.maxY > s.minY &&
          cx >= Math.min(s.minX, s.maxX) &&
          cx <= Math.max(s.minX, s.maxX) &&
          cy >= Math.min(s.minY, s.maxY) &&
          cy <= Math.max(s.minY, s.maxY)
        ) {
          return s.osmId;
        }
      }
      return undefined;
    };
    return (
      lookupIn(this.buildingTiles.get(tileKey)?.buildingSpans) ??
      lookupIn(this.controller.kitTiles.tiles.get(tileKey)?.buildingSpans)
    );
  }

  private lookupSpanOsmIdAtGeo(lng: number, lat: number): number | undefined {
    const lookupIn = (tileLat: number, tileLng: number, spans: readonly EndureBuildingPickSpan[]): number | undefined => {
      if (spans.length === 0) return undefined;
      const cosLat = Math.max(0.01, Math.cos(tileLat * DEG2RAD));
      const localX = (lng - tileLng) * 111_320 * cosLat;
      const localY = (lat - tileLat) * 111_320;
      for (const s of spans) {
        if (
          typeof s.osmId === "number" &&
          s.osmId > 0 &&
          s.maxX > s.minX &&
          s.maxY > s.minY &&
          localX >= Math.min(s.minX, s.maxX) &&
          localX <= Math.max(s.minX, s.maxX) &&
          localY >= Math.min(s.minY, s.maxY) &&
          localY <= Math.max(s.minY, s.maxY)
        ) {
          return s.osmId;
        }
      }
      return undefined;
    };
    for (const kt of this.controller.kitTiles.tiles.values()) {
      const id = lookupIn(kt.tileLat, kt.tileLng, kt.buildingSpans);
      if (id !== undefined) return id;
    }
    for (const bt of this.buildingTiles.values()) {
      const id = lookupIn(bt.tileLat, bt.tileLng, bt.buildingSpans);
      if (id !== undefined) return id;
    }
    return undefined;
  }
}

function compareSortedPropDraws(a: SortedPropDraw, b: SortedPropDraw): number {
  return a.texSortId - b.texSortId || a.meshId - b.meshId || a.camId - b.camId;
}

function destroyInstancedBatch(batch: GpuInstancedBatch): void {
  batch.buffer.destroy();
  batch.casterBuffer.destroy();
  if (batch.tileProp !== null) {
    for (const q of batch.tileProp.quarters) q?.buffer.destroy();
  }
}

function computeModelFootprintsKey(footprints: readonly ArchiveModelFootprint[]): string {
  if (footprints.length === 0) return "";
  let h = footprints.length >>> 0;
  for (let i = 0; i < footprints.length; i++) {
    const fp = footprints[i]!;
    const a = Math.round(fp.minX * 1e6) | 0;
    const b = Math.round(fp.minY * 1e6) | 0;
    const c = Math.round(fp.maxX * 1e6) | 0;
    const d = Math.round(fp.maxY * 1e6) | 0;
    h = (Math.imul(h ^ a, 0x01000193) ^ b) >>> 0;
    h = (Math.imul(h ^ c, 0x01000193) ^ d) >>> 0;
  }
  return `${footprints.length}:${h.toString(16)}`;
}

function resolveModelFootprints(
  source: EndureWorldFrameInput["modelFootprints"],
): readonly ArchiveModelFootprint[] {
  if (source === undefined) return [];
  return typeof source === "function" ? source() : source;
}

function isInstanceSuppressedByFootprints(
  inst: EndureInstanceInput,
  footprints: readonly ArchiveModelFootprint[],
): boolean {
  if (footprints.length === 0) return false;
  if (inst.landmark === true || inst.category === "landmark") return false;
  const [nx, ny] = ImmersiveMapProjection.worldMercator(inst.lat * DEG2RAD, inst.lng * DEG2RAD);
  const elevM = inst.altitudeMeters ?? 0;
  for (const fp of footprints) {
    if (footprintContainsMercatorXYZ(fp, nx, ny, elevM)) return true;
  }
  return false;
}

function weatherSpeciesIndex(species: EndureWeatherSpecies | undefined): number {
  switch (species) {
    case "rain":
      return 0;
    case "snow":
      return 1;
    case "hail":
    case "sleet":
      return 2;
    case "dust":
    case "smoke":
      return 3;
    default:
      return -1;
  }
}

function align4(bytes: number): number {
  return Math.max(4, (bytes + 3) & ~3);
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

function createUniform(device: GPUDevice, label: string, size: number): GPUBuffer {
  return device.createBuffer({ label, size: align4(size), usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
}

function createInstanceStorage(device: GPUDevice, label: string, count: number): GPUBuffer {
  return device.createBuffer({
    label,
    size: Math.max(ENDURE_KIT_INSTANCE_BYTES, count * ENDURE_KIT_INSTANCE_BYTES),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
}

function createDataBuffer(device: GPUDevice, label: string, data: Float32Array | Uint32Array, usage: GPUBufferUsageFlags): GPUBuffer {
  const size = align4(data.byteLength);
  const buffer = device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST });
  if (data.byteLength > 0) {
    device.queue.writeBuffer(buffer, 0, data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  }
  return buffer;
}

function createSolidTexture(device: GPUDevice, label: string, rgba: readonly [number, number, number, number]): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, new Uint8Array(rgba), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1]);
  return texture;
}

function createZeroR16FloatTexture(device: GPUDevice, label: string): GPUTexture {
  const texture = device.createTexture({
    label,
    size: [1, 1],
    format: "r16float",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });
  device.queue.writeTexture({ texture }, new Uint16Array([0]), { bytesPerRow: 2, rowsPerImage: 1 }, [1, 1]);
  return texture;
}

function destroyBuildingTile(tile: GpuBuildingTile): void {
  tile.vertexBuffer.destroy();
  tile.opaqueIndexBuffer?.destroy();
  tile.contactIndexBuffer?.destroy();
  tile.uniformBuffer.destroy();
  tile.reliefUniformBuffer.destroy();
  tile.liftStorageBuffer?.destroy();
}

function computeBuildingSpansAabb(spans: readonly EndureBuildingPickSpan[]): LocalAabb {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    if (s.minX < minX) minX = s.minX;
    if (s.minY < minY) minY = s.minY;
    if (s.minZ < minZ) minZ = s.minZ;
    if (s.maxX > maxX) maxX = s.maxX;
    if (s.maxY > maxY) maxY = s.maxY;
    if (s.maxZ > maxZ) maxZ = s.maxZ;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, radius: 0 };
  }
  // Small horizontal margin covers contact-shadow skirts extending slightly beyond footprints.
  minX -= 1;
  minY -= 1;
  maxX += 1;
  maxY += 1;
  minZ = Math.min(minZ, 0);
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  return {
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    radius: Math.hypot(maxX - cx, maxY - cy, maxZ - cz),
  };
}

const hashedBytesCache = new WeakMap<Uint8Array, string>();

function hashBytesFast64(bytes: Uint8Array): string {
  const cached = hashedBytesCache.get(bytes);
  if (cached !== undefined) return cached;
  // Two independent 32-bit FNV-1a lanes over 32-bit aligned words (full scan for <= 16 KiB,
  // deterministic strided sample of ~4096 words + head/tail for large RGBA buffers so hashing
  // a 4 MiB texture takes < 0.05 ms on the main thread).
  let h1 = 0x811c9dc5 ^ bytes.byteLength;
  let h2 = 0x9e3779b9 ^ bytes.byteLength;
  const len = bytes.byteLength;
  const wordLen = len >>> 2;
  if ((bytes.byteOffset & 3) === 0 && wordLen > 0) {
    const u32 = new Uint32Array(bytes.buffer, bytes.byteOffset, wordLen);
    const step = wordLen > 4096 ? wordLen >>> 12 : 1;
    for (let i = 0; i < wordLen; i += step) {
      const w = u32[i]!;
      h1 = Math.imul(h1 ^ w, 0x01000193);
      h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b);
    }
    if (step > 1) {
      const tailStart = Math.max(0, wordLen - 64);
      for (let i = tailStart; i < wordLen; i++) {
        const w = u32[i]!;
        h1 = Math.imul(h1 ^ w, 0x01000193);
        h2 = Math.imul(h2 ^ ((w >>> 16) | (w << 16)), 0x85ebca6b);
      }
    }
  } else {
    const step = len > 16384 ? len >>> 14 : 1;
    for (let i = 0; i < len; i += step) {
      const b = bytes[i]!;
      h1 = Math.imul(h1 ^ b, 0x01000193);
      h2 = Math.imul(h2 ^ b, 0x85ebca6b);
    }
  }
  const key = `${(h1 >>> 0).toString(16)}_${(h2 >>> 0).toString(16)}`;
  hashedBytesCache.set(bytes, key);
  return key;
}

function resolveDedupTextureSource(
  source: EndureTextureSource,
): { readonly key: string; readonly uploadSource: EndureTextureSource } | null {
  const customHash = (source as { readonly contentHash?: string }).contentHash;
  if (typeof customHash === "string" && customHash.length > 0) {
    return { key: `hash:${customHash}`, uploadSource: source };
  }
  if ("png" in source) {
    return {
      key: `png:${source.png.byteLength}:${hashBytesFast64(source.png)}`,
      uploadSource: source,
    };
  }
  if ("rgba" in source) {
    return {
      key: `rgba:${source.width}x${source.height}:${hashBytesFast64(source.rgba)}`,
      uploadSource: source,
    };
  }
  if (typeof HTMLCanvasElement !== "undefined" && source instanceof HTMLCanvasElement) {
    const w = source.width;
    const h = source.height;
    if (w > 0 && h > 0) {
      try {
        const ctx = source.getContext("2d");
        if (ctx !== null && typeof ctx.getImageData === "function") {
          const img = ctx.getImageData(0, 0, w, h);
          const rgba = new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
          return {
            key: `rgba:${w}x${h}:${hashBytesFast64(rgba)}`,
            uploadSource: { rgba, width: w, height: h },
          };
        }
      } catch {
        // Fall back to unshared upload if canvas is tainted or mock.
      }
    }
  }
  return null;
}

function destroyWaterTile(tile: GpuWaterTile): void {
  tile.vertexBuffer.destroy();
  tile.indexBuffer.destroy();
  tile.uniformBuffer.destroy();
  tile.reliefUniformBuffer.destroy();
}
