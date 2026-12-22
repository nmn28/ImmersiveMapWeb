// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import type { EndureStylePreset } from "../style-file/presets/endure.ts";
import {
  archiveModelFootprintsEqual,
  type ArchiveModelFootprint,
} from "../render/core/scene-model-frame-state.ts";
import {
  clusterPoints as runClusterPoints,
  ENDURE_DEFAULT_CLUSTER_MAX_ZOOM,
  ENDURE_DEFAULT_CLUSTER_RADIUS_PX,
  type EndureClusterInputPoint,
  type EndureClusterItem,
} from "./endure-cluster.ts";
import { buildEndureTreeSuppression, isEndureTreeAssetId } from "./endure-math.ts";
import {
  defaultEndureEnvironment,
  mergeEndureEnvironment,
  type ResolvedEndureEnvironment,
} from "./endure-uniform.ts";
import { EndureKitTileState } from "./endure-kit-tiles.ts";
import type {
  EndureDrapedRoute,
  EndureEnvironmentConfig,
  EndureGpuStats,
  EndureGroundContactErrorReport,
  EndureGroundWaterTileInput,
  EndureInstancedAssetMesh,
  EndureInstanceInput,
  EndureKitModuleMesh,
  EndureKitTileInstancesInput,
  EndureMvtRouteHit,
  EndureMvtRouteOverlayConfig,
  EndureOverlayVolume,
  EndurePickResult,
  EndureProceduralBuildingTileInput,
  EndureRasterOverlayConfig,
  EndureTextureSource,
  EndureUserLocation,
  EndureWeatherConfig,
  ImmKitV2Directory,
  ImmKitV2Header,
} from "./endure-types.ts";

/** Exact interleaved float count per procedural building vertex (56 bytes: `pos3 + normal3 + uv2 + wall_uv2 + seed_facade4`). */
export const ENDURE_BUILDING_VERTEX_FLOATS = 14;

function align4Bytes(bytes: number): number {
  return Math.max(4, (bytes + 3) & ~3);
}

/** Synchronous estimate of resident GPU buffer bytes for one procedural building tile. */
export function estimateProceduralBuildingTileGpuBytes(tile: EndureProceduralBuildingTileInput): number {
  if (tile.vertices.length === 0) return 0;
  return (
    align4Bytes(tile.vertices.byteLength) +
    (tile.opaqueIndices.length > 0 ? align4Bytes(tile.opaqueIndices.byteLength) : 0) +
    (tile.contactIndices.length > 0 ? align4Bytes(tile.contactIndices.byteLength) : 0) +
    80 + // ENDURE_BUILDING_TILE_BYTES
    32 // ENDURE_BUILDING_RELIEF_UNIFORM_BYTES
  );
}

/** Synchronous estimate of resident GPU buffer bytes for one ground/dynamic water tile. */
export function estimateWaterTileGpuBytes(vertices: Float32Array, indices: Uint32Array): number {
  if (vertices.length === 0 || indices.length === 0) return 0;
  return align4Bytes(vertices.byteLength) + align4Bytes(indices.byteLength) + 80 + 32;
}

/** Synchronous estimate of mipmapped RGBA8 GPU texture bytes for an `EndureTextureSource`. */
export function estimateTextureGpuBytes(source: EndureTextureSource): number {
  let width = 0;
  let height = 0;
  if ("png" in source) {
    const b = source.png;
    if (b.byteLength >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
      const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
      width = dv.getUint32(16, false);
      height = dv.getUint32(20, false);
    } else {
      return b.byteLength * 4;
    }
  } else {
    width = Math.max(1, source.width);
    height = Math.max(1, source.height);
  }
  const levels = Math.floor(Math.log2(Math.max(1, width, height))) + 1;
  let bytes = 0;
  for (let level = 0; level < levels; level++) {
    bytes += Math.max(1, width >> level) * Math.max(1, height >> level) * 4;
  }
  return bytes;
}

/**
 * Strictly validates that a procedural building tile buffer uses the v2 14-float (56-byte)
 * layout (`pos3 + normal3 + uv2 + wall_uv2 + seed_facade4`) and that all opaque/contact
 * indices are in bounds. Throws a loud error on legacy v1 (12-float, 48-byte) or any
 * wrong-stride buffer — `wall_uv` is never fabricated.
 */
export function validateProceduralBuildingBuffer(
  vertices: Float32Array,
  opaqueIndices: Uint32Array,
  contactIndices: Uint32Array,
  tileKey?: string,
): void {
  if (vertices.length === 0 && opaqueIndices.length === 0 && contactIndices.length === 0) {
    return;
  }
  const prefix = tileKey ? `[Endure] procedural building tile '${tileKey}': ` : "[Endure] ";
  if (vertices.length % ENDURE_BUILDING_VERTEX_FLOATS !== 0) {
    const v1Hint =
      vertices.length >= 12 && vertices.length % 12 === 0
        ? " (looks like unsupported legacy v1 12-float / 48-byte layout without wall_uv; v1 fallback has been removed)"
        : "";
    throw new Error(
      `${prefix}invalid procedural building vertex buffer length ${vertices.length}: must be a multiple of ${ENDURE_BUILDING_VERTEX_FLOATS} floats (56-byte v2 layout with wall_uv)${v1Hint}`,
    );
  }
  const vertexCount = vertices.length / ENDURE_BUILDING_VERTEX_FLOATS;
  for (const indices of [opaqueIndices, contactIndices]) {
    for (let i = 0; i < indices.length; i++) {
      const idx = indices[i]!;
      if (idx >= vertexCount) {
        const v1Hint =
          vertices.length >= 12 && vertices.length % 12 === 0 && idx < vertices.length / 12
            ? " (index matches legacy v1 12-float vertex count; v1 layout fallback is unsupported)"
            : "";
        throw new Error(
          `${prefix}procedural building index ${idx} out of bounds for ${vertexCount} v2 (${ENDURE_BUILDING_VERTEX_FLOATS}-float) vertices${v1Hint}`,
        );
      }
    }
  }
}

