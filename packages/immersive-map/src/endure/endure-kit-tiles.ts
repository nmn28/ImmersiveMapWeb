// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

/**
 * Tree-pattern pack-building kit tile instancing, `.immkit` v1/v2 parsing, and
 * refcounted + drawn-this-frame Cesium-style GPU LRU cache.
 *
 * Nearest existing ImmersiveMapWeb patterns:
 * - `src/tile/subsystems/tree-subsystem.ts` (dynamic-offset tile UBO + slot-1 instancing)
 * - `src/tile/drawers/tree-instance-ranges.ts` (zoom density thinning)
 * - `src/scene-models/model-tiles/model-tile-store.ts` (`costLimitBytes` LRU eviction)
 */

import {
  decodeImmKitV2Chunk,
  parseImmKitV1Json,
  parseImmKitV2DirectoryJson,
  parseImmKitV2HeaderJson,
} from "../scene-models/model-wasm.ts";
import { TileSourceStencilPriority } from "../tile/drawers/depth-rank.ts";
import { treeInstanceRanges } from "../tile/drawers/tree-instance-ranges.ts";
import type { PlaceTile, ResidentTile } from "../tile/placement/place-tile.ts";
import type { GroundReliefFrame } from "../tile/relief/frame/ground-relief-frame.ts";
import type { GpuReliefTexture } from "../tile/relief/frame/ground-relief-gpu.ts";
import type { GroundRelief } from "../tile/relief/lifts/ground-relief.ts";
import { quartersAll } from "../tile/tile-quarters.ts";
import type { Tile } from "../tile/tile.ts";
import { geoToFlatWorld, reliefLiftWorldZ, writeTileModelUniform } from "./endure-math.ts";
import type { EndurePipelines } from "./endure-pipelines.ts";
import {
  ENDURE_RELIEF_UNIFORM_BYTES,
  parseSlippyTileKey,
  resolveEndureGroundRelief,
  tileFromGeo,
  tileSizeMetres,
} from "./endure-relief-lifts.ts";
import type {
  EndureBuildingPickSpan,
  EndureKitModuleMesh,
  EndureKitTileInstancesInput,
  EndureKitTileRange,
  EndureTextureSource,
  ImmKitV2Directory,
  ImmKitV2Header,
} from "./endure-types.ts";

/** Float count per tree-pattern pack-building kit module vertex (`pos3 + normal3 + uv2`). */
export const ENDURE_KIT_TILE_VERTEX_FLOATS = 8;
/** Byte stride per tree-pattern pack-building kit module vertex (`32` bytes). */
export const ENDURE_KIT_TILE_VERTEX_STRIDE = ENDURE_KIT_TILE_VERTEX_FLOATS * 4;
/** Float count per kit tile instance (`row0_4 + row1_4 + row2_4 + meta_4`). */
export const ENDURE_KIT_TILE_INSTANCE_FLOATS = 16;
/** Byte stride per kit tile instance (`64` bytes). */
export const ENDURE_KIT_TILE_INSTANCE_STRIDE = ENDURE_KIT_TILE_INSTANCE_FLOATS * 4;
/** Dynamic-offset uniform alignment for `EndureKitTile` slots (`256` bytes, matching `TreeSubsystem`). */
export const ENDURE_KIT_TILE_SLOT_BYTES = 256;
/** Default LRU GPU memory cap for cached pack-building kit module meshes (`48 MiB`). */
export const DEFAULT_KIT_MESH_BUDGET_BYTES = 48 * 1024 * 1024;
/** Coarsest camera zoom at which pack-building kit tiles draw (`TreeSubsystem` pattern). */
export const KIT_MINIMUM_ZOOM = 14.5;
/** Camera zoom at which pack-building kit tiles reach 100% instance density. */
export const KIT_FULL_DENSITY_ZOOM = 16.5;
/** Maximum distance from the camera eye (in metres) for drawing pack-building kit tiles/instances. */
export const KIT_MAX_DRAW_DISTANCE_METRES = 600.0;

const SLOT_FLOATS = ENDURE_KIT_TILE_SLOT_BYTES / 4;

/**
 * Computes how many instances of a module slice draw at `zoom`, using the same
 * priority-prefix thinning as `TreeSubsystem` (`treeInstanceRanges`).
 */
export function computeKitTileDrawCount(instanceCount: number, zoom: number): number {
  if (instanceCount <= 0 || zoom < KIT_MINIMUM_ZOOM) return 0;
  const share = Math.min(1, 2 ** (zoom - KIT_FULL_DENSITY_ZOOM));
  const ranges = treeInstanceRanges(instanceCount, [], quartersAll, share);
  let total = 0;
  for (const [start, end] of ranges) total += end - start;
  return total;
}

/**
 * Returns whether any point of a kit tile's local Z-up metre AABB lies within
 * `maxMeters` of the camera eye (`KIT_MAX_DRAW_DISTANCE_METRES = 600 m`).
 */
export function kitTileAabbWithinDistance(
  originX: number,
  originY: number,
  originZ: number,
  unitsPerMeter: number,
  aabbMin: readonly [number, number, number],
  aabbMax: readonly [number, number, number],
  camX: number,
  camY: number,
  camZ: number,
  metersPerUnit: number,
  maxMeters: number = KIT_MAX_DRAW_DISTANCE_METRES,
  zScale: number = unitsPerMeter,
): boolean {
  const minX = originX + aabbMin[0] * unitsPerMeter;
  const minY = originY + aabbMin[1] * unitsPerMeter;
  const minZ = originZ + aabbMin[2] * zScale;
  const maxX = originX + aabbMax[0] * unitsPerMeter;
  const maxY = originY + aabbMax[1] * unitsPerMeter;
  const maxZ = originZ + aabbMax[2] * zScale;
  const cx = Math.min(Math.max(camX, minX), maxX);
  const cy = Math.min(Math.max(camY, minY), maxY);
  const cz = Math.min(Math.max(camZ, minZ), maxZ);
  const distWorld = Math.hypot(cx - camX, cy - camY, cz - camZ);
  return distWorld * metersPerUnit <= maxMeters;
}

