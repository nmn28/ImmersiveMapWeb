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
import type { FrameContext, FrameSetup, RenderSubsystem } from "../render/frame-engine.ts";
import { decodePngRgba } from "../scene-models/model-wasm.ts";
import type { SceneModelSelectionSnapshot } from "../scene-models/selection/scene-model-selection-snapshot.ts";
import mipSource from "../scene-models/shaders/scene-model-mip.wgsl?raw";
import { ShadowCascadeAtlas, type ShadowCascadeSlot } from "../shadows/shadow-cascade-atlas.ts";
import { ShadowFrameState } from "../shadows/shadow-frame-state.ts";
import type { ShadowCasterKeyPlacement } from "../shadows/shadow-map-reuse-controller.ts";
import { TileSourceStencilPriority } from "../tile/drawers/depth-rank.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import type { GroundReliefFrame } from "../tile/relief/frame/ground-relief-frame.ts";
import { quartersAll } from "../tile/tile-quarters.ts";
import type {
  ImmersiveMapEndureController,
  StoredDynamicWaterMesh,
  StoredInstancedAsset,
  StoredInstancedBatch,
} from "./endure-controller.ts";
import { EndureKitTileRenderer } from "./endure-kit-tiles.ts";
import { EndureMvtRouteOverlayRenderer } from "./endure-mvt-routes.ts";
import { EndureRasterOverlayRenderer, type EndureVisibleTileTarget } from "./endure-raster-overlay.ts";
import { EndureUserLocationRenderer } from "./endure-user-location.ts";
import {
  buildCloudDomeMesh,
  buildDrapedRouteMesh,
  buildLightningBoltVertices,
  buildOverlayVolumesMesh,
  computeVertexAabb,
  flatWorldToGeo,
  geoToFlatWorld,
  rayIntersectAabb,
  rayIntersectSphere,
  rayIntersectTriangle,
  resolveInstanceMaxDistance,
  screenPointToWorldRay,
  writeEndureInstanceRecord,
  writeTileModelUniform,
  type LocalAabb,
} from "./endure-math.ts";
import {
  ENDURE_BUILDING_CAMERA_BYTES,
  ENDURE_BUILDING_TILE_BYTES,
  ENDURE_KIT_CAMERA_BYTES,
  ENDURE_KIT_INSTANCE_BYTES,
  ENDURE_OVERLAY_CAMERA_BYTES,
  ENDURE_POST_UNIFORM_BYTES,
  ENDURE_WATER_CAMERA_BYTES,
  ENDURE_WATER_TILE_BYTES,
  ENDURE_WEATHER_CAMERA_BYTES,
  EndurePipelines,
} from "./endure-pipelines.ts";
import type {
  EndureBuildingPickSpan,
  EndureGpuStats,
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
  readonly centerWorldMercator: Vec2;
  readonly drawWidth: number;
  readonly drawHeight: number;
  readonly cssWidth: number;
  readonly cssHeight: number;
  readonly pixelsPerPoint: number;
  readonly planningZoom: number;
  readonly visibleTiles: readonly EndureVisibleTileTarget[];
  readonly timeSeconds: number;
  readonly tileZoomLevel: number;
  readonly relief: GroundReliefFrame | undefined;
  readonly shadowFrameState: ShadowFrameState | undefined;
  readonly resolvedShadowFrameState: ShadowFrameState | undefined;
  readonly elevation: (lng: number, lat: number) => number | undefined;
  readonly sceneModelsPickData: () => SceneModelSelectionSnapshot | null;
}

interface GpuBuildingTile {
  readonly key: string;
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
  readonly aabb: LocalAabb;
  readonly buildingSpans: readonly EndureBuildingPickSpan[];
  readonly gpuBytes: number;
  lastOriginX: number;
  lastOriginY: number;
  lastOriginZ: number;
  lastUnitsPerMeter: number;
  lastUsedFrame: number;
}

interface GpuWaterTile {
  readonly key: string;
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
  readonly aabb: LocalAabb;
  readonly gpuBytes: number;
  lastOriginX: number;
  lastOriginY: number;
  lastOriginZ: number;
  lastUnitsPerMeter: number;
}

interface GpuInstancedAsset {
  readonly assetId: string;
  readonly revision: number;
  readonly vertexBuffer: GPUBuffer;
  readonly indexBuffer: GPUBuffer;
  readonly indexCount: number;
  readonly texture: GPUTexture | null;
  readonly textureGroup: GPUBindGroup;
  readonly aabb: LocalAabb;
  readonly boundingRadiusMeters: number;
  readonly maxDrawDistanceMeters: number | undefined;
  readonly gpuBytes: number;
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
  readonly modelMat: Mat4;
}

interface GpuInstancedBatch {
  readonly batchKey: string;
  assetId: string;
  revision: number;
  buffer: GPUBuffer;
  capacity: number;
  group: GPUBindGroup;
  visibleCount: number;
  casterBuffer: GPUBuffer;
  casterCapacity: number;
  casterGroup: GPUBindGroup;
  casterCount: number;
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

/**
 * WebGPU RenderSubsystem for all Endure 3D World layers:
 * - Procedural buildings (opaque + contact-shadow AO + shadow casters)
 * - Ground water & dynamic T7 spectral water meshes
 * - Instanced kits, Koppen trees, props & landmarks (with 450m/600m/4500m culling & shadows)
 * - Volumetric weather (3600 GPU precip quads, cloud strata dome, additive lightning bolts)
 * - Terrain-draped 3D mitered routes & extruded 3D overlay volumes
 * - Optional fullscreen depth SSAO + separable Gaussian emissive bloom post-processing
 */
export class EndureWorldSubsystem implements RenderSubsystem {
  readonly name = "EndureWorld";
  readonly layers: readonly RenderLayer[] = ["buildingExtrusion", "sceneModels", "appLayers", "horizon", "pins", "shadowCasters", "farShadowCasters"];