/** Internal dynamic water mesh record held by the controller across renderer recreations. */
export interface StoredDynamicWaterMesh {
  readonly key: string;
  readonly originLat: number;
  readonly originLng: number;
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly revision: number;
}

/** Internal stored instanced batch record. */
export interface StoredInstancedBatch {
  readonly batchKey: string;
  readonly assetId: string;
  readonly instances: readonly EndureInstanceInput[];
  readonly hasWindEnabled: boolean;
  readonly revision: number;
}

/** Internal stored building tile record with revision counter. */
export interface StoredBuildingTile {
  readonly input: EndureProceduralBuildingTileInput;
  readonly revision: number;
}

/** Internal stored water tile record with revision counter. */
export interface StoredWaterTile {
  readonly input: EndureGroundWaterTileInput;
  readonly hasAnimatedWater: boolean;
  readonly revision: number;
}

function waterVerticesHaveAnimatedWater(vertices: Float32Array): boolean {
  for (let i = 9; i < vertices.length; i += 10) {
    const matId = Math.floor(Math.max(vertices[i]!, 0) + 0.5);
    if (matId === 16 || matId === 17 || matId === 39 || matId === 40 || matId === 41) {
      return true;
    }
  }
  return false;
}

/** Internal stored instanced asset record with revision counter. */
export interface StoredInstancedAsset {
  readonly assetId: string;
  readonly mesh: EndureInstancedAssetMesh;
  readonly revision: number;
}

/** Internal stored MVT route overlay record with refresh revision counter. */
export interface StoredMvtRouteOverlay {
  readonly config: EndureMvtRouteOverlayConfig;
  readonly refreshRevision: number;
}

/**
 * Host hooks attached by `ImmersiveMap` / `ImmersiveMapRenderer` so the controller
 * stays valid across renderer recreations and GPU device recoveries.
 */
export interface EndureControllerRuntimeHost {
  readonly requestFrame: () => void;
  readonly syncEngineEnvironment: (env: ResolvedEndureEnvironment) => void;
  readonly syncHiddenBuildings: (hiddenIds: ReadonlySet<bigint | number>, coveredTiles: ReadonlySet<string>) => void;
  readonly syncEndureTreeSuppression?: (
    coveredZ15Tiles: ReadonlySet<string>,
    sparseFootprints: readonly ArchiveModelFootprint[],
  ) => void;
  readonly syncContinuousRendering: (active: boolean) => void;
  readonly syncAmbientRendering?: (active: boolean) => void;
  readonly pick: (screenX: number, screenY: number) => EndurePickResult | null;
  readonly pickMvtRoutes?: (screenX: number, screenY: number, radiusPx: number) => EndureMvtRouteHit[];
  readonly setStylePreset?: (preset: EndureStylePreset) => Promise<void>;
  readonly getGpuBytes: () => number;
  readonly getGpuStats?: () => EndureGpuStats;
  readonly getBuildingAndWaterGpuBytes?: () => number;
  readonly debugGroundContactError?: () => EndureGroundContactErrorReport;
  readonly isPipelinesReady?: () => boolean;
  readonly whenPipelinesReady?: () => Promise<void>;
  readonly onBeforeFrame: (cb: (dtSec: number, nowSec: number) => void) => () => void;
}

/**
 * Public controller exposed as `map.endure`: manages Endure procedural buildings,
 * ground & dynamic water, instanced kits/props/trees/landmarks, volumetric weather,
 * terrain-draped routes, 3D overlay volumes, environment lighting, no-double-building
 * coordination, ray picking, continuous rAF pacing, and GPU memory telemetry.
 *
 * State lives here across renderer recreations and device loss recoveries.
 */
export class ImmersiveMapEndureController {
  /** Active rendering backend name (`"webgpu"` on ImmersiveMapWeb). */
  readonly backendName = "webgpu" as const;
  private env: ResolvedEndureEnvironment = defaultEndureEnvironment;
  private readonly kitTileState = new EndureKitTileState();
  private buildingTextures: {
    readonly palette: EndureTextureSource;
    readonly facadeAtlas: EndureTextureSource;
    readonly revision: number;
  } | null = null;
  private readonly buildingTilesMap = new Map<string, StoredBuildingTile>();
  private proceduralBuildingBudgetBytesValue: number | null = null;
  private readonly waterTilesMap = new Map<string, StoredWaterTile>();
  private readonly dynamicWaterMap = new Map<string, StoredDynamicWaterMesh>();
  private readonly pendingBuildingBytesMap = new Map<string, number>();
  private readonly pendingWaterBytesMap = new Map<string, number>();
  private readonly pendingDynamicWaterBytesMap = new Map<string, number>();
  private pendingBuildingTexturesBytes = 0;
  private readonly instancedAssetsMap = new Map<string, StoredInstancedAsset>();
  private readonly instancedBatchesMap = new Map<string, StoredInstancedBatch>();
  private weatherConfig: EndureWeatherConfig = {};
  private drapedRoutesList: readonly EndureDrapedRoute[] = [];
  private overlayVolumesList: readonly EndureOverlayVolume[] = [];
  private readonly rasterOverlaysMap = new Map<string, EndureRasterOverlayConfig>();
  private readonly mvtRouteOverlaysMap = new Map<string, StoredMvtRouteOverlay>();
  private userLocationState: EndureUserLocation | null = null;
  private highlightSeedValue = 0;
  private hiddenBuildingIdsSet: ReadonlySet<bigint | number> = new Set();
  private proceduralCoveredTilesSet: ReadonlySet<string> = new Set();
  private endureTreeCoveredZ15Set: ReadonlySet<string> = new Set();
  private endureTreeSparseFootprintsList: readonly ArchiveModelFootprint[] = [];
  private endureTreeSuppressionVersionCounter = 0;
  private modelArchiveReplacedIds: number[] = [];
  private readonly replacedListeners = new Set<(ids: readonly number[]) => void>();
  private readonly beforeFrameListeners = new Set<(dtSec: number, nowSec: number) => void>();
  private beforeFrameHostUnsubs = new Map<(dtSec: number, nowSec: number) => void, () => void>();
  private explicitContinuousRendering = false;
  private revisionCounter = 0;
  private routesRevisionCounter = 0;
  private volumesRevisionCounter = 0;
  private weatherRevisionCounter = 0;
  private host: EndureControllerRuntimeHost | null = null;