/** Parsed `.immkit` v1 module table entry returned by `model_wasm`. */
interface ImmKitV1Entry {
  readonly id: string;
  readonly vertexOffset: number;
  readonly vertexCount: number;
  readonly stdIndexOffset: number;
  readonly stdIndexCount: number;
  readonly nightIndexOffset: number;
  readonly nightIndexCount: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
}

interface StoredImmKitV1Pack {
  readonly bytes: Uint8Array;
  readonly modulesById: ReadonlyMap<string, ImmKitV1Entry>;
}

export interface StoredKitPalette {
  readonly paletteId: string;
  readonly source: EndureTextureSource;
  readonly revision: number;
}

export interface PendingKitModuleUpload {
  readonly vertexBytes: Uint8Array;
  readonly stdIndexBytes: Uint8Array;
  readonly nightIndexBytes: Uint8Array;
}

export interface StoredKitModule {
  readonly moduleKey: string;
  readonly paletteId: string;
  readonly vertexCount: number;
  readonly stdIndexCount: number;
  readonly nightIndexCount: number;
  readonly gpuBytes: number;
  readonly revision: number;
  /** Cleared immediately once uploaded to GPU so IMKT v2 holds 0 CPU bytes. */
  pendingUpload: PendingKitModuleUpload | null;
  lastUsedTick: number;
  lastDrawnFrame: number;
}

export interface StoredKitTile {
  readonly tileKey: string;
  readonly tile: Tile;
  readonly tileLat: number;
  readonly tileLng: number;
  readonly instances: Float32Array;
  readonly instanceCount: number;
  readonly ranges: readonly EndureKitTileRange[];
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly buildingSpans: readonly EndureBuildingPickSpan[];
  readonly revision: number;
  /** Cached per-span ground lifts in metres from `resolveEndureGroundRelief` (matches `kitReliefWorldLiftZ`). */
  spanLiftsM: Float32Array | null;
  spanLiftsTerrainId: number;
  spanLiftsTerrainRevision: number;
  spanLiftsOriginX: number;
  spanLiftsOriginY: number;
  spanLiftsScale: number;
}

/**
 * Computes and caches per-span terrain lifts (in metres) for `tile.buildingSpans`
 * against the exact `GroundRelief` displacement terrain that lifts the kit draw
 * (`kitReliefWorldLiftZ` in `endure-kit-tiles.wgsl`). Reuses the cached buffer
 * while `(terrain.id, terrain.revision, originX, originY, scale)` is unchanged.
 */
export function resolveKitTileSpanLiftsM(
  tile: StoredKitTile,
  ground: GroundRelief | undefined,
): Float32Array | null {
  const spans = tile.buildingSpans;
  if (ground === undefined || spans.length === 0) return null;
  if (
    tile.spanLiftsM !== null &&
    tile.spanLiftsM.length === spans.length &&
    tile.spanLiftsTerrainId === ground.terrain.id &&
    tile.spanLiftsTerrainRevision === ground.terrain.revision &&
    tile.spanLiftsOriginX === ground.originX &&
    tile.spanLiftsOriginY === ground.originY &&
    tile.spanLiftsScale === ground.scale
  ) {
    return tile.spanLiftsM;
  }
  const sizeM = tileSizeMetres(tile.tile);
  const invSize = sizeM > 0 ? 1 / sizeM : 0;
  const lifts = new Float32Array(spans.length);
  for (let i = 0; i < spans.length; i++) {
    const span = spans[i]!;
    const cx = (span.minX + span.maxX) * 0.5;
    const cy = (span.minY + span.maxY) * 0.5;
    const u = Math.min(Math.max(cx * invSize, 0), 1);
    const v = Math.min(Math.max(1 - cy * invSize, 0), 1);
    lifts[i] = ground.metresAtTileUV(u, v);
  }
  tile.spanLiftsM = lifts;
  tile.spanLiftsTerrainId = ground.terrain.id;
  tile.spanLiftsTerrainRevision = ground.terrain.revision;
  tile.spanLiftsOriginX = ground.originX;
  tile.spanLiftsOriginY = ground.originY;
  tile.spanLiftsScale = ground.scale;
  return lifts;
}

/** Optional live GPU sink attached by `EndureWorldSubsystem` for immediate upload & eviction. */
export interface KitTileGpuSink {
  uploadModuleDirect(module: StoredKitModule): void;
  evictModule(moduleKey: string): void;
}

function align4(bytes: number): number {
  return Math.max(4, (bytes + 3) & ~3);
}

function computeInstanceAabb(
  instances: Float32Array,
  buildingSpans?: readonly EndureBuildingPickSpan[],
): {
  readonly aabbMin: [number, number, number];
  readonly aabbMax: [number, number, number];
} {
  const count = Math.floor(instances.length / ENDURE_KIT_TILE_INSTANCE_FLOATS);
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const base = i * ENDURE_KIT_TILE_INSTANCE_FLOATS;
    const tx = instances[base + 3]!;
    const ty = instances[base + 7]!;
    const tz = instances[base + 11]!;
    if (tx < minX) minX = tx;
    if (ty < minY) minY = ty;
    if (tz < minZ) minZ = tz;
    if (tx > maxX) maxX = tx;
    if (ty > maxY) maxY = ty;
    if (tz > maxZ) maxZ = tz;
  }
  // Inflate slightly by typical kit module half-extent (24m) so border modules aren't clipped early.
  if (Number.isFinite(minX)) {
    const pad = 24;
    minX -= pad;
    minY -= pad;
    minZ -= pad;
    maxX += pad;
    maxY += pad;
    maxZ += pad;
  }
  if (buildingSpans !== undefined) {
    for (const span of buildingSpans) {
      if (span.minX < minX) minX = span.minX;
      if (span.minY < minY) minY = span.minY;
      if (span.minZ < minZ) minZ = span.minZ;
      if (span.maxX > maxX) maxX = span.maxX;
      if (span.maxY > maxY) maxY = span.maxY;
      if (span.maxZ > maxZ) maxZ = span.maxZ;
    }
  }
  if (!Number.isFinite(minX)) {
    return { aabbMin: [0, 0, 0], aabbMax: [0, 0, 0] };
  }
  return {
    aabbMin: [minX, minY, minZ],
    aabbMax: [maxX, maxY, maxZ],
  };
}