  private readonly device: GPUDevice;
  private readonly pipelines: EndurePipelines;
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

  // Fallback & building textures
  private readonly defaultWhiteTex: GPUTexture;
  private readonly defaultBlackTex: GPUTexture;
  private paletteTex: GPUTexture | null = null;
  private facadeAtlasTex: GPUTexture | null = null;
  private buildingTexturesRevision = -1;
  private buildingTexturesBytes = 0;
  private buildingWorldGroup: GPUBindGroup;
  private buildingNearShadowGroup: GPUBindGroup;
  private buildingFarShadowGroup: GPUBindGroup;
  private srgbMip: { readonly pipeline: GPURenderPipeline; readonly layout: GPUBindGroupLayout; readonly sampler: GPUSampler } | undefined;
  private frameCounter = 0;

  private readonly kitWorldGroup: GPUBindGroup;
  private readonly kitNearShadowGroup: GPUBindGroup;
  private readonly kitFarShadowGroup: GPUBindGroup;
  private readonly waterFrameGroup: GPUBindGroup;

  // Dynamic GPU collections
  private readonly buildingTiles = new Map<string, GpuBuildingTile>();
  private readonly waterTiles = new Map<string, GpuWaterTile>();
  private readonly dynamicWaterTiles = new Map<string, GpuWaterTile>();
  private readonly instancedAssets = new Map<string, GpuInstancedAsset>();
  private readonly instancedBatches = new Map<string, GpuInstancedBatch>();
  private visiblePickProps: VisibleInstancePickEntry[] = [];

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

  constructor(
    context: TilePipelineContext,
    private readonly controller: ImmersiveMapEndureController,
    private readonly input: () => EndureWorldFrameInput | undefined,
    onAsyncOverlayReady: () => void = () => undefined,
  ) {
    const { device } = context;
    this.device = device;
    this.pipelines = new EndurePipelines(context);
    this.rasterOverlays = new EndureRasterOverlayRenderer(context, onAsyncOverlayReady);
    this.mvtRouteOverlays = new EndureMvtRouteOverlayRenderer(context, onAsyncOverlayReady);
    this.userLocationOverlay = new EndureUserLocationRenderer(context);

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

    const dome = buildCloudDomeMesh(16, 32);
    this.cloudVertexBuffer = createDataBuffer(device, "endure cloud dome vb", dome.vertices, GPUBufferUsage.VERTEX);
    this.cloudIndexBuffer = createDataBuffer(device, "endure cloud dome ib", dome.indices, GPUBufferUsage.INDEX);
    this.cloudIndexCount = dome.indices.length;

    this.buildingWorldGroup = this.makeBuildingFrameGroup(this.buildingWorldCameraBuffer);
    this.buildingNearShadowGroup = this.makeBuildingFrameGroup(this.buildingNearShadowCameraBuffer);
    this.buildingFarShadowGroup = this.makeBuildingFrameGroup(this.buildingFarShadowCameraBuffer);

    this.kitWorldGroup = this.makeKitFrameGroup(this.kitWorldCameraBuffer);
    this.kitNearShadowGroup = this.makeKitFrameGroup(this.kitNearShadowCameraBuffer);
    this.kitFarShadowGroup = this.makeKitFrameGroup(this.kitFarShadowCameraBuffer);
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
      (label, source) => this.uploadSrgbMipmappedTexture(label, source),
    );