  /** @internal Attaches a live renderer host (replays persistent state onto it). */
  attachHost(host: EndureControllerRuntimeHost | null): void {
    for (const unsub of this.beforeFrameHostUnsubs.values()) unsub();
    this.beforeFrameHostUnsubs.clear();
    this.host = host;
    if (host === null) return;
    for (const listener of this.beforeFrameListeners) {
      this.beforeFrameHostUnsubs.set(listener, host.onBeforeFrame(listener));
    }
    host.syncHiddenBuildings(this.hiddenBuildingIdsSet, this.proceduralCoveredTilesSet);
    host.syncEndureTreeSuppression?.(this.endureTreeCoveredZ15Set, this.endureTreeSparseFootprintsList);
    host.syncContinuousRendering(this.needsContinuousRendering);
    host.syncAmbientRendering?.(this.needsAmbientRendering);
    host.requestFrame();
  }

  /** @internal Current resolved environment state. */
  get environment(): ResolvedEndureEnvironment {
    return this.env;
  }

  /** @internal Current procedural building palette & facade atlas textures. */
  get proceduralBuildingTextures(): { readonly palette: EndureTextureSource; readonly facadeAtlas: EndureTextureSource; readonly revision: number } | null {
    return this.buildingTextures;
  }

  /** @internal Stored procedural building tiles. */
  get proceduralBuildingTiles(): ReadonlyMap<string, StoredBuildingTile> {
    return this.buildingTilesMap;
  }

  /** @internal Optional procedural building GPU memory budget in bytes (`null` = unbounded). */
  get proceduralBuildingBudgetBytes(): number | null {
    return this.proceduralBuildingBudgetBytesValue;
  }

  /** @internal Removes a procedural building tile evicted by GPU LRU budget enforcement. */
  evictProceduralBuildingTile(key: string): void {
    this.buildingTilesMap.delete(key);
    this.pendingBuildingBytesMap.delete(key);
    if (this.proceduralCoveredTilesSet.has(key)) {
      const next = new Set(this.proceduralCoveredTilesSet);
      next.delete(key);
      this.proceduralCoveredTilesSet = next;
      this.host?.syncHiddenBuildings(this.hiddenBuildingIdsSet, this.proceduralCoveredTilesSet);
    }
  }

  /** @internal Synchronous estimated GPU bytes for procedural building textures (palette + facade atlas). */
  get pendingProceduralBuildingTexturesBytes(): number {
    return this.pendingBuildingTexturesBytes;
  }

  /** @internal Stored ground water tiles. */
  get groundWaterTiles(): ReadonlyMap<string, StoredWaterTile> {
    return this.waterTilesMap;
  }

  /** @internal Stored dynamic water meshes (T7 spectral ocean, barrel, pool, seabed). */
  get dynamicWaterMeshes(): ReadonlyMap<string, StoredDynamicWaterMesh> {
    return this.dynamicWaterMap;
  }

  /** @internal Registered instanced assets. */
  get instancedAssets(): ReadonlyMap<string, StoredInstancedAsset> {
    return this.instancedAssetsMap;
  }

  /** @internal Active pack-building kit tile state. */
  get kitTiles(): EndureKitTileState {
    return this.kitTileState;
  }

  /** @internal Active instanced batches. */
  get instancedBatches(): ReadonlyMap<string, StoredInstancedBatch> {
    return this.instancedBatchesMap;
  }

  /** @internal Active weather configuration and revision. */
  get weather(): { readonly config: EndureWeatherConfig; readonly revision: number } {
    return { config: this.weatherConfig, revision: this.weatherRevisionCounter };
  }

  /** @internal Active draped routes and revision. */
  get drapedRoutes(): { readonly routes: readonly EndureDrapedRoute[]; readonly revision: number } {
    return { routes: this.drapedRoutesList, revision: this.routesRevisionCounter };
  }

  /** @internal Active overlay volumes and revision. */
  get overlayVolumes(): { readonly volumes: readonly EndureOverlayVolume[]; readonly revision: number } {
    return { volumes: this.overlayVolumesList, revision: this.volumesRevisionCounter };
  }

  /** @internal Active external raster tile overlays. */
  get rasterOverlays(): ReadonlyMap<string, EndureRasterOverlayConfig> {
    return this.rasterOverlaysMap;
  }

  /** @internal Active secondary MVT route overlays. */
  get mvtRouteOverlays(): ReadonlyMap<string, StoredMvtRouteOverlay> {
    return this.mvtRouteOverlaysMap;
  }

  /** @internal Current user location state (`null` when unset). */
  get userLocation(): EndureUserLocation | null {
    return this.userLocationState;
  }

  /** @internal Currently highlighted building seed (`0` = none). */
  get highlightedBuildingSeed(): number {
    return this.highlightSeedValue;
  }

  /** @internal App-level hidden OSM building IDs. */
  get hiddenBuildingIds(): ReadonlySet<bigint | number> {
    return this.hiddenBuildingIdsSet;
  }

  /** @internal Procedural-covered tile keys (`"z/x/y"`). */
  get proceduralCoveredTiles(): ReadonlySet<string> {
    return this.proceduralCoveredTilesSet;
  }

  /**
   * True ONLY when full-rate continuous rendering is explicitly requested
   * (e.g. active avatar / live animation loop via `setContinuousRendering(true)`).
   * Ambient animated effects (water, clouds, wind, weather, pulsing routes/GPS)
   * are reported via `needsAmbientRendering` so the loop ticks them at ~20 fps
   * when idle and auto-pauses to 0 fps after 10 seconds idle.
   */
  get needsContinuousRendering(): boolean {
    return this.explicitContinuousRendering;
  }