/**
 * Controller-side pack-building kit state: palettes, modules, IMKT v1/v2
 * parsing, per-tile instance tables, explicit module refcounts, and
 * refcounted + drawn-this-frame Cesium-style LRU eviction.
 */
export class EndureKitTileState {
  private readonly palettesMap = new Map<string, StoredKitPalette>();
  private readonly modulesMap = new Map<string, StoredKitModule>();
  private readonly tilesMap = new Map<string, StoredKitTile>();
  private readonly moduleRefcounts = new Map<string, number>();
  private readonly immkitV1Packs = new Map<string, StoredImmKitV1Pack>();

  private budgetBytes = DEFAULT_KIT_MESH_BUDGET_BYTES;
  private revisionCounter = 0;
  private lruTick = 0;
  private evictionsTotal = 0;
  private currentFrame = 0;
  private gpuSink: KitTileGpuSink | null = null;

  attachGpuSink(sink: KitTileGpuSink | null): void {
    this.gpuSink = sink;
    if (sink !== null) {
      for (const mod of this.modulesMap.values()) {
        if (mod.pendingUpload !== null) {
          sink.uploadModuleDirect(mod);
          mod.pendingUpload = null;
        }
      }
    }
  }

  get palettes(): ReadonlyMap<string, StoredKitPalette> {
    return this.palettesMap;
  }

  get modules(): ReadonlyMap<string, StoredKitModule> {
    return this.modulesMap;
  }

  get tiles(): ReadonlyMap<string, StoredKitTile> {
    return this.tilesMap;
  }

  get kitMeshBudgetBytes(): number {
    return this.budgetBytes;
  }

  get kitModuleEvictionsTotal(): number {
    return this.evictionsTotal;
  }

  get kitCpuPackBytes(): number {
    let total = 0;
    for (const pack of this.immkitV1Packs.values()) {
      total += pack.bytes.byteLength;
    }
    return total;
  }

  get kitModuleRefcountedCount(): number {
    let count = 0;
    for (const ref of this.moduleRefcounts.values()) {
      if (ref > 0) count += 1;
    }
    return count;
  }

  get totalKitModuleBytes(): number {
    let total = 0;
    for (const mod of this.modulesMap.values()) total += mod.gpuBytes;
    return total;
  }

  get totalKitInstanceCount(): number {
    let total = 0;
    for (const tile of this.tilesMap.values()) total += tile.instanceCount;
    return total;
  }

  get totalKitTileInstanceBytes(): number {
    let total = 0;
    for (const tile of this.tilesMap.values()) {
      total += tile.instanceCount * ENDURE_KIT_TILE_INSTANCE_STRIDE;
    }
    return total;
  }

  getRefcount(moduleKey: string): number {
    return this.moduleRefcounts.get(moduleKey) ?? 0;
  }

  setKitPalette(paletteId: string, texture: EndureTextureSource): boolean {
    if (!paletteId) return false;
    this.palettesMap.set(paletteId, {
      paletteId,
      source: texture,
      revision: ++this.revisionCounter,
    });
    return true;
  }

  registerKitModule(moduleKey: string, paletteId: string, mesh: EndureKitModuleMesh): boolean {
    if (!moduleKey || !paletteId) return false;
    const vertexCount = Math.floor(mesh.vertices.length / ENDURE_KIT_TILE_VERTEX_FLOATS);
    const stdIndexCount = mesh.stdIndices.length;
    const nightIndices = mesh.nightIndices ?? new Uint32Array(0);
    const nightIndexCount = nightIndices.length;
    if (vertexCount <= 0 || (stdIndexCount === 0 && nightIndexCount === 0)) return false;
    if (stdIndexCount % 3 !== 0 || nightIndexCount % 3 !== 0) return false;

    const vertexBytes = new Uint8Array(mesh.vertices.buffer, mesh.vertices.byteOffset, vertexCount * ENDURE_KIT_TILE_VERTEX_STRIDE).slice();
    const stdIndexBytes = new Uint8Array(mesh.stdIndices.buffer, mesh.stdIndices.byteOffset, stdIndexCount * 4).slice();
    const nightIndexBytes = new Uint8Array(nightIndices.buffer, nightIndices.byteOffset, nightIndexCount * 4).slice();

    return this.installModuleRaw(moduleKey, paletteId, vertexCount, stdIndexCount, nightIndexCount, vertexBytes, stdIndexBytes, nightIndexBytes);
  }

  parseImmKitV2Header(bytes: Uint8Array): ImmKitV2Header {
    return JSON.parse(parseImmKitV2HeaderJson(bytes)) as ImmKitV2Header;
  }

  parseImmKitV2Directory(bytes: Uint8Array): ImmKitV2Directory {
    return JSON.parse(parseImmKitV2DirectoryJson(bytes)) as ImmKitV2Directory;
  }