    this.waterFrameGroup = device.createBindGroup({
      label: "endure water frame",
      layout: this.pipelines.waterFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: this.waterCameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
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

  /** Resident GPU memory allocated solely for procedural buildings and water tiles, in bytes. */
  getBuildingAndWaterGpuBytes(): number {
    let total = this.buildingTexturesBytes;
    for (const tile of this.buildingTiles.values()) total += tile.gpuBytes;
    for (const tile of this.waterTiles.values()) total += tile.gpuBytes;
    for (const tile of this.dynamicWaterTiles.values()) total += tile.gpuBytes;
    return total;
  }

  /** Separate-category resident GPU memory and pack-building kit LRU telemetry. */
  getGpuStats(): EndureGpuStats {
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
      this.lightningGpuBytes +
      this.volumeGpuBytes +
      this.postGpuBytes +
      this.rasterOverlays.getGpuBytes() +
      this.mvtRouteOverlays.getGpuBytes() +
      this.userLocationOverlay.getGpuBytes();
    for (const asset of this.instancedAssets.values()) propsAndOtherBytes += asset.gpuBytes;
    for (const batch of this.instancedBatches.values()) propsAndOtherBytes += batch.gpuBytes;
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
    };
  }

  /** Total GPU memory currently allocated by Endure world subsystems, in bytes. */
  getGpuBytes(): number {
    return this.getGpuStats().totalBytes;
  }

  /** Screen-space hit-test against visible filtered secondary MVT routes. */
  pickMvtRoutes(screenX: number, screenY: number, radiusPx = 22): EndureMvtRouteHit[] {
    return this.mvtRouteOverlays.pickRoutes(screenX, screenY, radiusPx);
  }

  /** Optional static shadow caster sentinel for `ShadowFrameRuntime.plan`. */
  get staticShadowCasterSentinel(): ShadowCasterKeyPlacement | null {
    return this.activeHasShadowCasters ? this.shadowSentinel : null;
  }

  /** True when wind-swaying kits or dynamic casters require shadow map redraw this frame. */
  get hasDynamicShadowCasters(): boolean {
    return this.activeHasDynamicShadowCasters;
  }

  /** Returns the `FrameSetup.endurePost` hook when SSAO or emissive bloom is active, else `undefined`. */
  postProcessSetup(isFlat = this.isFlatThisFrame): FrameSetup["endurePost"] {
    if (!isFlat) return undefined;
    const env = this.controller.environment;
    const hasSsao = env.ssaoStrength > 0.001;
    const hasBloom = env.bloomStrength > 0.001;
    if (!hasSsao && !hasBloom) return undefined;
    return {
      needsSceneDepth: hasSsao,
      encode: (encoder, sceneColor, sceneDepth, target) => this.encodePostProcessing(encoder, sceneColor, sceneDepth, target),
    };
  }

  update(_context: FrameContext): void {
    const frame = this.input();
    this.lastInput = frame ?? null;
    this.isFlatThisFrame = frame !== undefined && frame.renderSurfaceMode === "flat";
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
    this.writeBuildingKitCamera(this.buildingWorldCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv);
    this.writeBuildingKitCamera(this.kitWorldCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv);
    if (nearLightPv !== undefined) {
      this.writeBuildingKitCamera(this.buildingNearShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv);
      this.writeBuildingKitCamera(this.kitNearShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, nearLightPv);
    }
    if (farLightPv !== undefined) {
      this.writeBuildingKitCamera(this.buildingFarShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, farLightPv);
      this.writeBuildingKitCamera(this.kitFarShadowCameraBuffer, this.gpuPvScratch, cameraEye, camMetersPerUnit, farLightPv);
    }

    // 3. Update building tile transforms & LRU touch for on-screen tiles
    this.frustum.update(projectionView);
    for (const tile of this.buildingTiles.values()) {
      const { x, y, unitsPerMeter } = geoToFlatWorld(tile.tileLng, tile.tileLat, flatRenderState.pan, flatRenderState.renderMapSize);
      const z = this.reliefZAt(frame, tile.tileLng, tile.tileLat);
      tile.lastOriginX = x;
      tile.lastOriginY = y;
      tile.lastOriginZ = z;
      tile.lastUnitsPerMeter = unitsPerMeter;
      const minX = x + tile.aabb.minX * unitsPerMeter;
      const minY = y + tile.aabb.minY * unitsPerMeter;
      const minZ = z + tile.aabb.minZ * unitsPerMeter;
      const maxX = x + tile.aabb.maxX * unitsPerMeter;
      const maxY = y + tile.aabb.maxY * unitsPerMeter;
      const maxZ = z + tile.aabb.maxZ * unitsPerMeter;
      if (this.frustum.isBoxVisibleXYZ(minX, minY, minZ, maxX, maxY, maxZ)) {
        tile.lastUsedFrame = this.frameCounter;
      }
      writeTileModelUniform(this.buildingTileStaging, x, y, z, unitsPerMeter, x, y, z, unitsPerMeter);
      this.device.queue.writeBuffer(tile.uniformBuffer, 0, this.buildingTileStaging);
      if (tile.opaqueIndexCount > 0) this.activeHasShadowCasters = true;
    }
    this.evictProceduralBuildingTilesOverBudget();

    // 4. Water camera & tile transforms
    if (this.waterTiles.size > 0 || this.dynamicWaterTiles.size > 0) {
      for (let i = 0; i < 16; i++) this.waterCameraStaging[i] = this.gpuPvScratch[i]!;
      this.waterCameraStaging[16] = cameraEye[0];
      this.waterCameraStaging[17] = cameraEye[1];
      this.waterCameraStaging[18] = cameraEye[2];
      this.waterCameraStaging[19] = camMetersPerUnit;
      this.device.queue.writeBuffer(this.waterCameraBuffer, 0, this.waterCameraStaging);

      if (this.waterAnchorMercator === null) {
        this.waterAnchorMercator = [
          Math.round(centerWorldMercator[0] * 4096) / 4096,
          Math.round(centerWorldMercator[1] * 4096) / 4096,
        ];
      }
      this.updateWaterTileUniforms(frame, this.waterTiles);
      this.updateWaterTileUniforms(frame, this.dynamicWaterTiles);
    }

    // 5. Instanced batches: float64 -> float32 camera-relative matrices, 450m/600m/4500m & frustum culling
    this.frustum.update(projectionView);
    if (resolvedShadows !== undefined) {
      this.shadowFrustum.update(ShadowFrameState.casterCullingProjectionView(resolvedShadows));
    }
    this.updateInstancedBatches(frame, camMetersPerUnit, resolvedShadows !== undefined);

    // 5b. Tree-pattern pack-building kit tiles (endure-kit-tiles.wgsl)
    const kitTilesChanged = this.kitTilesRenderer.update(
      this.frameCounter,
      frame.planningZoom,
      flatRenderState.pan,
      flatRenderState.renderMapSize,
      cameraEye,
      camMetersPerUnit,
      (lng, lat) => this.reliefZAt(frame, lng, lat),
    );
    if (kitTilesChanged) {
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
    }
    if (this.kitTilesRenderer.hasScheduledDraws) {
      this.activeHasShadowCasters = true;
    }

    // 6. Shadow reuse sentinel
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
    const hasKits = this.hasAnyVisibleKits();
    if (hasContact || hasWater || hasKits) {
      availability.sceneModelsEnabled = true;
    }
    if (this.routeDraws.length > 0 || this.volumeIndexCount > 0) {
      availability.appLayersEnabled = true;
    }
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

    if (!this.isFlatThisFrame) return;

    const shadowSlot = ShadowCascadeAtlas.slotOfCasterLayer(layer);
    if (shadowSlot !== undefined) {
      this.encodeShadowCasters(pass, shadowSlot);
      return;
    }

    if (layer === "buildingExtrusion") {
      this.encodeProceduralBuildingsOpaque(pass);
      this.kitTilesRenderer.encodeWorld(pass, this.kitWorldGroup);
      return;
    }

    if (layer === "sceneModels") {
      this.encodeProceduralBuildingsContact(pass);
      this.encodeWater(pass);
      this.encodeInstancedKits(pass);
      return;
    }

    if (layer === "horizon") {
      this.encodeWeather(pass);
    }
  }

  /**
   * Priority ray-pick at canvas CSS pixel `(screenX, screenY)`:
   * props → procedural buildings → water → scene models → ground `{ lng, lat, elevation }`.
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

    // 1. Instanced props / kits
    let bestProp: { entry: VisibleInstancePickEntry; t: number } | null = null;
    const invModel = new Float64Array(16);
    const localOrig = [0, 0, 0, 0];
    const localDir = [0, 0, 0, 0];
    for (const entry of this.visiblePickProps) {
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
      let t = sphereT;
      const asset = this.instancedAssets.get(entry.assetId);
      if (asset !== undefined && asset.aabb.radius > 0 && mat4Invert(invModel, entry.modelMat)) {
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
        t = boxT;
      }
      if (bestProp === null || t < bestProp.t) {
        bestProp = { entry, t };
      }
    }
    if (bestProp !== null) {
      const hitX = ray.origin[0] + ray.dir[0] * bestProp.t;
      const hitY = ray.origin[1] + ray.dir[1] * bestProp.t;
      const geo = flatWorldToGeo(hitX, hitY, flatRenderState.pan, flatRenderState.renderMapSize);
      const elev = frame.elevation(geo.lng, geo.lat) ?? 0;
      return {
        kind: "prop",
        batchKey: bestProp.entry.batchKey,
        assetId: bestProp.entry.assetId,
        ...(bestProp.entry.instance.id === undefined ? {} : { instanceId: bestProp.entry.instance.id }),
        instanceIndex: bestProp.entry.instanceIndex,
        lng: geo.lng,
        lat: geo.lat,
        elevation: elev,
        distanceMeters: bestProp.t * metersPerUnit,
      };
    }

    // 2. Procedural buildings
    let bestBuilding: { tile: GpuBuildingTile; span: EndureBuildingPickSpan; tWorld: number } | null = null;
    for (const tile of this.buildingTiles.values()) {
      if (tile.buildingSpans.length === 0 || !(tile.lastUnitsPerMeter > 0)) continue;
      const invS = 1 / tile.lastUnitsPerMeter;
      const lox = (ray.origin[0] - tile.lastOriginX) * invS;
      const loy = (ray.origin[1] - tile.lastOriginY) * invS;
      const loz = (ray.origin[2] - tile.lastOriginZ) * invS;
      // Coarse tile AABB reject
      if (
        tile.aabb.radius > 0 &&
        rayIntersectAabb(lox, loy, loz, ray.dir[0], ray.dir[1], ray.dir[2], tile.aabb.minX, tile.aabb.minY, tile.aabb.minZ, tile.aabb.maxX, tile.aabb.maxY, tile.aabb.maxZ) === null
      ) {
        continue;
      }
      for (const span of tile.buildingSpans) {
        const tLocal = rayIntersectAabb(lox, loy, loz, ray.dir[0], ray.dir[1], ray.dir[2], span.minX, span.minY, span.minZ, span.maxX, span.maxY, span.maxZ);
        if (tLocal === null) continue;
        const tWorld = tLocal * tile.lastUnitsPerMeter;
        if (bestBuilding === null || tWorld < bestBuilding.tWorld) {
          bestBuilding = { tile, span, tWorld };
        }
      }
    }
    if (bestBuilding !== null) {
      const hitX = ray.origin[0] + ray.dir[0] * bestBuilding.tWorld;
      const hitY = ray.origin[1] + ray.dir[1] * bestBuilding.tWorld;
      const geo = flatWorldToGeo(hitX, hitY, flatRenderState.pan, flatRenderState.renderMapSize);
      const elev = frame.elevation(geo.lng, geo.lat) ?? 0;
      return {
        kind: "building",
        tileKey: bestBuilding.tile.key,
        seed: bestBuilding.span.seed,
        ...(bestBuilding.span.osmId === undefined ? {} : { osmId: bestBuilding.span.osmId }),
        ...(bestBuilding.span.name === undefined ? {} : { name: bestBuilding.span.name }),
        ...(bestBuilding.span.kind === undefined ? {} : { buildingKind: bestBuilding.span.kind }),
        lng: bestBuilding.span.centerLng ?? geo.lng,
        lat: bestBuilding.span.centerLat ?? geo.lat,
        elevation: elev,
        distanceMeters: bestBuilding.tWorld * metersPerUnit,
      };
    }

    // 3. Water tiles & dynamic water meshes
    let bestWater: { tile: GpuWaterTile; tWorld: number } | null = null;
    for (const map of [this.waterTiles, this.dynamicWaterTiles]) {
      for (const tile of map.values()) {
        if (tile.indexCount < 3 || !(tile.lastUnitsPerMeter > 0)) continue;
        const invS = 1 / tile.lastUnitsPerMeter;
        const lox = (ray.origin[0] - tile.lastOriginX) * invS;
        const loy = (ray.origin[1] - tile.lastOriginY) * invS;
        const loz = (ray.origin[2] - tile.lastOriginZ) * invS;
        const aabbHit = rayIntersectAabb(
          lox,
          loy,
          loz,
          ray.dir[0],
          ray.dir[1],
          ray.dir[2],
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
              ray.dir[0],
              ray.dir[1],
              ray.dir[2],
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
          const tWorld = tileT * tile.lastUnitsPerMeter;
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

    // 4. Scene models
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

    // 5. Ground plane / terrain relief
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

  destroy(): void {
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
    this.bloomTexA?.destroy();
    this.bloomTexB?.destroy();
    this.defaultWhiteTex.destroy();
    this.defaultBlackTex.destroy();
    this.paletteTex?.destroy();
    this.facadeAtlasTex?.destroy();
    for (const tile of this.buildingTiles.values()) destroyBuildingTile(tile);
    this.buildingTiles.clear();
    for (const tile of this.waterTiles.values()) destroyWaterTile(tile);
    this.waterTiles.clear();
    for (const tile of this.dynamicWaterTiles.values()) destroyWaterTile(tile);
    this.dynamicWaterTiles.clear();
    for (const asset of this.instancedAssets.values()) destroyInstancedAsset(asset);
    this.instancedAssets.clear();
    for (const batch of this.instancedBatches.values()) {
      batch.buffer.destroy();
      batch.casterBuffer.destroy();
    }
    this.instancedBatches.clear();
  }

  // MARK: Sync & Resource Management

  private syncBuildingTextures(): void {
    const tex = this.controller.proceduralBuildingTextures;
    if (tex === null || tex.revision === this.buildingTexturesRevision) return;
    this.paletteTex?.destroy();
    this.facadeAtlasTex?.destroy();
    const p = this.uploadSrgbMipmappedTexture("endure building palette", tex.palette);
    const f = this.uploadSrgbMipmappedTexture("endure facade atlas", tex.facadeAtlas);
    this.paletteTex = p.texture;
    this.facadeAtlasTex = f.texture;
    this.buildingTexturesBytes = p.bytes + f.bytes;
    this.buildingTexturesRevision = tex.revision;
    this.buildingWorldGroup = this.makeBuildingFrameGroup(this.buildingWorldCameraBuffer);
    this.buildingNearShadowGroup = this.makeBuildingFrameGroup(this.buildingNearShadowCameraBuffer);
    this.buildingFarShadowGroup = this.makeBuildingFrameGroup(this.buildingFarShadowCameraBuffer);
  }

  private syncBuildingTiles(): void {
    const desired = this.controller.proceduralBuildingTiles;
    let changed = false;
    for (const [key, gpu] of this.buildingTiles) {
      if (!desired.has(key)) {
        destroyBuildingTile(gpu);
        this.buildingTiles.delete(key);
        changed = true;
      }
    }
    for (const [key, stored] of desired) {
      const existing = this.buildingTiles.get(key);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (existing !== undefined) destroyBuildingTile(existing);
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
      const uniformGroup = this.device.createBindGroup({
        label: `endure bldg tile ${key}`,
        layout: this.pipelines.buildingTileLayout,
        entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
      });
      const gpuBytes =
        vertexBuffer.size + (opaqueIndexBuffer?.size ?? 0) + (contactIndexBuffer?.size ?? 0) + uniformBuffer.size;
      this.buildingTiles.set(key, {
        key,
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
        aabb: computeVertexAabb(input.vertices, 14),
        buildingSpans: input.buildingSpans ?? [],
        gpuBytes,
        lastOriginX: 0,
        lastOriginY: 0,
        lastOriginZ: 0,
        lastUnitsPerMeter: 0,
        lastUsedFrame: this.frameCounter,
      });
      changed = true;
    }
    if (changed) {
      this.shadowGeometryRevision += 1;
      this.shadowSentinel = null;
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
      this.waterTiles.set(
        key,
        this.uploadWaterMesh(key, stored.revision, input.tileLat, input.tileLng, input.vertices, input.indices, input.bodyTypes ?? []),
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
        this.uploadWaterMesh(key, stored.revision, stored.originLat, stored.originLng, stored.vertices, stored.indices, ["dynamic"]),
      );
    }
  }

  private uploadWaterMesh(
    key: string,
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
    const uniformGroup = this.device.createBindGroup({
      label: `endure water tile ${key}`,
      layout: this.pipelines.waterTileLayout,
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    });
    return {
      key,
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
      aabb: computeVertexAabb(vertices, 10),
      gpuBytes: vertexBuffer.size + indexBuffer.size + uniformBuffer.size,
      lastOriginX: 0,
      lastOriginY: 0,
      lastOriginZ: 0,
      lastUnitsPerMeter: 0,
    };
  }

  private updateWaterTileUniforms(frame: EndureWorldFrameInput, map: ReadonlyMap<string, GpuWaterTile>): void {
    const { flatRenderState } = frame;
    const anchor = this.waterAnchorMercator ?? [0.5, 0.5];
    const circum = ImmersiveMapProjection.earthCircumferenceMeters;
    for (const tile of map.values()) {
      const { x, y, unitsPerMeter } = geoToFlatWorld(tile.tileLng, tile.tileLat, flatRenderState.pan, flatRenderState.renderMapSize);
      const z = this.reliefZAt(frame, tile.tileLng, tile.tileLat);
      tile.lastOriginX = x;
      tile.lastOriginY = y;
      tile.lastOriginZ = z;
      tile.lastUnitsPerMeter = unitsPerMeter;
      const [mx, my] = ImmersiveMapProjection.worldMercator(tile.tileLat * DEG2RAD, tile.tileLng * DEG2RAD);
      const cosLat = Math.max(0.08, Math.cos(tile.tileLat * DEG2RAD));
      const originMetreX = (mx - anchor[0]) * circum * cosLat;
      const originMetreY = (anchor[1] - my) * circum * cosLat;
      writeTileModelUniform(this.waterTileStaging, x, y, z, unitsPerMeter, originMetreX, originMetreY, unitsPerMeter, 0);
      this.device.queue.writeBuffer(tile.uniformBuffer, 0, this.waterTileStaging);
    }
  }

  private syncInstancedAssets(): void {
    const desired: ReadonlyMap<string, StoredInstancedAsset> = this.controller.instancedAssets;
    for (const [id, gpu] of this.instancedAssets) {
      if (!desired.has(id)) {
        destroyInstancedAsset(gpu);
        this.instancedAssets.delete(id);
      }
    }
    for (const [id, stored] of desired) {
      const existing = this.instancedAssets.get(id);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (existing !== undefined) destroyInstancedAsset(existing);
      const { mesh } = stored;
      if (mesh.vertices.length === 0 || mesh.indices.length === 0) {
        this.instancedAssets.delete(id);
        continue;
      }
      const vertexBuffer = createDataBuffer(this.device, `endure kit vb ${id}`, mesh.vertices, GPUBufferUsage.VERTEX);
      const indexBuffer = createDataBuffer(this.device, `endure kit ib ${id}`, mesh.indices, GPUBufferUsage.INDEX);
      let texture: GPUTexture | null = null;
      let texBytes = 0;
      if (mesh.texture !== undefined) {
        const up = uploadTexture(this.device, `endure kit tex ${id}`, mesh.texture);
        texture = up.texture;
        texBytes = up.bytes;
      }
      const textureGroup = this.device.createBindGroup({
        label: `endure kit tex ${id}`,
        layout: this.pipelines.kitTextureLayout,
        entries: [
          { binding: 0, resource: (texture ?? this.defaultWhiteTex).createView() },
          { binding: 1, resource: this.pipelines.repeatSampler },
        ],
      });
      const aabb = computeVertexAabb(mesh.vertices, 9);
      this.instancedAssets.set(id, {
        assetId: id,
        revision: stored.revision,
        vertexBuffer,
        indexBuffer,
        indexCount: mesh.indices.length,
        texture,
        textureGroup,
        aabb,
        boundingRadiusMeters: mesh.boundingRadiusMeters ?? Math.max(0.5, aabb.radius),
        maxDrawDistanceMeters: mesh.maxDrawDistanceMeters,
        gpuBytes: vertexBuffer.size + indexBuffer.size + texBytes,
      });
    }
  }

  private updateInstancedBatches(frame: EndureWorldFrameInput, camMetersPerUnit: number, hasShadows: boolean): void {
    const desired: ReadonlyMap<string, StoredInstancedBatch> = this.controller.instancedBatches;
    let batchTopologyChanged = false;
    for (const [key, gpu] of this.instancedBatches) {
      if (!desired.has(key)) {
        gpu.buffer.destroy();
        gpu.casterBuffer.destroy();
        this.instancedBatches.delete(key);
        batchTopologyChanged = true;
      }
    }

    const { flatRenderState, cameraEye } = frame;
    for (const [batchKey, stored] of desired) {
      const asset = this.instancedAssets.get(stored.assetId);
      if (asset === undefined || stored.instances.length === 0) {
        const prev = this.instancedBatches.get(batchKey);
        if (prev !== undefined) {
          prev.visibleCount = 0;
          prev.casterCount = 0;
        }
        continue;
      }

      let gpuBatch = this.instancedBatches.get(batchKey);
      if (gpuBatch === undefined) {
        gpuBatch = this.createInstancedBatch(batchKey, stored.assetId, Math.max(16, stored.instances.length));
        this.instancedBatches.set(batchKey, gpuBatch);
        batchTopologyChanged = true;
      } else if (gpuBatch.revision !== stored.revision || gpuBatch.assetId !== stored.assetId) {
        gpuBatch.assetId = stored.assetId;
        gpuBatch.revision = stored.revision;
        batchTopologyChanged = true;
      }

      const maxCount = stored.instances.length;
      if (maxCount * INSTANCE_FLOATS > this.instanceStaging.length) {
        this.instanceStaging = new Float32Array(nextPow2(maxCount) * INSTANCE_FLOATS);
        this.casterStaging = new Float32Array(nextPow2(maxCount) * INSTANCE_FLOATS);
      }

      let visibleCount = 0;
      let casterCount = 0;

      for (let i = 0; i < maxCount; i++) {
        const inst = stored.instances[i]!;
        const { x, y, unitsPerMeter } = geoToFlatWorld(inst.lng, inst.lat, flatRenderState.pan, flatRenderState.renderMapSize);
        const groundZ = this.reliefZAt(frame, inst.lng, inst.lat);
        const z = groundZ + (inst.altitudeMeters ?? 0) * unitsPerMeter;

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
          const modelMat = new Float64Array(16);
          for (let m = 0; m < 16; m++) modelMat[m] = this.instanceStaging[offset + m]!;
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
            modelMat,
          });
          visibleCount += 1;
        }
        if (castsShadow) {
          const offset = casterCount * INSTANCE_FLOATS;
          writeEndureInstanceRecord(this.casterStaging, offset, x, y, z, unitsPerMeter, inst);
          casterCount += 1;
          if (inst.windEnabled) this.activeHasDynamicShadowCasters = true;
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

      gpuBatch.visibleCount = visibleCount;
      gpuBatch.casterCount = casterCount;
    }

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
    if (this.buildingTiles.size === 0) return;
    let bound = false;
    for (const tile of this.buildingTiles.values()) {
      if (tile.opaqueIndexBuffer === null || tile.opaqueIndexCount === 0) continue;
      if (!bound) {
        pass.setPipeline(this.pipelines.pipelines.buildingOpaque);
        pass.setBindGroup(0, this.buildingWorldGroup);
        pass.setStencilReference(TileSourceStencilPriority.surfaceMaskBit);
        bound = true;
      }
      pass.setBindGroup(1, tile.uniformGroup);
      pass.setVertexBuffer(0, tile.vertexBuffer);
      pass.setIndexBuffer(tile.opaqueIndexBuffer, "uint32");
      pass.drawIndexed(tile.opaqueIndexCount);
    }
  }

  private encodeProceduralBuildingsContact(pass: GPURenderPassEncoder): void {
    if (this.buildingTiles.size === 0) return;
    let bound = false;
    for (const tile of this.buildingTiles.values()) {
      if (tile.contactIndexBuffer === null || tile.contactIndexCount === 0) continue;
      if (!bound) {
        pass.setPipeline(this.pipelines.pipelines.buildingContact);
        pass.setBindGroup(0, this.buildingWorldGroup);
        bound = true;
      }
      pass.setBindGroup(1, tile.uniformGroup);
      pass.setVertexBuffer(0, tile.vertexBuffer);
      pass.setIndexBuffer(tile.contactIndexBuffer, "uint32");
      pass.drawIndexed(tile.contactIndexCount);
    }
  }

  private encodeWater(pass: GPURenderPassEncoder): void {
    if (this.waterTiles.size === 0 && this.dynamicWaterTiles.size === 0) return;
    let bound = false;
    for (const map of [this.waterTiles, this.dynamicWaterTiles]) {
      for (const tile of map.values()) {
        if (tile.indexCount === 0) continue;
        if (!bound) {
          pass.setPipeline(this.pipelines.pipelines.water);
          pass.setBindGroup(0, this.waterFrameGroup);
          bound = true;
        }
        pass.setBindGroup(1, tile.uniformGroup);
        pass.setVertexBuffer(0, tile.vertexBuffer);
        pass.setIndexBuffer(tile.indexBuffer, "uint32");
        pass.drawIndexed(tile.indexCount);
      }
    }
  }

  private encodeInstancedKits(pass: GPURenderPassEncoder): void {
    if (this.instancedBatches.size === 0) return;
    let bound = false;
    for (const batch of this.instancedBatches.values()) {
      if (batch.visibleCount === 0) continue;
      const asset = this.instancedAssets.get(batch.assetId);
      if (asset === undefined || asset.indexCount === 0) continue;
      if (!bound) {
        pass.setPipeline(this.pipelines.pipelines.kitOpaque);
        pass.setBindGroup(0, this.kitWorldGroup);
        pass.setStencilReference(TileSourceStencilPriority.surfaceMaskBit);
        bound = true;
      }
      pass.setBindGroup(1, batch.group);
      pass.setBindGroup(2, asset.textureGroup);
      pass.setVertexBuffer(0, asset.vertexBuffer);
      pass.setIndexBuffer(asset.indexBuffer, "uint32");
      pass.drawIndexed(asset.indexCount, batch.visibleCount);
    }
  }

  private encodeShadowCasters(pass: GPURenderPassEncoder, slot: ShadowCascadeSlot): void {
    const shadows = this.lastInput?.shadowFrameState;
    if (shadows === undefined || ShadowFrameState.lightProjectionView(shadows, slot) === undefined) return;
    const isNear = slot === "near";

    // Procedural building casters
    if (this.buildingTiles.size > 0) {
      let bound = false;
      for (const tile of this.buildingTiles.values()) {
        if (tile.opaqueIndexBuffer === null || tile.opaqueIndexCount === 0) continue;
        if (!bound) {
          pass.setPipeline(this.pipelines.pipelines.buildingShadow);
          pass.setBindGroup(0, isNear ? this.buildingNearShadowGroup : this.buildingFarShadowGroup);
          bound = true;
        }
        pass.setBindGroup(1, tile.uniformGroup);
        pass.setVertexBuffer(0, tile.vertexBuffer);
        pass.setIndexBuffer(tile.opaqueIndexBuffer, "uint32");
        pass.drawIndexed(tile.opaqueIndexCount);
      }
    }

    // Tree-pattern pack-building kit tile casters
    this.kitTilesRenderer.encodeShadow(pass, isNear ? this.kitNearShadowGroup : this.kitFarShadowGroup);

    // Instanced kit/prop casters
    if (this.instancedBatches.size > 0) {
      let bound = false;
      for (const batch of this.instancedBatches.values()) {
        if (batch.casterCount === 0) continue;
        const asset = this.instancedAssets.get(batch.assetId);
        if (asset === undefined || asset.indexCount === 0) continue;
        if (!bound) {
          pass.setPipeline(this.pipelines.pipelines.kitShadow);
          pass.setBindGroup(0, isNear ? this.kitNearShadowGroup : this.kitFarShadowGroup);
          bound = true;
        }
        pass.setBindGroup(1, batch.casterGroup);
        pass.setVertexBuffer(0, asset.vertexBuffer);
        pass.setIndexBuffer(asset.indexBuffer, "uint32");
        pass.drawIndexed(asset.indexCount, batch.casterCount);
      }
    }
  }

  private encodeOverlays(pass: GPURenderPassEncoder): void {
    if (this.routeDraws.length > 0) {
      pass.setPipeline(this.pipelines.pipelines.overlayRoute);
      for (const draw of this.routeDraws) {
        pass.setBindGroup(0, draw.overlayGroup);
        pass.setVertexBuffer(0, draw.vertexBuffer);
        pass.setIndexBuffer(draw.indexBuffer, "uint32");
        pass.drawIndexed(draw.indexCount);
      }
    }
    if (this.volumeVertexBuffer !== null && this.volumeIndexBuffer !== null && this.volumeIndexCount > 0) {
      pass.setPipeline(this.pipelines.pipelines.overlayVolume);
      pass.setBindGroup(0, this.volumeOverlayGroup);
      pass.setVertexBuffer(0, this.volumeVertexBuffer);
      pass.setIndexBuffer(this.volumeIndexBuffer, "uint32");
      pass.drawIndexed(this.volumeIndexCount);
    }
  }

  private encodeWeather(pass: GPURenderPassEncoder): void {
    const p = this.pipelines.pipelines;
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
    const w = sceneColor.width;
    const h = sceneColor.height;
    const hasSsao = env.ssaoStrength > 0.001 && sceneDepth !== undefined;
    const hasBloom = env.bloomStrength > 0.001;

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

  private reliefZAt(frame: EndureWorldFrameInput, lngDeg: number, latDeg: number): number {
    const relief = frame.relief;
    if (relief === undefined || !relief.isActive) return 0;
    const [nx, ny] = ImmersiveMapProjection.worldMercator(latDeg * DEG2RAD, lngDeg * DEG2RAD);
    const terrainZoom = relief.terrainZoom(frame.tileZoomLevel);
    const metres = relief.elevation([nx, ny], terrainZoom) ?? relief.elevation([nx, ny], relief.cameraTerrainZoom);
    if (metres === undefined) return 0;
    return (metres - relief.datumMetres) * relief.strength * relief.worldUnitsPerMetre;
  }

  private writeBuildingKitCamera(
    buffer: GPUBuffer,
    pv: Mat4,
    eye: Vec3,
    metersPerUnit: number,
    lightPv: Mat4 | undefined,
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

  private makeBuildingFrameGroup(cameraBuffer: GPUBuffer): GPUBindGroup {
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
      const mip = this.srgbMipPipeline();
      const encoder = device.createCommandEncoder({ label: `${label} mips` });
      for (let level = 1; level < levels; level++) {
        const group = device.createBindGroup({
          label: `${label} mip ${level}`,
          layout: mip.layout,
          entries: [
            { binding: 0, resource: texture.createView({ baseMipLevel: level - 1, mipLevelCount: 1 }) },
            { binding: 1, resource: mip.sampler },
          ],
        });
        const pass = encoder.beginRenderPass({
          label: `${label} mip ${level}`,
          colorAttachments: [{ view: texture.createView({ baseMipLevel: level, mipLevelCount: 1 }), loadOp: "clear", clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: "store" }],
        });
        pass.setPipeline(mip.pipeline);
        pass.setBindGroup(0, group);
        pass.draw(3);
        pass.end();
      }
      device.queue.submit([encoder.finish()]);
    }
    return { texture, bytes };
  }

  private srgbMipPipeline(): { readonly pipeline: GPURenderPipeline; readonly layout: GPUBindGroupLayout; readonly sampler: GPUSampler } {
    if (this.srgbMip !== undefined) return this.srgbMip;
    const { device } = this;
    const layout = device.createBindGroupLayout({
      label: "endure srgb mip",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });
    const module = device.createShaderModule({ label: "endure srgb mip", code: mipSource });
    const pipeline = device.createRenderPipeline({
      label: "endure srgb mip",
      layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
      vertex: { module, entryPoint: "sceneModelMipVertex" },
      fragment: { module, entryPoint: "sceneModelMipFragment", targets: [{ format: "rgba8unorm-srgb" }] },
      primitive: { topology: "triangle-list" },
    });
    const sampler = device.createSampler({ label: "endure srgb mip", minFilter: "linear", magFilter: "linear" });
    this.srgbMip = { pipeline, layout, sampler };
    return this.srgbMip;
  }

  private makeKitFrameGroup(cameraBuffer: GPUBuffer): GPUBindGroup {
    return this.device.createBindGroup({
      label: "endure kit frame",
      layout: this.pipelines.kitFrameLayout,
      entries: [
        { binding: 0, resource: { buffer: cameraBuffer } },
        { binding: 1, resource: { buffer: this.envUniformBuffer } },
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
      revision: -1,
      buffer,
      capacity: cap,
      group: this.makeKitInstanceGroup(buffer),
      visibleCount: 0,
      casterBuffer,
      casterCapacity: cap,
      casterGroup: this.makeKitInstanceGroup(casterBuffer),
      casterCount: 0,
      gpuBytes: buffer.size + casterBuffer.size,
    };
  }

  private hasAnyContactShadows(): boolean {
    for (const tile of this.buildingTiles.values()) {
      if (tile.contactIndexCount > 0) return true;
    }
    return false;
  }

  private hasAnyVisibleKits(): boolean {
    for (const batch of this.instancedBatches.values()) {
      if (batch.visibleCount > 0) return true;
    }
    return false;
  }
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

function uploadTexture(device: GPUDevice, label: string, source: EndureTextureSource): { readonly texture: GPUTexture; readonly bytes: number } {
  if ("png" in source) {
    const decoded = decodePngRgba(source.png);
    const width = Math.max(1, decoded.width);
    const height = Math.max(1, decoded.height);
    const texture = device.createTexture({
      label,
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture },
      decoded.rgba.buffer as ArrayBuffer,
      { offset: decoded.rgba.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
      [width, height],
    );
    return { texture, bytes: width * height * 4 };
  }
  if ("rgba" in source) {
    const width = Math.max(1, source.width);
    const height = Math.max(1, source.height);
    const texture = device.createTexture({
      label,
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture },
      source.rgba.buffer as ArrayBuffer,
      { offset: source.rgba.byteOffset, bytesPerRow: width * 4, rowsPerImage: height },
      [width, height],
    );
    return { texture, bytes: width * height * 4 };
  }
  const width = Math.max(1, source.width);
  const height = Math.max(1, source.height);
  const texture = device.createTexture({
    label,
    size: [width, height],
    format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture({ source }, { texture }, [width, height]);
  return { texture, bytes: width * height * 4 };
}

function destroyBuildingTile(tile: GpuBuildingTile): void {
  tile.vertexBuffer.destroy();
  tile.opaqueIndexBuffer?.destroy();
  tile.contactIndexBuffer?.destroy();
  tile.uniformBuffer.destroy();
}

function destroyWaterTile(tile: GpuWaterTile): void {
  tile.vertexBuffer.destroy();
  tile.indexBuffer.destroy();
  tile.uniformBuffer.destroy();
}

function destroyInstancedAsset(asset: GpuInstancedAsset): void {
  asset.vertexBuffer.destroy();
  asset.indexBuffer.destroy();
  asset.texture?.destroy();
}