  /**
   * True when passive ambient animated effects exist (water tiles, `cloudCover > 0.01`,
   * wind-swaying instanced batches, weather particles/lightning, pulsing routes, or
   * pulsing GPS accuracy ring). Rendered at ~20 fps (50 ms interval) when idle and
   * auto-paused to 0 fps after 10 s idle or when `document.hidden === true`.
   */
  get needsAmbientRendering(): boolean {
    const w = this.weatherConfig;
    const hasPrecip = w.species !== undefined && w.species !== "none" && (w.intensity ?? 0) > 0.001;
    const hasClouds = (w.cloudCover ?? this.env.cloudCover) > 0.01;
    const hasLightning = (w.lightningFlash ?? this.env.lightningFlash) > 0.001 || (w.lightningBolts?.length ?? 0) > 0;
    if (hasPrecip || hasClouds || hasLightning) return true;
    if (this.dynamicWaterMap.size > 0) return true;
    for (const tile of this.waterTilesMap.values()) {
      if (tile.hasAnimatedWater) return true;
    }
    for (const batch of this.instancedBatchesMap.values()) {
      if (batch.hasWindEnabled) return true;
    }
    for (const route of this.drapedRoutesList) {
      if ((route.pulseSpeed ?? 1) > 0 && route.points.length >= 2) return true;
    }
    if (this.userLocationState !== null && this.userLocationState.visible && (this.userLocationState.accuracyM ?? 0) > 0.5) {
      return true;
    }
    return false;
  }

  /** Resolved Endure render tier: `"continuous"` (full rate), `"ambient"` (20 fps idle / 10 s auto-pause), or `"paused"` (0 fps). */
  get renderMode(): "paused" | "ambient" | "continuous" {
    if (this.needsContinuousRendering) return "continuous";
    if (this.needsAmbientRendering) return "ambient";
    return "paused";
  }

  // MARK: No Double Buildings

  /** Hides individual engine extruded buildings by OSM / feature ID across all zooms. */
  setHiddenBuildingIds(ids: Iterable<bigint | number>): void {
    this.hiddenBuildingIdsSet = new Set(ids);
    this.host?.syncHiddenBuildings(this.hiddenBuildingIdsSet, this.proceduralCoveredTilesSet);
    this.host?.requestFrame();
  }

  /**
   * Declares tile keys (`"z/x/y"`, e.g. z14/z15) covered by Endure procedural
   * buildings so engine building extrusions on those tiles/quarters are hidden
   * atomically.
   */
  setProceduralCoveredTiles(tiles: Iterable<string>): void {
    this.proceduralCoveredTilesSet = new Set(tiles);
    this.host?.syncHiddenBuildings(this.hiddenBuildingIdsSet, this.proceduralCoveredTilesSet);
    this.host?.requestFrame();
  }

  /** Returns the sorted list of OSM/feature building IDs currently replaced by `ModelArchive`. */
  getModelArchiveReplacedOsmIds(): number[] {
    return [...this.modelArchiveReplacedIds];
  }

  /**
   * Subscribes to changes in the set of building IDs replaced by `ModelArchive`,
   * so the app can hide duplicate procedural buildings & props there.
   */
  onReplacedBuildingIdsChanged(cb: (ids: readonly number[]) => void): () => void {
    this.replacedListeners.add(cb);
    return () => {
      this.replacedListeners.delete(cb);
    };
  }

  /** @internal Called by the renderer each frame after `ModelTileRenderSubsystem.update()`. */
  publishModelArchiveReplacedOsmIds(ids: readonly number[]): void {
    const prev = this.modelArchiveReplacedIds;
    if (prev.length === ids.length && prev.every((v, i) => v === ids[i])) return;
    this.modelArchiveReplacedIds = [...ids];
    for (const listener of [...this.replacedListeners]) {
      listener(this.modelArchiveReplacedIds);
    }
  }

  // MARK: Environment & Lighting