  /**
   * Decodes one `.immkit` v2 chunk via `model_wasm`, uploads directly to GPU
   * when attached, and drops the CPU payload immediately (`kitCpuPackBytes === 0`).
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
    if (!moduleKey || !paletteId || vertexCount <= 0) return false;
    let decoded: Uint8Array;
    try {
      decoded = decodeImmKitV2Chunk(vertexCount, stdIndexCount, nightIndexCount, codec, chunkBytes);
    } catch {
      return false;
    }
    const vBytes = vertexCount * ENDURE_KIT_TILE_VERTEX_STRIDE;
    const sBytes = stdIndexCount * 4;
    const nBytes = nightIndexCount * 4;
    const vertexBytes = decoded.subarray(0, vBytes);
    const stdIndexBytes = decoded.subarray(vBytes, vBytes + sBytes);
    const nightIndexBytes = decoded.subarray(vBytes + sBytes, vBytes + sBytes + nBytes);
    return this.installModuleRaw(moduleKey, paletteId, vertexCount, stdIndexCount, nightIndexCount, vertexBytes, stdIndexBytes, nightIndexBytes);
  }

  loadKitPackImmKit(packName: string, bytes: Uint8Array): number {
    if (!packName || bytes.byteLength === 0) return 0;
    const parsed = JSON.parse(parseImmKitV1Json(bytes)) as { readonly modules: readonly ImmKitV1Entry[] };
    const modulesById = new Map<string, ImmKitV1Entry>();
    for (const entry of parsed.modules) {
      modulesById.set(entry.id, entry);
    }
    this.immkitV1Packs.set(packName, { bytes, modulesById });
    return parsed.modules.length;
  }

  hasKitPackImmKit(packName: string): boolean {
    return this.immkitV1Packs.has(packName);
  }

  registerKitModuleFromImmKit(packName: string, moduleId: string, moduleKey: string, paletteId?: string): boolean {
    const pack = this.immkitV1Packs.get(packName);
    if (pack === undefined) return false;
    const entry = pack.modulesById.get(moduleId);
    if (entry === undefined) return false;
    const resolvedPalette = paletteId ?? packName;
    const vStart = entry.vertexOffset;
    const vLen = entry.vertexCount * ENDURE_KIT_TILE_VERTEX_STRIDE;
    const sStart = entry.stdIndexOffset;
    const sLen = entry.stdIndexCount * 4;
    const nStart = entry.nightIndexOffset;
    const nLen = entry.nightIndexCount * 4;
    const vertexBytes = pack.bytes.subarray(vStart, vStart + vLen);
    const stdIndexBytes = sLen > 0 ? pack.bytes.subarray(sStart, sStart + sLen) : new Uint8Array(0);
    const nightIndexBytes = nLen > 0 ? pack.bytes.subarray(nStart, nStart + nLen) : new Uint8Array(0);
    return this.installModuleRaw(
      moduleKey,
      resolvedPalette,
      entry.vertexCount,
      entry.stdIndexCount,
      entry.nightIndexCount,
      vertexBytes,
      stdIndexBytes,
      nightIndexBytes,
    );
  }

  unloadKitPackImmKit(packName: string): void {
    this.immkitV1Packs.delete(packName);
  }

  setKitMeshBudgetBytes(budgetBytes: number): void {
    this.budgetBytes = Math.max(0, Math.trunc(Number.isFinite(budgetBytes) ? budgetBytes : DEFAULT_KIT_MESH_BUDGET_BYTES));
    this.evictOverBudget();
  }

  hasKitModule(moduleKey: string): boolean {
    const mod = this.modulesMap.get(moduleKey);
    if (mod === undefined) return false;
    mod.lastUsedTick = ++this.lruTick;
    return true;
  }

  upsertKitTileInstances(tileKey: string, input: EndureKitTileInstancesInput): void {
    const prev = this.tilesMap.get(tileKey);
    if (prev !== undefined) {
      this.adjustTileRefcounts(prev.ranges, -1);
    }
    const instanceCount = Math.floor(input.instances.length / ENDURE_KIT_TILE_INSTANCE_FLOATS);
    if (instanceCount <= 0 || input.ranges.length === 0) {
      this.tilesMap.delete(tileKey);
      this.evictOverBudget();
      return;
    }
    const sanitizedRanges: EndureKitTileRange[] = [];
    for (const r of input.ranges) {
      if (!r.moduleKey || r.instanceCount <= 0 || r.firstInstance < 0) continue;
      if (r.firstInstance + r.instanceCount > instanceCount) continue;
      sanitizedRanges.push({
        moduleKey: r.moduleKey,
        firstInstance: r.firstInstance,
        instanceCount: r.instanceCount,
      });
    }
    if (sanitizedRanges.length === 0) {
      this.tilesMap.delete(tileKey);
      this.evictOverBudget();
      return;
    }
    const computed =
      input.aabbMin !== undefined && input.aabbMax !== undefined
        ? { aabbMin: input.aabbMin, aabbMax: input.aabbMax }
        : computeInstanceAabb(input.instances, input.buildingSpans);
    const tile: Tile =
      input.z !== undefined && input.x !== undefined && input.y !== undefined
        ? { z: input.z, x: input.x, y: input.y }
        : parseSlippyTileKey(tileKey) ?? tileFromGeo(input.tileLng, input.tileLat, 15);
    this.tilesMap.set(tileKey, {
      tileKey,
      tile,
      tileLat: input.tileLat,
      tileLng: input.tileLng,
      instances: input.instances,
      instanceCount,
      ranges: sanitizedRanges,
      aabbMin: computed.aabbMin,
      aabbMax: computed.aabbMax,
      buildingSpans: input.buildingSpans ?? [],
      revision: ++this.revisionCounter,
      spanLiftsM: null,
      spanLiftsTerrainId: -1,
      spanLiftsTerrainRevision: -1,
      spanLiftsOriginX: Number.NaN,
      spanLiftsOriginY: Number.NaN,
      spanLiftsScale: Number.NaN,
    });
    this.adjustTileRefcounts(sanitizedRanges, +1);
    for (const r of sanitizedRanges) {
      const mod = this.modulesMap.get(r.moduleKey);
      if (mod !== undefined) mod.lastUsedTick = ++this.lruTick;
    }
    this.evictOverBudget();
  }

  removeKitTileInstances(tileKey: string): void {
    const prev = this.tilesMap.get(tileKey);
    if (prev === undefined) return;
    this.tilesMap.delete(tileKey);
    this.adjustTileRefcounts(prev.ranges, -1);
    this.evictOverBudget();
  }

  clearKitTileInstances(): void {
    if (this.tilesMap.size === 0) return;
    this.tilesMap.clear();
    this.moduleRefcounts.clear();
    this.evictOverBudget();
  }

  /** Releases all retained palettes, modules, tiles, refcounts, and v1 pack byte buffers. */
  destroy(): void {
    this.gpuSink = null;
    this.palettesMap.clear();
    this.modulesMap.clear();
    this.tilesMap.clear();
    this.moduleRefcounts.clear();
    this.immkitV1Packs.clear();
  }

  /** Marks `frameId` as current and touches modules drawn this frame so they cannot be evicted mid-frame. */
  beginFrame(frameId: number): void {
    this.currentFrame = frameId;
  }

  markModuleDrawn(moduleKey: string, frameId: number): void {
    const mod = this.modulesMap.get(moduleKey);
    if (mod === undefined) return;
    mod.lastDrawnFrame = frameId;
    mod.lastUsedTick = ++this.lruTick;
  }

  /**
   * Evicts oldest unreferenced (`refcount === 0`) and not-drawn-this-frame
   * (`lastDrawnFrame !== currentFrame`) kit modules when total resident GPU
   * module bytes exceed `budgetBytes`. Optional `protectKey` prevents a newly
   * installed `refcount === 0` module from being self-evicted.
   */
  evictOverBudget(protectKey?: string): number {
    let totalBytes = this.totalKitModuleBytes;
    if (totalBytes <= this.budgetBytes) return 0;

    const candidates: StoredKitModule[] = [];
    for (const mod of this.modulesMap.values()) {
      if (protectKey !== undefined && mod.moduleKey === protectKey) continue;
      if ((this.moduleRefcounts.get(mod.moduleKey) ?? 0) > 0) continue;
      if (this.currentFrame > 0 && mod.lastDrawnFrame === this.currentFrame) continue;
      candidates.push(mod);
    }
    candidates.sort((a, b) => a.lastUsedTick - b.lastUsedTick);

    let evicted = 0;
    for (const mod of candidates) {
      if (totalBytes <= this.budgetBytes) break;
      totalBytes -= mod.gpuBytes;
      this.modulesMap.delete(mod.moduleKey);
      this.gpuSink?.evictModule(mod.moduleKey);
      this.evictionsTotal += 1;
      evicted += 1;
    }
    return evicted;
  }

  private installModuleRaw(
    moduleKey: string,
    paletteId: string,
    vertexCount: number,
    stdIndexCount: number,
    nightIndexCount: number,
    vertexBytes: Uint8Array,
    stdIndexBytes: Uint8Array,
    nightIndexBytes: Uint8Array,
  ): boolean {
    const gpuBytes =
      align4(vertexBytes.byteLength) +
      (stdIndexCount > 0 ? align4(stdIndexBytes.byteLength) : 0) +
      (nightIndexCount > 0 ? align4(nightIndexBytes.byteLength) : 0);

    const mod: StoredKitModule = {
      moduleKey,
      paletteId,
      vertexCount,
      stdIndexCount,
      nightIndexCount,
      gpuBytes,
      revision: ++this.revisionCounter,
      pendingUpload: {
        vertexBytes,
        stdIndexBytes,
        nightIndexBytes,
      },
      lastUsedTick: ++this.lruTick,
      lastDrawnFrame: 0,
    };

    if (this.gpuSink !== null) {
      this.gpuSink.uploadModuleDirect(mod);
      // Immediately drop CPU bytes once uploaded to GPU!
      mod.pendingUpload = null;
    }

    this.modulesMap.set(moduleKey, mod);
    this.evictOverBudget(moduleKey);
    return true;
  }

  private adjustTileRefcounts(ranges: readonly EndureKitTileRange[], delta: 1 | -1): void {
    const seen = new Set<string>();
    for (const r of ranges) {
      if (seen.has(r.moduleKey)) continue;
      seen.add(r.moduleKey);
      const next = (this.moduleRefcounts.get(r.moduleKey) ?? 0) + delta;
      if (next <= 0) {
        this.moduleRefcounts.delete(r.moduleKey);
      } else {
        this.moduleRefcounts.set(r.moduleKey, next);
      }
    }
  }
}

interface GpuKitPalette {
  readonly paletteId: string;
  readonly revision: number;
  readonly texture: GPUTexture;
  readonly bindGroup: GPUBindGroup;
  readonly gpuBytes: number;
}

interface GpuKitModule {
  readonly moduleKey: string;
  readonly paletteId: string;
  readonly revision: number;
  readonly vertexBuffer: GPUBuffer;
  readonly stdIndexBuffer: GPUBuffer | null;
  readonly stdIndexCount: number;
  readonly nightIndexBuffer: GPUBuffer | null;
  readonly nightIndexCount: number;
  readonly gpuBytes: number;
}

interface GpuKitTile {
  readonly tileKey: string;
  readonly tile: Tile;
  readonly revision: number;
  readonly tileLat: number;
  readonly tileLng: number;
  readonly instanceBuffer: GPUBuffer;
  readonly reliefUniformBuffer: GPUBuffer;
  reliefGroup: GPUBindGroup | null;
  reliefTextureId: number;
  readonly instanceCount: number;
  readonly ranges: readonly EndureKitTileRange[];
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  readonly gpuBytes: number;
}

interface ScheduledKitRange {
  readonly mod: GpuKitModule;
  readonly paletteGroup: GPUBindGroup;
  readonly firstInstance: number;
  readonly drawCount: number;
}

interface ScheduledKitTile {
  readonly tile: GpuKitTile;
  readonly slotIndex: number;
  readonly reliefGroup: GPUBindGroup;
  readonly draws: readonly ScheduledKitRange[];
}

/**
 * GPU renderer for tree-pattern pack-building kit tiles (`endure-kit-tiles.wgsl`),
 * modeled directly on `TreeSubsystem` (dynamic-offset tile uniform buffer +
 * slot-1 instance-stepped buffer + priority thinning + 600 m AABB cull).
 */
export class EndureKitTileRenderer implements KitTileGpuSink {
  private readonly gpuPalettes = new Map<string, GpuKitPalette>();
  private readonly gpuModules = new Map<string, GpuKitModule>();
  private readonly gpuTiles = new Map<string, GpuKitTile>();
  private tileStaging = new Float32Array(SLOT_FLOATS * 16);
  private readonly reliefStaging = new Float32Array(ENDURE_RELIEF_UNIFORM_BYTES / 4);
  private tileUniformBuffer: GPUBuffer;
  private tileUniformGroup: GPUBindGroup;
  private tileUniformBytes = 0;
  private scheduled: ScheduledKitTile[] = [];
  private drawnInstancesLastFrame = 0;
  private destroyed = false;

  constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: EndurePipelines,
    private readonly state: EndureKitTileState,
    private readonly defaultWhiteGroup: GPUBindGroup,
    private readonly fallbackReliefGroup: GPUBindGroup,
    private readonly fallbackReliefView: GPUTextureView,
    private readonly reliefSampler: GPUSampler,
    private readonly uploadSrgbPalette: (label: string, source: EndureTextureSource) => { readonly texture: GPUTexture; readonly bytes: number },
    private readonly onTextureDestroy: (texture: GPUTexture) => void = () => undefined,
  ) {
    [this.tileUniformBuffer, this.tileUniformGroup] = this.makeTileUniformBuffer(16);
    this.state.attachGpuSink(this);
  }

  get hasScheduledDraws(): boolean {
    return this.scheduled.length > 0;
  }

  get kitDrawnInstancesLastFrame(): number {
    return this.drawnInstancesLastFrame;
  }

  get kitPaletteBytes(): number {
    let total = 0;
    for (const p of this.gpuPalettes.values()) total += p.gpuBytes;
    return total;
  }

  get kitPaletteCount(): number {
    return this.gpuPalettes.size;
  }

  get kitModuleBytes(): number {
    let total = 0;
    for (const m of this.gpuModules.values()) total += m.gpuBytes;
    return total;
  }

  get kitModuleCount(): number {
    return this.gpuModules.size;
  }

  get kitTileInstanceBytes(): number {
    let total = 0;
    for (const t of this.gpuTiles.values()) total += t.gpuBytes;
    return total;
  }

  get kitTileCount(): number {
    return this.gpuTiles.size;
  }

  get kitInstanceCount(): number {
    let total = 0;
    for (const t of this.gpuTiles.values()) total += t.instanceCount;
    return total;
  }

  get tileUniformBufferBytes(): number {
    return this.destroyed ? 0 : this.tileUniformBytes;
  }

  getGpuResourceCounts(): { readonly bufferCount: number; readonly textureCount: number; readonly tileCount: number } {
    if (this.destroyed) return { bufferCount: 0, textureCount: 0, tileCount: 0 };
    let bufferCount = 1; // tileUniformBuffer
    for (const m of this.gpuModules.values()) {
      bufferCount += 1 + (m.stdIndexBuffer !== null ? 1 : 0) + (m.nightIndexBuffer !== null ? 1 : 0);
    }
    bufferCount += this.gpuTiles.size * 2; // instanceBuffer + reliefUniformBuffer
    return { bufferCount, textureCount: this.gpuPalettes.size, tileCount: this.gpuTiles.size };
  }

  uploadModuleDirect(mod: StoredKitModule): void {
    const upload = mod.pendingUpload;
    if (upload === null) return;
    const prev = this.gpuModules.get(mod.moduleKey);
    if (prev !== undefined) destroyGpuKitModule(prev);

    const vertexBuffer = createBytesBuffer(this.device, `endure kit vb ${mod.moduleKey}`, upload.vertexBytes, GPUBufferUsage.VERTEX);
    const stdIndexBuffer =
      mod.stdIndexCount > 0 ? createBytesBuffer(this.device, `endure kit std ib ${mod.moduleKey}`, upload.stdIndexBytes, GPUBufferUsage.INDEX) : null;
    const nightIndexBuffer =
      mod.nightIndexCount > 0 ? createBytesBuffer(this.device, `endure kit night ib ${mod.moduleKey}`, upload.nightIndexBytes, GPUBufferUsage.INDEX) : null;

    const gpuBytes = vertexBuffer.size + (stdIndexBuffer?.size ?? 0) + (nightIndexBuffer?.size ?? 0);
    this.gpuModules.set(mod.moduleKey, {
      moduleKey: mod.moduleKey,
      paletteId: mod.paletteId,
      revision: mod.revision,
      vertexBuffer,
      stdIndexBuffer,
      stdIndexCount: mod.stdIndexCount,
      nightIndexBuffer,
      nightIndexCount: mod.nightIndexCount,
      gpuBytes,
    });
  }

  evictModule(moduleKey: string): void {
    const existing = this.gpuModules.get(moduleKey);
    if (existing === undefined) return;
    destroyGpuKitModule(existing);
    this.gpuModules.delete(moduleKey);
  }

  /** Syncs palettes, modules, and tiles, then plans visible draws for this frame. */
  update(
    frameId: number,
    planningZoom: number,
    pan: readonly [number, number],
    renderMapSize: number,
    camEye: readonly [number, number, number],
    metersPerUnit: number,
    relief: GroundReliefFrame | undefined,
    groundPlacements: readonly PlaceTile<ResidentTile>[] | undefined,
    tileZoomLevel: number,
  ): boolean {
    this.state.beginFrame(frameId);
    this.syncPalettes();
    this.syncModules();
    const tilesChanged = this.syncTiles();

    this.scheduled = [];
    this.drawnInstancesLastFrame = 0;
    if (planningZoom < KIT_MINIMUM_ZOOM || this.gpuTiles.size === 0) {
      this.state.evictOverBudget();
      return tilesChanged;
    }

    const activeTiles: {
      readonly tile: GpuKitTile;
      readonly originX: number;
      readonly originY: number;
      readonly unitsPerMeter: number;
      readonly reliefGroup: GPUBindGroup;
      readonly draws: ScheduledKitRange[];
    }[] = [];

    for (const tile of this.gpuTiles.values()) {
      const { x, y, unitsPerMeter } = geoToFlatWorld(tile.tileLng, tile.tileLat, pan, renderMapSize);
      const ground = resolveEndureGroundRelief(tile.tile, groundPlacements, relief, tileZoomLevel);
      let aabbLiftWorldZ = 0;
      let reliefGroup = this.fallbackReliefGroup;
      if (ground !== undefined && relief !== undefined && relief.isActive) {
        const storedTile = this.state.tiles.get(tile.tileKey);
        if (storedTile !== undefined) {
          resolveKitTileSpanLiftsM(storedTile, ground);
        }
        const sizeM = tileSizeMetres(tile.tile);
        aabbLiftWorldZ = reliefLiftWorldZ(relief, ground.metresAtTileUV(0.5, 0.5));
        this.reliefStaging[0] = ground.originX;
        this.reliefStaging[1] = ground.originY;
        this.reliefStaging[2] = ground.scale;
        this.reliefStaging[3] = sizeM;
        this.reliefStaging[4] = relief.worldUnitsPerMetre;
        this.reliefStaging[5] = relief.datumMetres;
        this.reliefStaging[6] = relief.strength;
        this.reliefStaging[7] = 0;
        this.device.queue.writeBuffer(tile.reliefUniformBuffer, 0, this.reliefStaging);
        const texId = ground.terrain.texture.id;
        if (tile.reliefGroup === null || tile.reliefTextureId !== texId) {
          const view = (ground.terrain.texture as GpuReliefTexture).view ?? this.fallbackReliefView;
          tile.reliefGroup = this.device.createBindGroup({
            label: `endure kit relief ${tile.tileKey}`,
            layout: this.pipelines.reliefSubrectLayout,
            entries: [
              { binding: 0, resource: { buffer: tile.reliefUniformBuffer } },
              { binding: 1, resource: view },
              { binding: 2, resource: this.reliefSampler },
            ],
          });
          tile.reliefTextureId = texId;
        }
        reliefGroup = tile.reliefGroup;
      }

      if (
        !kitTileAabbWithinDistance(
          x,
          y,
          aabbLiftWorldZ,
          unitsPerMeter,
          tile.aabbMin,
          tile.aabbMax,
          camEye[0],
          camEye[1],
          camEye[2],
          metersPerUnit,
          KIT_MAX_DRAW_DISTANCE_METRES,
          unitsPerMeter,
        )
      ) {
        continue;
      }

      const draws: ScheduledKitRange[] = [];
      for (const range of tile.ranges) {
        const mod = this.gpuModules.get(range.moduleKey);
        if (mod === undefined) continue;
        const drawCount = computeKitTileDrawCount(range.instanceCount, planningZoom);
        if (drawCount <= 0) continue;
        const palette = this.gpuPalettes.get(mod.paletteId);
        draws.push({
          mod,
          paletteGroup: palette?.bindGroup ?? this.defaultWhiteGroup,
          firstInstance: range.firstInstance,
          drawCount,
        });
        this.state.markModuleDrawn(range.moduleKey, frameId);
        this.drawnInstancesLastFrame += drawCount;
      }
      if (draws.length > 0) {
        activeTiles.push({ tile, originX: x, originY: y, unitsPerMeter, reliefGroup, draws });
      }
    }

    if (activeTiles.length > 0) {
      if (activeTiles.length * SLOT_FLOATS > this.tileStaging.length) {
        const slots = 2 ** Math.ceil(Math.log2(activeTiles.length));
        this.tileUniformBuffer.destroy();
        [this.tileUniformBuffer, this.tileUniformGroup] = this.makeTileUniformBuffer(slots);
        this.tileStaging = new Float32Array(slots * SLOT_FLOATS);
      }
      for (let slot = 0; slot < activeTiles.length; slot++) {
        const item = activeTiles[slot]!;
        const slice = this.tileStaging.subarray(slot * SLOT_FLOATS, slot * SLOT_FLOATS + 20);
        writeTileModelUniform(
          slice,
          item.originX,
          item.originY,
          0,
          item.unitsPerMeter,
          item.originX,
          item.originY,
          0,
          item.unitsPerMeter,
          item.unitsPerMeter,
        );
        this.scheduled.push({ tile: item.tile, slotIndex: slot, reliefGroup: item.reliefGroup, draws: item.draws });
      }
      this.device.queue.writeBuffer(this.tileUniformBuffer, 0, this.tileStaging, 0, activeTiles.length * SLOT_FLOATS);
    }

    this.state.evictOverBudget();
    return tilesChanged;
  }

  encodeWorld(pass: GPURenderPassEncoder, frameGroup: GPUBindGroup, isReflection = false): void {
    if (this.scheduled.length === 0) return;
    const p = this.pipelines.pipelines;
    if (p === undefined) return;
    if (!isReflection) pass.setStencilReference(TileSourceStencilPriority.surfaceMaskBit);

    // Pass 1: standard lit submeshes (`kForceNightLit = false`)
    pass.setPipeline(isReflection ? p.kitTileStdRefl : p.kitTileStd);
    pass.setBindGroup(0, frameGroup);
    for (const item of this.scheduled) {
      pass.setBindGroup(1, this.tileUniformGroup, [item.slotIndex * ENDURE_KIT_TILE_SLOT_BYTES]);
      pass.setBindGroup(3, item.reliefGroup);
      pass.setVertexBuffer(1, item.tile.instanceBuffer);
      for (const d of item.draws) {
        if (d.mod.stdIndexBuffer === null || d.mod.stdIndexCount === 0) continue;
        pass.setBindGroup(2, d.paletteGroup);
        pass.setVertexBuffer(0, d.mod.vertexBuffer);
        pass.setIndexBuffer(d.mod.stdIndexBuffer, "uint32");
        pass.drawIndexed(d.mod.stdIndexCount, d.drawCount, 0, 0, d.firstInstance);
      }
    }

    // Pass 2: night-lit window submeshes (`kForceNightLit = true`)
    let hasNight = false;
    for (const item of this.scheduled) {
      for (const d of item.draws) {
        if (d.mod.nightIndexBuffer !== null && d.mod.nightIndexCount > 0) {
          hasNight = true;
          break;
        }
      }
      if (hasNight) break;
    }
    if (!hasNight) return;

    pass.setPipeline(isReflection ? p.kitTileNightRefl : p.kitTileNight);
    pass.setBindGroup(0, frameGroup);
    for (const item of this.scheduled) {
      pass.setBindGroup(1, this.tileUniformGroup, [item.slotIndex * ENDURE_KIT_TILE_SLOT_BYTES]);
      pass.setBindGroup(3, item.reliefGroup);
      pass.setVertexBuffer(1, item.tile.instanceBuffer);
      for (const d of item.draws) {
        if (d.mod.nightIndexBuffer === null || d.mod.nightIndexCount === 0) continue;
        pass.setBindGroup(2, d.paletteGroup);
        pass.setVertexBuffer(0, d.mod.vertexBuffer);
        pass.setIndexBuffer(d.mod.nightIndexBuffer, "uint32");
        pass.drawIndexed(d.mod.nightIndexCount, d.drawCount, 0, 0, d.firstInstance);
      }
    }
  }

  encodeShadow(pass: GPURenderPassEncoder, shadowFrameGroup: GPUBindGroup): void {
    if (this.scheduled.length === 0) return;
    const p = this.pipelines.pipelines;
    if (p === undefined) return;
    pass.setPipeline(p.kitTileShadow);
    pass.setBindGroup(0, shadowFrameGroup);
    pass.setBindGroup(2, this.pipelines.emptyGroup);
    for (const item of this.scheduled) {
      pass.setBindGroup(1, this.tileUniformGroup, [item.slotIndex * ENDURE_KIT_TILE_SLOT_BYTES]);
      pass.setBindGroup(3, item.reliefGroup);
      pass.setVertexBuffer(1, item.tile.instanceBuffer);
      for (const d of item.draws) {
        pass.setVertexBuffer(0, d.mod.vertexBuffer);
        if (d.mod.stdIndexBuffer !== null && d.mod.stdIndexCount > 0) {
          pass.setIndexBuffer(d.mod.stdIndexBuffer, "uint32");
          pass.drawIndexed(d.mod.stdIndexCount, d.drawCount, 0, 0, d.firstInstance);
        }
        if (d.mod.nightIndexBuffer !== null && d.mod.nightIndexCount > 0) {
          pass.setIndexBuffer(d.mod.nightIndexBuffer, "uint32");
          pass.drawIndexed(d.mod.nightIndexCount, d.drawCount, 0, 0, d.firstInstance);
        }
      }
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.state.attachGpuSink(null);
    this.tileUniformBuffer.destroy();
    this.tileUniformBytes = 0;
    for (const p of this.gpuPalettes.values()) {
      this.onTextureDestroy(p.texture);
      p.texture.destroy();
    }
    this.gpuPalettes.clear();
    for (const m of this.gpuModules.values()) destroyGpuKitModule(m);
    this.gpuModules.clear();
    for (const t of this.gpuTiles.values()) {
      t.instanceBuffer.destroy();
      t.reliefUniformBuffer.destroy();
    }
    this.gpuTiles.clear();
    this.scheduled = [];
    this.drawnInstancesLastFrame = 0;
  }

  private syncPalettes(): void {
    const desired = this.state.palettes;
    for (const [id, existing] of this.gpuPalettes) {
      if (!desired.has(id)) {
        this.onTextureDestroy(existing.texture);
        existing.texture.destroy();
        this.gpuPalettes.delete(id);
      }
    }
    for (const [id, stored] of desired) {
      const existing = this.gpuPalettes.get(id);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (existing !== undefined) {
        this.onTextureDestroy(existing.texture);
        existing.texture.destroy();
      }
      const uploaded = this.uploadSrgbPalette(`endure kit palette ${id}`, stored.source);
      const bindGroup = this.device.createBindGroup({
        label: `endure kit palette ${id}`,
        layout: this.pipelines.kitTextureLayout,
        entries: [
          { binding: 0, resource: uploaded.texture.createView() },
          { binding: 1, resource: this.pipelines.nearestSampler },
        ],
      });
      this.gpuPalettes.set(id, {
        paletteId: id,
        revision: stored.revision,
        texture: uploaded.texture,
        bindGroup,
        gpuBytes: uploaded.bytes,
      });
    }
  }

  private syncModules(): void {
    const desired = this.state.modules;
    for (const [key, existing] of this.gpuModules) {
      if (!desired.has(key)) {
        destroyGpuKitModule(existing);
        this.gpuModules.delete(key);
      }
    }
    for (const stored of desired.values()) {
      if (stored.pendingUpload !== null) {
        this.uploadModuleDirect(stored);
        stored.pendingUpload = null;
      }
    }
  }

  private syncTiles(): boolean {
    const desired = this.state.tiles;
    let changed = false;
    for (const [key, existing] of this.gpuTiles) {
      if (!desired.has(key)) {
        existing.instanceBuffer.destroy();
        existing.reliefUniformBuffer.destroy();
        this.gpuTiles.delete(key);
        changed = true;
      }
    }
    for (const [key, stored] of desired) {
      const existing = this.gpuTiles.get(key);
      if (existing !== undefined && existing.revision === stored.revision) continue;
      if (existing !== undefined) {
        existing.instanceBuffer.destroy();
        existing.reliefUniformBuffer.destroy();
      }
      const rawBytes = new Uint8Array(
        stored.instances.buffer,
        stored.instances.byteOffset,
        stored.instanceCount * ENDURE_KIT_TILE_INSTANCE_STRIDE,
      );
      const instanceBuffer = createBytesBuffer(this.device, `endure kit tile ${key}`, rawBytes, GPUBufferUsage.VERTEX);
      const reliefUniformBuffer = this.device.createBuffer({
        label: `endure kit relief ${key}`,
        size: ENDURE_RELIEF_UNIFORM_BYTES,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      this.gpuTiles.set(key, {
        tileKey: key,
        tile: stored.tile,
        revision: stored.revision,
        tileLat: stored.tileLat,
        tileLng: stored.tileLng,
        instanceBuffer,
        reliefUniformBuffer,
        reliefGroup: null,
        reliefTextureId: -1,
        instanceCount: stored.instanceCount,
        ranges: stored.ranges,
        aabbMin: stored.aabbMin,
        aabbMax: stored.aabbMax,
        gpuBytes: instanceBuffer.size + reliefUniformBuffer.size,
      });
      changed = true;
    }
    return changed;
  }

  private makeTileUniformBuffer(slots: number): [GPUBuffer, GPUBindGroup] {
    const size = slots * ENDURE_KIT_TILE_SLOT_BYTES;
    const buffer = this.device.createBuffer({
      label: "endure kit tiles",
      size,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.tileUniformBytes = size;
    const group = this.device.createBindGroup({
      label: "endure kit tiles",
      layout: this.pipelines.kitTileLayout,
      entries: [{ binding: 0, resource: { buffer, size: 80 } }],
    });
    return [buffer, group];
  }
}

function createBytesBuffer(device: GPUDevice, label: string, data: Uint8Array, usage: GPUBufferUsageFlags): GPUBuffer {
  const size = align4(data.byteLength);
  const buffer = device.createBuffer({ label, size, usage: usage | GPUBufferUsage.COPY_DST });
  if (data.byteLength > 0) {
    device.queue.writeBuffer(buffer, 0, data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  }
  return buffer;
}

function destroyGpuKitModule(mod: GpuKitModule): void {
  mod.vertexBuffer.destroy();
  mod.stdIndexBuffer?.destroy();
  mod.nightIndexBuffer?.destroy();
}