  /**
   * Updates the shared 160-byte `EndureEnvironmentUniform` and (unless
   * `syncEngineLighting === false`) syncs engine `SceneSettings` sun direction,
   * fog/haze, sky/horizon, and stars live.
   */
  setEnvironment(env: EndureEnvironmentConfig): void {
    this.env = mergeEndureEnvironment(this.env, env);
    if (this.env.syncEngineLighting) {
      this.host?.syncEngineEnvironment(this.env);
    }
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  // MARK: Procedural Buildings

  /**
   * Uploads the shared building palette texture and facade atlas v2 texture.
   * Returns `false` if either source is null, invalid, or empty.
   */
  setProceduralBuildingTextures(palette: EndureTextureSource, facadeAtlas: EndureTextureSource): boolean {
    if (!isValidEndureTextureSource(palette) || !isValidEndureTextureSource(facadeAtlas)) {
      return false;
    }
    this.buildingTextures = { palette, facadeAtlas, revision: ++this.revisionCounter };
    this.pendingBuildingTexturesBytes = estimateTextureGpuBytes(palette) + estimateTextureGpuBytes(facadeAtlas);
    this.host?.requestFrame();
    return true;
  }

  /**
   * Inserts or replaces a procedural building tile mesh and optional pick spans.
   * Strictly enforces the 14-float (56-byte) v2 vertex layout and index bounds;
   * throws loudly on legacy v1 (12-float) or malformed buffers.
   */
  upsertProceduralBuildingTile(tile: EndureProceduralBuildingTileInput): void {
    try {
      validateProceduralBuildingBuffer(tile.vertices, tile.opaqueIndices, tile.contactIndices, tile.key);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (tile.byteBudgetBytes !== undefined && Number.isFinite(tile.byteBudgetBytes) && tile.byteBudgetBytes > 0) {
      this.proceduralBuildingBudgetBytesValue = Math.trunc(tile.byteBudgetBytes);
    }
    // Re-insert so Map iteration order tracks LRU recency (oldest first).
    this.buildingTilesMap.delete(tile.key);
    this.buildingTilesMap.set(tile.key, { input: tile, revision: ++this.revisionCounter });
    const estBytes = estimateProceduralBuildingTileGpuBytes(tile);
    if (estBytes > 0) this.pendingBuildingBytesMap.set(tile.key, estBytes);
    else this.pendingBuildingBytesMap.delete(tile.key);
    this.host?.requestFrame();
  }

  /** Removes a procedural building tile and frees its GPU buffers. */
  removeProceduralBuildingTile(key: string): void {
    this.pendingBuildingBytesMap.delete(key);
    if (!this.buildingTilesMap.delete(key)) return;
    this.host?.requestFrame();
  }

  /** Highlights the procedural building matching `seed` (`0` clears highlight). */
  setHighlightedBuildingSeed(seed: number): void {
    const next = Number.isFinite(seed) ? seed : 0;
    if (next === this.highlightSeedValue) return;
    this.highlightSeedValue = next;
    this.host?.requestFrame();
  }

  // MARK: Water

  /** Inserts or replaces a static procedural ground water tile (lakes, rivers, pools, oceans). */
  upsertGroundWaterTile(tile: EndureGroundWaterTileInput): void {
    this.waterTilesMap.set(tile.key, {
      input: tile,
      hasAnimatedWater: waterVerticesHaveAnimatedWater(tile.vertices),
      revision: ++this.revisionCounter,
    });
    const estBytes = estimateWaterTileGpuBytes(tile.vertices, tile.indices);
    if (estBytes > 0) this.pendingWaterBytesMap.set(tile.key, estBytes);
    else this.pendingWaterBytesMap.delete(tile.key);
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  /** Removes a ground water tile and frees its GPU buffers. */
  removeGroundWaterTile(key: string): void {
    this.pendingWaterBytesMap.delete(key);
    if (!this.waterTilesMap.delete(key)) return;
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  /**
   * Inserts, updates, or clears (when `indices.length === 0`) a dynamic water
   * mesh (T7 spectral ocean, wave barrel, pool, seabed).
   */
  setDynamicWaterMesh(key: string, originLat: number, originLng: number, vertices: Float32Array, indices: Uint32Array): void {
    if (vertices.length === 0 || indices.length === 0) {
      this.pendingDynamicWaterBytesMap.delete(key);
      if (this.dynamicWaterMap.delete(key)) {
        this.syncContinuousState();
        this.host?.requestFrame();
      }
      return;
    }
    this.dynamicWaterMap.set(key, { key, originLat, originLng, vertices, indices, revision: ++this.revisionCounter });
    this.pendingDynamicWaterBytesMap.set(key, estimateWaterTileGpuBytes(vertices, indices));
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  // MARK: Instanced Kits & Props

  /** Registers or replaces an instanced mesh asset (T1 kit modules, T3 Koppen trees, props, landmarks). */
  registerInstancedAsset(assetId: string, mesh: EndureInstancedAssetMesh): void {
    this.instancedAssetsMap.set(assetId, { assetId, mesh, revision: ++this.revisionCounter });
    this.host?.requestFrame();
  }

  /** Unregisters an instanced mesh asset and releases its GPU vertex/index buffers and texture refcount. */
  unregisterInstancedAsset(assetId: string): boolean {
    if (!this.instancedAssetsMap.delete(assetId)) return false;
    this.host?.requestFrame();
    return true;
  }

  /** Dense CHM-covered `z15` tile keys (`"15/x/y"`, `>= 30` Endure trees) suppressing upstream trees at `z >= 15`. */
  get endureTreeCoveredZ15Tiles(): ReadonlySet<string> {
    return this.endureTreeCoveredZ15Set;
  }

  /** `8.0 m` normalized Mercator clearance boxes for sparse Endure trees (`1..29` per z15 tile), applied at `z >= 15`. */
  get endureTreeSparseFootprints(): readonly ArchiveModelFootprint[] {
    return this.endureTreeSparseFootprintsList;
  }

  /** Monotonic revision bumped ONLY when an Endure tree prop batch is added, updated, or removed. */
  get endureTreeSuppressionVersion(): number {
    return this.endureTreeSuppressionVersionCounter;
  }

  private rebuildEndureTreeSuppression(): void {
    const treeBatches: (readonly EndureInstanceInput[])[] = [];
    for (const batch of this.instancedBatchesMap.values()) {
      if (isEndureTreeAssetId(batch.assetId)) {
        treeBatches.push(batch.instances);
      }
    }
    const { coveredZ15Tiles, sparseFootprints } = buildEndureTreeSuppression(treeBatches);
    let coveredSame = this.endureTreeCoveredZ15Set.size === coveredZ15Tiles.size;
    if (coveredSame) {
      for (const k of coveredZ15Tiles) {
        if (!this.endureTreeCoveredZ15Set.has(k)) {
          coveredSame = false;
          break;
        }
      }
    }
    if (coveredSame && archiveModelFootprintsEqual(this.endureTreeSparseFootprintsList, sparseFootprints)) {
      return;
    }
    this.endureTreeCoveredZ15Set = coveredZ15Tiles;
    this.endureTreeSparseFootprintsList = sparseFootprints;
    this.endureTreeSuppressionVersionCounter += 1;
    this.host?.syncEndureTreeSuppression?.(this.endureTreeCoveredZ15Set, this.endureTreeSparseFootprintsList);
  }

  /** Sets or replaces an instanced placement batch for `assetId`. */
  setInstancedBatch(batchKey: string, assetId: string, instances: readonly EndureInstanceInput[]): void {
    const prev = this.instancedBatchesMap.get(batchKey);
    const oldWasTree = prev !== undefined && isEndureTreeAssetId(prev.assetId);
    const newIsTree = isEndureTreeAssetId(assetId);
    const hasWindEnabled = instances.some((inst) => inst.windEnabled === true);
    this.instancedBatchesMap.set(batchKey, {
      batchKey,
      assetId,
      instances: [...instances],
      hasWindEnabled,
      revision: ++this.revisionCounter,
    });
    if (oldWasTree || newIsTree) {
      this.rebuildEndureTreeSuppression();
    }
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  /** Removes an instanced batch and frees its GPU instance buffer. */
  removeInstancedBatch(batchKey: string): void {
    const prev = this.instancedBatchesMap.get(batchKey);
    if (prev === undefined) return;
    this.instancedBatchesMap.delete(batchKey);
    if (isEndureTreeAssetId(prev.assetId)) {
      this.rebuildEndureTreeSuppression();
    }
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  // MARK: Pack-Building Kits (Tree-Pattern Instancing + IMKT v1/v2 + Refcounted LRU)

  /** Registers or replaces a shared sRGB pack palette texture for pack-building kit tiles. */
  setKitPalette(paletteId: string, texture: EndureTextureSource): boolean {
    if (!paletteId || !isValidEndureTextureSource(texture)) return false;
    const ok = this.kitTileState.setKitPalette(paletteId, texture);
    if (ok) this.host?.requestFrame();
    return ok;
  }

  /** Registers or replaces a kit module mesh (`pos3 + normal3 + uv2`, std + optional night indices). */
  registerKitModule(moduleKey: string, paletteId: string, mesh: EndureKitModuleMesh): boolean {
    const ok = this.kitTileState.registerKitModule(moduleKey, paletteId, mesh);
    if (ok) this.host?.requestFrame();
    return ok;
  }

  /** Parses and validates the 32-byte `.immkit` v2 pack header via `model_wasm`. */
  parseImmKitV2Header(bytes: Uint8Array): ImmKitV2Header {
    return this.kitTileState.parseImmKitV2Header(bytes);
  }

  /** Parses and validates an `.immkit` v2 directory prefix (`[0 .. dirEndOffset]`) via `model_wasm`. */
  parseImmKitV2Directory(bytes: Uint8Array): ImmKitV2Directory {
    return this.kitTileState.parseImmKitV2Directory(bytes);
  }

  /**
   * Decodes one `.immkit` v2 module chunk (`codec == 0` raw or `1` deflate-raw),
   * uploads straight to `GPUBuffer`, and drops the CPU payload immediately (`kitCpuPackBytes === 0`).
   */
  registerKitModuleImmKitV2Chunk(
    moduleKey: string,
    paletteId: string,
    vertexCount: number,
    stdIndexCount: number,
    nightIndexCount: number,
    codec: number,
    chunkBytes: Uint8Array,
  ): boolean {
    const ok = this.kitTileState.registerKitModuleImmKitV2Chunk(
      moduleKey,
      paletteId,
      vertexCount,
      stdIndexCount,
      nightIndexCount,
      codec,
      chunkBytes,
    );
    if (ok) this.host?.requestFrame();
    return ok;
  }

  /** Legacy `.immkit` v1 pack loader: validates and retains pack bytes until `unloadKitPackImmKit`. */
  loadKitPackImmKit(packName: string, bytes: Uint8Array): number {
    return this.kitTileState.loadKitPackImmKit(packName, bytes);
  }

  /** Returns whether a legacy `.immkit` v1 pack named `packName` is currently loaded. */
  hasKitPackImmKit(packName: string): boolean {
    return this.kitTileState.hasKitPackImmKit(packName);
  }

  /** Registers one kit module zero-copy from a loaded legacy `.immkit` v1 pack. */
  registerKitModuleFromImmKit(packName: string, moduleId: string, moduleKey: string, paletteId?: string): boolean {
    const ok = this.kitTileState.registerKitModuleFromImmKit(packName, moduleId, moduleKey, paletteId);
    if (ok) this.host?.requestFrame();
    return ok;
  }

  /** Unloads a legacy `.immkit` v1 pack and frees its retained CPU bytes (`kitCpuPackBytes`). */
  unloadKitPackImmKit(packName: string): void {
    this.kitTileState.unloadKitPackImmKit(packName);
  }

  /** Sets the GPU LRU memory budget for cached pack-building kit module meshes (default `48 MiB`). */
  setKitMeshBudgetBytes(budgetBytes: number): void {
    this.kitTileState.setKitMeshBudgetBytes(budgetBytes);
  }

  /** Returns whether `moduleKey` is currently cached in the kit module GPU LRU. */
  hasKitModule(moduleKey: string): boolean {
    return this.kitTileState.hasKitModule(moduleKey);
  }

  /** Upserts per-tile pack-building kit instances and updates explicit module refcounts. */
  upsertKitTileInstances(tileKey: string, input: EndureKitTileInstancesInput): void {
    this.kitTileState.upsertKitTileInstances(tileKey, input);
    this.host?.requestFrame();
  }

  /** Removes a kit tile's instances and releases its module refcounts (triggering LRU eviction if over budget). */
  removeKitTileInstances(tileKey: string): void {
    this.kitTileState.removeKitTileInstances(tileKey);
    this.host?.requestFrame();
  }

  /** Clears all kit tile instances and releases all module refcounts. */
  clearKitTileInstances(): void {
    this.kitTileState.clearKitTileInstances();
    this.host?.requestFrame();
  }

  // MARK: Weather

  /**
   * Configures volumetric weather (up to 3600 GPU precipitation particles, cloud
   * strata dome, and additive branching lightning bolts). Automatically drives
   * continuous rAF only while weather is active and drops to 0 FPS when idle.
   */
  setWeather(weather: EndureWeatherConfig): void {
    this.weatherConfig = { ...weather };
    this.weatherRevisionCounter += 1;
    // Sync overlapping weather scalars into the shared EndureEnvironmentUniform.
    const envPatch: {
      cloudCover?: number;
      windSpeed?: number;
      windDirectionDeg?: number;
      rainIntensity?: number;
      lightningFlash?: number;
    } = {};
    if (weather.cloudCover !== undefined) envPatch.cloudCover = weather.cloudCover;
    if (weather.windSpeed !== undefined) envPatch.windSpeed = weather.windSpeed;
    if (weather.windDirectionDeg !== undefined) envPatch.windDirectionDeg = weather.windDirectionDeg;
    if (weather.species === "rain" || weather.species === "hail" || weather.species === "sleet") {
      envPatch.rainIntensity = weather.intensity ?? 0;
    } else if (weather.species === "none") {
      envPatch.rainIntensity = 0;
    }
    if (weather.lightningFlash !== undefined) envPatch.lightningFlash = weather.lightningFlash;
    if (Object.keys(envPatch).length > 0) {
      this.env = mergeEndureEnvironment(this.env, envPatch);
    }
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  // MARK: Draped Routes & 3D Volumes

  /** Replaces all terrain-draped 3D mitered route ribbons. */
  setDrapedRoutes(routes: readonly EndureDrapedRoute[]): void {
    this.drapedRoutesList = [...routes];
    this.routesRevisionCounter += 1;
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  /** Replaces all extruded 3D overlay volumes (wildfire hotspots, fire perimeters, AQI columns, smoke plumes). */
  setOverlayVolumes(volumes: readonly EndureOverlayVolume[]): void {
    this.overlayVolumesList = [...volumes];
    this.volumesRevisionCounter += 1;
    this.host?.requestFrame();
  }

  // MARK: 2D Engine Overlays, User Location, Clustering & Presets

  /**
   * Registers or updates an external `{z}/{x}/{y}` raster tile overlay
   * (e.g. RainViewer / NOAA MRMS radar, CAMS AQI heatmap) rendered in `appLayers`.
   */
  setRasterOverlay(config: EndureRasterOverlayConfig): void {
    this.rasterOverlaysMap.set(config.id, { ...config });
    this.host?.requestFrame();
  }

  /** Removes a raster tile overlay and releases its cached GPU tile textures. */
  removeRasterOverlay(id: string): boolean {
    if (!this.rasterOverlaysMap.delete(id)) return false;
    this.host?.requestFrame();
    return true;
  }

  /**
   * Registers or updates a secondary MVT route vector tile overlay
   * (e.g. `endure-martin` z10–16) with activity filtering and selection glow.
   */
  setMvtRouteOverlay(config: EndureMvtRouteOverlayConfig): void {
    const existing = this.mvtRouteOverlaysMap.get(config.id);
    this.mvtRouteOverlaysMap.set(config.id, {
      config: { ...config },
      refreshRevision: existing?.refreshRevision ?? 0,
    });
    this.host?.requestFrame();
  }

  /** Clears cached MVT tiles for `id` and forces a fresh network fetch of visible tiles. */
  refreshMvtRouteOverlay(id: string): boolean {
    const existing = this.mvtRouteOverlaysMap.get(id);
    if (existing === undefined) return false;
    this.mvtRouteOverlaysMap.set(id, {
      config: existing.config,
      refreshRevision: existing.refreshRevision + 1,
    });
    this.host?.requestFrame();
    return true;
  }

  /** Removes a secondary MVT route overlay and clears its cached tiles. */
  removeMvtRouteOverlay(id: string): boolean {
    if (!this.mvtRouteOverlaysMap.delete(id)) return false;
    this.host?.requestFrame();
    return true;
  }

  /**
   * Screen-space hit-testing (CSS pixels, top-left origin) across visible filtered
   * MVT routes within `radiusPx` (default `22`, i.e. 44×44px target). Deduplicated
   * by route ID and sorted nearest-first; suitable for both click and desktop hover.
   */
  pickMvtRoutes(screenX: number, screenY: number, radiusPx = 22): EndureMvtRouteHit[] {
    return this.host?.pickMvtRoutes?.(screenX, screenY, radiusPx) ?? [];
  }

  /**
   * Updates the engine-native GPS user location indicator (crisp blue dot + white
   * stroke + translucent pulsing accuracy circle + optional compass heading cone).
   */
  setUserLocation(location: EndureUserLocation): void {
    this.userLocationState = { ...location };
    this.syncContinuousState();
    this.host?.requestFrame();
  }

  /**
   * Hot-swaps the map's basemap style to one of Endure's built-in `.imstyle` presets
   * (`"light"`, `"dark"`, `"ancient-light"`, `"ancient-dark"`).
   */
  setStylePreset(preset: EndureStylePreset): Promise<void> {
    return this.host?.setStylePreset?.(preset) ?? Promise.resolve();
  }

  /**
   * Deterministic Mercator pixel-grid spatial clustering powered by Rust/WASM
   * (`map_frame::cluster::cluster_points_flat`), matching MapLibre & native Android/iOS.
   */
  clusterPoints<TId extends number | string = number>(
    points: readonly EndureClusterInputPoint<TId>[],
    zoom: number,
    radiusPx: number = ENDURE_DEFAULT_CLUSTER_RADIUS_PX,
    maxZoom: number = ENDURE_DEFAULT_CLUSTER_MAX_ZOOM,
  ): EndureClusterItem<TId>[] {
    return runClusterPoints(points, zoom, radiusPx, maxZoom);
  }

  // MARK: Picking, Render Loop & Telemetry

  /**
   * Priority ray-pick at canvas CSS pixel `(screenX, screenY)`:
   * nearest 3D hit across {instanced props, kit buildings, model-archive/landmark models, procedural buildings} → water → scene models → ground `{ lng, lat, elevation }`.
   */
  pick(screenX: number, screenY: number): EndurePickResult | null {
    return this.host?.pick(screenX, screenY) ?? null;
  }

  /** Forces continuous rAF rendering on or off (idle maps still drop to 0 FPS when `false` and no weather/water is active). */
  setContinuousRendering(enabled: boolean): void {
    this.explicitContinuousRendering = enabled;
    this.syncContinuousState();
  }

  /**
   * Registers a callback invoked inside `RenderLoopDriver` right before each frame
   * renders with `(dtSec, nowSec)`. Returns an unsubscribe function.
   */
  onBeforeFrame(cb: (dtSec: number, nowSec: number) => void): () => void {
    this.beforeFrameListeners.add(cb);
    if (this.host !== null) {
      this.beforeFrameHostUnsubs.set(cb, this.host.onBeforeFrame(cb));
    }
    return () => {
      this.beforeFrameListeners.delete(cb);
      this.beforeFrameHostUnsubs.get(cb)?.();
      this.beforeFrameHostUnsubs.delete(cb);
    };
  }

  /** Total GPU memory (buffers + textures) currently allocated by Endure world subsystems, in bytes. */
  getGpuBytes(): number {
    return this.host?.getGpuBytes() ?? 0;
  }

  /** Separate-category resident GPU memory and pack-building kit LRU telemetry. */
  getGpuStats(): EndureGpuStats {
    if (this.host?.getGpuStats !== undefined) {
      return this.host.getGpuStats();
    }
    const kitModuleBytes = this.kitTileState.totalKitModuleBytes;
    const kitTileInstanceBytes = this.kitTileState.totalKitTileInstanceBytes;
    return {
      buildingAndWaterBytes: 0,
      kitPaletteBytes: 0,
      kitPaletteCount: this.kitTileState.palettes.size,
      kitModuleBytes,
      kitModuleCount: this.kitTileState.modules.size,
      kitTileInstanceBytes,
      kitTileCount: this.kitTileState.tiles.size,
      kitInstanceCount: this.kitTileState.totalKitInstanceCount,
      kitDrawnInstancesLastFrame: 0,
      kitModuleEvictionsTotal: this.kitTileState.kitModuleEvictionsTotal,
      kitCpuPackBytes: this.kitTileState.kitCpuPackBytes,
      kitModuleRefcountedCount: this.kitTileState.kitModuleRefcountedCount,
      propsAndOtherBytes: 0,
      totalBytes: kitModuleBytes + kitTileInstanceBytes,
      bufferCount: 0,
      textureCount: 0,
    };
  }

  /**
   * Synchronous effective GPU byte estimate for procedural buildings and water tiles,
   * updated immediately on `upsert*` / `remove*` / `evict*` before the next GPU frame runs.
   */
  getEffectiveBuildingAndWaterGpuBytes(): number {
    let total = this.pendingBuildingTexturesBytes;
    for (const bytes of this.pendingBuildingBytesMap.values()) total += bytes;
    for (const bytes of this.pendingWaterBytesMap.values()) total += bytes;
    for (const bytes of this.pendingDynamicWaterBytesMap.values()) total += bytes;
    return total;
  }

  /** Resident + pending GPU memory allocated solely for procedural buildings and water tiles, in bytes. */
  getBuildingAndWaterGpuBytes(): number {
    return this.host?.getBuildingAndWaterGpuBytes?.() ?? this.getEffectiveBuildingAndWaterGpuBytes();
  }

  /** True once all Endure WebGPU render pipelines have finished async prewarming. */
  isPipelinesReady(): boolean {
    return this.host?.isPipelinesReady?.() ?? false;
  }

  /** Resolves once all Endure WebGPU render pipelines have finished async prewarming. */
  whenPipelinesReady(): Promise<void> {
    return this.host?.whenPipelinesReady?.() ?? Promise.resolve();
  }

  /** Computes per-object `|objectBaseZ - drawnGroundZ|` across active procedural buildings and grounded props. */
  debugGroundContactError(): EndureGroundContactErrorReport {
    return (
      this.host?.debugGroundContactError?.() ?? {
        reliefActive: false,
        buildingCount: 0,
        propCount: 0,
        maxBuildingErrorMeters: 0,
        maxPropErrorMeters: 0,
        maxErrorMeters: 0,
        samples: [],
      }
    );
  }

  /** Tears down listeners and releases all retained world state when the map is permanently destroyed. */
  destroy(): void {
    this.attachHost(null);
    this.replacedListeners.clear();
    this.beforeFrameListeners.clear();
    this.buildingTextures = null;
    this.pendingBuildingTexturesBytes = 0;
    this.buildingTilesMap.clear();
    this.pendingBuildingBytesMap.clear();
    this.waterTilesMap.clear();
    this.pendingWaterBytesMap.clear();
    this.dynamicWaterMap.clear();
    this.pendingDynamicWaterBytesMap.clear();
    this.instancedAssetsMap.clear();
    this.instancedBatchesMap.clear();
    this.rebuildEndureTreeSuppression();
    this.kitTileState.destroy();
    this.weatherConfig = {};
    this.drapedRoutesList = [];
    this.overlayVolumesList = [];
    this.rasterOverlaysMap.clear();
    this.mvtRouteOverlaysMap.clear();
    this.userLocationState = null;
    this.hiddenBuildingIdsSet = new Set();
    this.proceduralCoveredTilesSet = new Set();
    this.modelArchiveReplacedIds = [];
    this.explicitContinuousRendering = false;
  }

  private syncContinuousState(): void {
    this.host?.syncContinuousRendering(this.needsContinuousRendering);
    this.host?.syncAmbientRendering?.(this.needsAmbientRendering);
  }
}

/** Validates that a texture source is non-null and has positive dimensions or non-empty PNG bytes. */
export function isValidEndureTextureSource(source: EndureTextureSource | null | undefined): source is EndureTextureSource {
  if (source === null || source === undefined || typeof source !== "object") return false;
  if ("png" in source) {
    return source.png instanceof Uint8Array && source.png.byteLength >= 8;
  }
  if ("rgba" in source) {
    return (
      source.rgba instanceof Uint8Array &&
      Number.isFinite(source.width) &&
      Number.isFinite(source.height) &&
      source.width > 0 &&
      source.height > 0 &&
      source.rgba.byteLength >= source.width * source.height * 4
    );
  }
  return Number.isFinite(source.width) && Number.isFinite(source.height) && source.width > 0 && source.height > 0;
}
