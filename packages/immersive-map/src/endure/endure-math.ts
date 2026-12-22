// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { mat4Invert } from "../math/mat4-invert.ts";
import type { Mat4 } from "../math/matrix.ts";
import type { Vec2, Vec3 } from "../math/vec.ts";
import {
  type ArchiveModelFootprint,
  footprintContainsMercatorXYZExpanded,
} from "../render/core/scene-model-frame-state.ts";
import type { EndureBuildingPickSpan } from "./endure-types.ts";
import type {
  EndureDrapedRoute,
  EndureInstanceCategory,
  EndureInstanceInput,
  EndureLightningBolt,
  EndureOverlayVolume,
} from "./endure-types.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Default distance culling limits in metres per instance category. */
export const ENDURE_DEFAULT_CULL_DISTANCE_METERS: Readonly<Record<EndureInstanceCategory, number>> = Object.freeze({
  prop: 450,
  tree: 600,
  kit: 600,
  landmark: 4500,
});

/** Axis-aligned bounding box in local metres. */
export interface LocalAabb {
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly radius: number;
}

/** Computes a local AABB and bounding sphere radius from an interleaved float32 vertex buffer (position at offset 0). */
export function computeVertexAabb(vertices: Float32Array, strideFloats: number): LocalAabb {
  if (vertices.length < 3 || strideFloats < 3) {
    return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, radius: 0 };
  }
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (let i = 0; i + 2 < vertices.length; i += strideFloats) {
    const x = vertices[i]!;
    const y = vertices[i + 1]!;
    const z = vertices[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, minZ: 0, maxX: 0, maxY: 0, maxZ: 0, radius: 0 };
  }
  const rx = Math.max(Math.abs(minX), Math.abs(maxX));
  const ry = Math.max(Math.abs(minY), Math.abs(maxY));
  const rz = Math.max(Math.abs(minZ), Math.abs(maxZ));
  return { minX, minY, minZ, maxX, maxY, maxZ, radius: Math.hypot(rx, ry, rz) };
}

/** Converts geographic `(lngDeg, latDeg)` into flat render-world `(x, y)` and local `worldUnitsPerMeter`. */
export function geoToFlatWorld(
  lngDeg: number,
  latDeg: number,
  flatRenderPan: Vec2,
  renderMapSize: number,
): { readonly x: number; readonly y: number; readonly unitsPerMeter: number } {
  const latRad = latDeg * DEG2RAD;
  const lngRad = lngDeg * DEG2RAD;
  const [x, y] = ImmersiveMapProjection.flatWorldPosition(latRad, lngRad, flatRenderPan, renderMapSize);
  const unitsPerMeter = ImmersiveMapProjection.worldUnitsPerMeter(latRad, renderMapSize);
  return { x, y, unitsPerMeter };
}

/** Inverse of `geoToFlatWorld`: converts flat render-world `(xWorld, yWorld)` back to `{ lng, lat }` in degrees. */
export function flatWorldToGeo(xWorld: number, yWorld: number, flatRenderPan: Vec2, renderMapSize: number): { readonly lng: number; readonly lat: number } {
  const half = renderMapSize * 0.5;
  const xNorm = ImmersiveMapProjection.wrapNormalizedWorldX((xWorld + half - flatRenderPan[0] * half) / renderMapSize);
  const lng = xNorm * 360 - 180;
  const yMercNorm = Math.max(-1, Math.min(1, yWorld / half + flatRenderPan[1]));
  const latRad = 2 * Math.atan(Math.exp(yMercNorm * Math.PI)) - Math.PI * 0.5;
  return { lng, lat: latRad * RAD2DEG };
}

/** Minimal relief datum slice needed for Endure absolute-elevation -> render-world Z math. */
export interface EndureReliefDatum {
  readonly isActive: boolean;
  readonly datumMetres: number;
  readonly strength: number;
  readonly worldUnitsPerMetre: number;
}

/**
 * Returns `{ originZ, zScale }` for tile-local meshes whose vertices are
 * ground-relative local metres (base = `0`, roof = `height_m`, water base = `0`):
 * local geometry ALWAYS scales uniformly by `tile_u` (`unitsPerMeter`) with
 * `originZ = 0.0` so building/prop heights are NEVER stretched by `relief.strength`.
 * Terrain lift is always added in world Z via `reliefLiftWorldZ`.
 */
export function reliefDatumZAndScale(
  _relief: EndureReliefDatum | undefined,
  unitsPerMeter: number,
): { readonly originZ: number; readonly zScale: number } {
  return { originZ: 0, zScale: unitsPerMeter };
}

/**
 * Computes world-Z terrain lift matching `GroundReliefFrame` / `BuildingReliefLifts`:
 * `(liftMetres - datumMetres) * strength * worldUnitsPerMetre` when relief is active,
 * or `0` when inactive.
 */
export function reliefLiftWorldZ(
  relief: EndureReliefDatum | undefined,
  liftMetres: number,
): number {
  if (relief !== undefined && relief.isActive) {
    return (liftMetres - relief.datumMetres) * relief.strength * relief.worldUnitsPerMetre;
  }
  return 0;
}

/**
 * Converts an absolute sea-level elevation in metres into render-world Z matching
 * `GroundReliefFrame` (`(metres - datumMetres) * strength * worldUnitsPerMetre`).
 * Matches `ImmersiveMapCore/crates/map-render/src/endure/geometry.rs::geo_to_flat_world`.
 */
export function reliefZFromMetres(
  relief: EndureReliefDatum | undefined,
  metres: number,
  unitsPerMeter: number,
): number {
  if (relief !== undefined && relief.isActive) {
    return (metres - relief.datumMetres) * relief.strength * relief.worldUnitsPerMetre;
  }
  return metres * unitsPerMeter;
}

/**
 * Writes a column-major 4x4 tile model matrix (local Z-up metres -> render world)
 * plus `originAndScale` (`vec4f`) into `out` (20 floats = 80 bytes).
 */
export function writeTileModelUniform(
  out: Float32Array,
  originX: number,
  originY: number,
  originZ: number,
  unitsPerMeter: number,
  extraX = originX,
  extraY = originY,
  extraZ = originZ,
  extraW = unitsPerMeter,
  zScale = unitsPerMeter,
): void {
  out[0] = unitsPerMeter;
  out[1] = 0;
  out[2] = 0;
  out[3] = 0;

  out[4] = 0;
  out[5] = unitsPerMeter;
  out[6] = 0;
  out[7] = 0;

  out[8] = 0;
  out[9] = 0;
  out[10] = zScale;
  out[11] = 0;

  out[12] = originX;
  out[13] = originY;
  out[14] = originZ;
  out[15] = 1;

  out[16] = extraX;
  out[17] = extraY;
  out[18] = extraZ;
  out[19] = extraW;
}

/** Resolves the max culling distance in metres for an instance. */
export function resolveInstanceMaxDistance(inst: EndureInstanceInput, assetDefaultMaxDist?: number): number {
  if (inst.maxDistanceMeters !== undefined) return inst.maxDistanceMeters;
  if (inst.landmark === true) return ENDURE_DEFAULT_CULL_DISTANCE_METERS.landmark;
  if (inst.category !== undefined) return ENDURE_DEFAULT_CULL_DISTANCE_METERS[inst.category];
  if (assetDefaultMaxDist !== undefined) return assetDefaultMaxDist;
  return ENDURE_DEFAULT_CULL_DISTANCE_METERS.prop;
}

/**
 * Computes the zoom prefix-thinning density share in `[0, 1]` for an instanced prop
 * batch from its `maxDrawDistanceMeters` tier (matching `instance_ranges` semantics):
 * - Small ground scatter (`<= 160 m`): `z15.2..16.8` linearly ramps `0.30 -> 1.0` (`0` below `15.2`)
 * - Medium props (`160..=320 m`): `z14.5..16.2` linearly ramps `0.35 -> 1.0` (`0` below `14.5`)
 * - Trees / large props (`320..=700 m`): `z13.5..15.5` linearly ramps `0.40 -> 1.0` (`0` below `13.5`)
 * - Landmarks (`> 700 m`): `1.0` at all zooms (never thinned).
 */
export function propDensityShare(maxDrawDistanceMeters: number, zoom: number): number {
  if (maxDrawDistanceMeters > 700) return 1;
  let minZoom: number;
  let fullZoom: number;
  let minShare: number;
  if (maxDrawDistanceMeters <= 160) {
    minZoom = 15.2;
    fullZoom = 16.8;
    minShare = 0.30;
  } else if (maxDrawDistanceMeters <= 320) {
    minZoom = 14.5;
    fullZoom = 16.2;
    minShare = 0.35;
  } else {
    minZoom = 13.5;
    fullZoom = 15.5;
    minShare = 0.40;
  }
  if (zoom < minZoom) return 0;
  const t = Math.max(0, Math.min(1, (zoom - minZoom) / (fullZoom - minZoom)));
  return minShare + (1 - minShare) * t;
}

/** Prefix-slices a priority-ordered instanced batch (`ceil(count * share)` clamped to `[1, count]`). */
export function propThinnedCount(instanceCount: number, share: number): number {
  if (instanceCount <= 0 || share <= 0) return 0;
  if (share >= 1) return instanceCount;
  return Math.max(1, Math.min(instanceCount, Math.ceil(instanceCount * share)));
}

/** Upstream `TreeSettings` defaults across all 4 engines. */
export const TILE_PROP_MINIMUM_ZOOM = 14.0;
export const TILE_PROP_GROUND_SCATTER_MIN_ZOOM = 15.2;
export const TILE_PROP_FULL_DENSITY_ZOOM = 18.4;
export const TILE_PROP_NEAR_DETAIL_ZOOM = 16.5;
export const TILE_PROP_FULL_DETAIL_ZOOM = 17.5;
export const TILE_PROP_QUARTER_LOD0_MAX_DISTANCE_M = 180.0;
export const TILE_PROP_MAXIMUM_PER_TILE = 4000;

/** G3 Selective Upstream-Tree Suppression constants across all 4 engines. */
export const ENDURE_TREE_SUPPRESSION_MIN_ZOOM = 15;
export const ENDURE_TREE_CHM_TILE_THRESHOLD = 30;
export const ENDURE_TREE_SUPPRESSION_RADIUS_M = 8.0;

/**
 * Returns `true` when `assetId` identifies an Endure tree prop (`tree_*`, `h4bp_tree_*`,
 * `tp_tree_*`) and NOT bushes, grass tufts, flowers, benches, tables, chairs, umbrellas, or playgrounds.
 */
export function isEndureTreeAssetId(assetId: string): boolean {
  const lower = assetId.toLowerCase();
  return lower.startsWith("tree_") || lower.startsWith("h4bp_tree_") || lower.startsWith("tp_tree_");
}

/**
 * Returns `true` when `assetId` identifies low groundcover (`grass`, `flower`, `bush`)
 * that skips shadow-map rendering. Trees, landmarks, benches, lamps, tables, and structures
 * return `false` and keep casting shadows.
 */
export function isLowGroundcoverAssetId(assetId: string): boolean {
  const lower = assetId.toLowerCase();
  return lower.includes("grass") || lower.includes("flower") || lower.includes("bush");
}

/**
 * Returns `true` when `assetId` identifies foliage (trees, palms, bushes, shrubs, cacti,
 * grass, flowers) that enforces horizontal crown-radius clearance against every building
 * footprint (procedural, kit, and archive/landmark). Street furniture (benches, lamps,
 * café tables, umbrellas) returns `false` so props placed near building walls stay visible.
 */
export function isEndureFoliageAssetId(assetId: string): boolean {
  if (isEndureTreeAssetId(assetId) || isLowGroundcoverAssetId(assetId)) return true;
  const lower = assetId.toLowerCase();
  return (
    lower.includes("tree") ||
    lower.includes("palm") ||
    lower.includes("bush") ||
    lower.includes("shrub") ||
    lower.includes("cactus") ||
    lower.includes("saguaro") ||
    lower.includes("grass") ||
    lower.includes("flower")
  );
}

/**
 * Computes horizontal local half-extent `max_i hypot(v.x, v.y)` (metres) over a Z-up
 * interleaved instanced mesh vertex buffer (`pos3` at offsets `0..3` where X=east, Y=north, Z=up).
 */
export function computeVertexHorizontalRadiusXY(vertices: Float32Array, stride = 9): number {
  if (stride < 3 || vertices.length < stride) return 0;
  let maxR2 = 0;
  for (let i = 0; i + 2 < vertices.length; i += stride) {
    const x = vertices[i]!;
    const y = vertices[i + 1]!;
    if (Number.isFinite(x) && Number.isFinite(y)) {
      const r2 = x * x + y * y;
      if (r2 > maxR2) maxR2 = r2;
    }
  }
  return Math.sqrt(maxR2);
}

/**
 * Computes the horizontal building-clearance radius in metres for an instanced prop:
 * - Foliage (`isEndureFoliageAssetId(assetId)`): `max(localRadiusXZ * max(|sx|, |sy|), 0.5)`.
 * - Non-foliage street furniture: `0` (exact origin-only test; preserves café tables near walls).
 */
export function propBuildingClearanceRadiusMeters(
  assetId: string,
  localRadiusXZ: number,
  scale: EndureInstanceInput["scale"],
): number {
  if (!isEndureFoliageAssetId(assetId)) return 0;
  let horizScale = 1;
  if (typeof scale === "number") {
    horizScale = Math.abs(scale);
  } else if (scale !== undefined) {
    horizScale = Math.max(Math.abs(scale[0]), Math.abs(scale[1]));
  }
  if (!Number.isFinite(horizScale)) horizScale = 1;
  const safeRadius = Number.isFinite(localRadiusXZ) && localRadiusXZ > 0 ? localRadiusXZ : 0;
  return Math.max(0.5, safeRadius * horizScale);
}

/** Precomputed tile-origin Mercator projection & local span envelope for O(1) cross-tile prechecks. */
export interface BuildingSpanBounds {
  readonly oNx: number;
  readonly oNy: number;
  readonly mPerNorm: number;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

export function computeBuildingSpanBounds(
  tileLat: number,
  tileLng: number,
  spans: readonly EndureBuildingPickSpan[],
): BuildingSpanBounds | null {
  if (spans.length === 0) return null;
  const oLatRad = tileLat * DEG2RAD;
  const [oNx, oNy] = ImmersiveMapProjection.worldMercator(oLatRad, tileLng * DEG2RAD);
  const mPerNorm = 40_075_016.686 * Math.max(1e-6, Math.abs(Math.cos(oLatRad)));
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    const loX = Math.min(s.minX, s.maxX);
    const hiX = Math.max(s.minX, s.maxX);
    const loY = Math.min(s.minY, s.maxY);
    const hiY = Math.max(s.minY, s.maxY);
    if (loX < minX) minX = loX;
    if (hiX > maxX) maxX = hiX;
    if (loY < minY) minY = loY;
    if (hiY > maxY) maxY = hiY;
  }
  if (!(Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY))) {
    return null;
  }
  return { oNx, oNy, mPerNorm, minX, maxX, minY, maxY };
}

export function buildingSpansHitExpanded(
  instNx: number,
  instNy: number,
  crownRM: number,
  bounds: BuildingSpanBounds,
  spans: readonly EndureBuildingPickSpan[],
): boolean {
  let dnx = instNx - bounds.oNx;
  if (dnx > 0.5) dnx -= 1;
  else if (dnx < -0.5) dnx += 1;
  const eastM = dnx * bounds.mPerNorm;
  const northM = (bounds.oNy - instNy) * bounds.mPerNorm;
  const r = crownRM > 0 ? crownRM : 0;
  if (
    eastM < bounds.minX - r ||
    eastM > bounds.maxX + r ||
    northM < bounds.minY - r ||
    northM > bounds.maxY + r
  ) {
    return false;
  }
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i]!;
    const minX = Math.min(s.minX, s.maxX) - r;
    const maxX = Math.max(s.minX, s.maxX) + r;
    const minY = Math.min(s.minY, s.maxY) - r;
    const maxY = Math.max(s.minY, s.maxY) + r;
    if (eastM >= minX && eastM <= maxX && northM >= minY && northM <= maxY) {
      return true;
    }
  }
  return false;
}

/**
 * Pure building-clearance predicate across archive/landmark footprints and arbitrary
 * procedural/kit building span sources (cross-tile, crown-radius expanded for foliage).
 * Landmarks (`landmark === true || category === "landmark"`) are never suppressed.
 */
export function isInstanceSuppressedByBuildingClearance(
  assetId: string,
  localRadiusXZ: number,
  inst: EndureInstanceInput,
  isStaticTileProp: boolean,
  modelFootprints: readonly ArchiveModelFootprint[],
  buildingSpanSources: readonly { readonly bounds: BuildingSpanBounds | null; readonly spans: readonly EndureBuildingPickSpan[] }[],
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

  if ((isStaticTileProp || isFoliage) && buildingSpanSources.length > 0) {
    for (let i = 0; i < buildingSpanSources.length; i++) {
      const src = buildingSpanSources[i]!;
      if (src.bounds !== null && buildingSpansHitExpanded(instNx, instNy, crownRM, src.bounds, src.spans)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Computes G3 selective upstream-tree suppression sets from all resident Endure tree prop batches:
 * - `z15` tiles with `>= 30` Endure trees -> `"15/x/y"` in `coveredZ15Tiles` (O(1) whole-tile skip at `z >= 15`).
 * - `z15` tiles with `1..29` Endure trees -> `8.0 m` normalized Mercator clearance boxes in `sparseFootprints`.
 * - Uncovered `z15` tiles (`0` Endure trees) -> nothing suppressed.
 */
export function buildEndureTreeSuppression(
  treeBatches: Iterable<readonly EndureInstanceInput[]>,
): { readonly coveredZ15Tiles: ReadonlySet<string>; readonly sparseFootprints: readonly ArchiveModelFootprint[] } {
  const Z15_TILES_PER_AXIS = 32768;
  const byZ15 = new Map<string, { readonly tx: number; readonly ty: number; readonly points: [number, number, number][] }>();
  for (const instances of treeBatches) {
    for (let i = 0; i < instances.length; i++) {
      const inst = instances[i]!;
      if (!Number.isFinite(inst.lat) || !Number.isFinite(inst.lng)) continue;
      const latRad = inst.lat * DEG2RAD;
      const lngRad = inst.lng * DEG2RAD;
      const [nx, ny] = ImmersiveMapProjection.worldMercator(latRad, lngRad);
      const tx = Math.max(0, Math.min(Z15_TILES_PER_AXIS - 1, Math.floor(nx * Z15_TILES_PER_AXIS)));
      const ty = Math.max(0, Math.min(Z15_TILES_PER_AXIS - 1, Math.floor(ny * Z15_TILES_PER_AXIS)));
      const key = `15/${tx}/${ty}`;
      let entry = byZ15.get(key);
      if (entry === undefined) {
        entry = { tx, ty, points: [] };
        byZ15.set(key, entry);
      }
      entry.points.push([nx, ny, latRad]);
    }
  }
  const coveredZ15Tiles = new Set<string>();
  const sparseEntries: { readonly tx: number; readonly ty: number; readonly points: [number, number, number][] }[] = [];
  for (const [key, entry] of byZ15) {
    if (entry.points.length >= ENDURE_TREE_CHM_TILE_THRESHOLD) {
      coveredZ15Tiles.add(key);
    } else {
      sparseEntries.push(entry);
    }
  }
  sparseEntries.sort((a, b) => (a.tx !== b.tx ? a.tx - b.tx : a.ty - b.ty));
  const sparseFootprints: ArchiveModelFootprint[] = [];
  for (const entry of sparseEntries) {
    for (const [nx, ny, latRad] of entry.points) {
      const halfN = ENDURE_TREE_SUPPRESSION_RADIUS_M * ImmersiveMapProjection.worldUnitsPerMeter(latRad, 1.0);
      if (halfN > 0 && Number.isFinite(halfN)) {
        sparseFootprints.push({
          minX: nx - halfN,
          minY: ny - halfN,
          maxX: nx + halfN,
          maxY: ny + halfN,
          minZM: 0,
          maxZM: 1000,
        });
      }
    }
  }
  return { coveredZ15Tiles, sparseFootprints };
}

/** Exact upstream `tile-parse/src/trees/scatter.rs::hash(cell_x, cell_y, salt)`. */
export function treePriorityHash(x: number, y: number, salt: number): number {
  let h = Math.imul(x >>> 0, 0x8da6b343) >>> 0;
  h = (h ^ Math.imul(y >>> 0, 0xd8163841)) >>> 0;
  h = (h ^ Math.imul(salt >>> 0, 0xcb1ab31f)) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  h = Math.imul(h, 0x7feb352d) >>> 0;
  h = (h ^ (h >>> 15)) >>> 0;
  h = Math.imul(h, 0x846ca68b) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return h >>> 0;
}

/** Deterministic priority key from quantized Web Mercator `(lng, lat)` at LATTICE_ZOOM=16, TILE_EXTENT=4096. */
export function treeInstancePriority(lng: number, lat: number): readonly [number, number, number] {
  const LATTICE_SCALE = 4096 * 65536;
  const MAPPED_SALT = 0x7ee50001;
  const [nx, ny] = ImmersiveMapProjection.worldMercator(lat * DEG2RAD, lng * DEG2RAD);
  const cx = Math.floor(nx * LATTICE_SCALE) >>> 0;
  const cy = Math.floor(ny * LATTICE_SCALE) >>> 0;
  const h = treePriorityHash(cx, cy, MAPPED_SALT);
  const prio = treePriorityHash(h, 0x9e3779b9, MAPPED_SALT);
  return [prio, cx, cy];
}

/** Parses `z/x/y` tile coordinates from any `:`-separated segment of `batchKey`. */
export function parseTilePropKey(batchKey: string): { readonly z: number; readonly x: number; readonly y: number } | null {
  for (const part of batchKey.split(":")) {
    const segs = part.trim().split("/");
    if (segs.length !== 3) continue;
    const z = Number(segs[0]);
    const x = Number(segs[1]);
    const y = Number(segs[2]);
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)) continue;
    if (z < 0 || z > 22) continue;
    const n = 1 << z;
    if (x >= 0 && x < n && y >= 0 && y < n) {
      return { z, x, y };
    }
  }
  return null;
}

/** Center `{ lat, lng }` in degrees of slippy-map tile `(z, x, y)`. */
export function tileCenterGeo(z: number, x: number, y: number): { readonly lat: number; readonly lng: number } {
  const n = 1 << Math.max(0, Math.min(22, z));
  const nx = (x + 0.5) / n;
  const ny = (y + 0.5) / n;
  const lng = ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * RAD2DEG;
  const lat = ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG;
  return { lat, lng };
}

/** Upstream `TileQuarters` quadrant (`0=NW, 1=NE, 2=SW, 3=SE`) relative to tile `(z, x, y)` Mercator midpoint. */
export function tilePropQuarter(z: number, x: number, y: number, lng: number, lat: number): number {
  const n = 1 << Math.max(0, Math.min(22, z));
  const midNx = (x + 0.5) / n;
  const midNy = (y + 0.5) / n;
  const [nx, ny] = ImmersiveMapProjection.worldMercator(lat * DEG2RAD, lng * DEG2RAD);
  const qx = nx >= midNx ? 1 : 0;
  const qy = ny >= midNy ? 1 : 0;
  return qx | (qy << 1);
}

/** Upstream smooth zoom thinning: `share = min(1, 2^(zoom - fullDensityZoom))` (`minimumZoom = 14.0`, `fullDensityZoom = 18.4`). */
export function tilePropDensityShare(maxDrawDistanceMeters: number, zoom: number): number {
  if (maxDrawDistanceMeters > 700) return 1;
  const minZoom = maxDrawDistanceMeters <= 160 ? TILE_PROP_GROUND_SCATTER_MIN_ZOOM : TILE_PROP_MINIMUM_ZOOM;
  if (zoom < minZoom) return 0;
  return Math.min(1, Math.pow(2, zoom - TILE_PROP_FULL_DENSITY_ZOOM));
}

/** Upstream `TreeDrawer.Item.instanceRanges` per-quarter drawn count: `min(len, max(ceil(len * share), 1))`. */
export function tilePropQuarterDrawnCount(quarterLen: number, share: number): number {
  if (quarterLen <= 0 || share <= 0) return 0;
  if (share >= 1) return quarterLen;
  return Math.max(1, Math.min(quarterLen, Math.ceil(quarterLen * share)));
}

/** Upstream `TreeRenderSubsystem`: `detail 0` at `zoom >= 16.5`, `detail 1` below `16.5`. */
export function tilePropDetailLevel(zoom: number): 0 | 1 {
  return zoom >= TILE_PROP_NEAR_DETAIL_ZOOM ? 0 : 1;
}

/**
 * G2 Per-Quarter Distance-Aware LOD:
 * - `zoom < 16.5`: detail `1` (`_lod1`).
 * - `zoom >= 17.5`: detail `0` (`d0`, full detail out to full draw distance).
 * - `16.5 <= zoom < 17.5`: detail `0` when `quarterCenterDistMeters <= 180.0 m`, else detail `1` (`_lod1`).
 */
export function tilePropQuarterDetailLevel(zoom: number, quarterCenterDistMeters: number): 0 | 1 {
  if (zoom < TILE_PROP_NEAR_DETAIL_ZOOM) return 1;
  if (zoom >= TILE_PROP_FULL_DETAIL_ZOOM) return 0;
  return quarterCenterDistMeters <= TILE_PROP_QUARTER_LOD0_MAX_DISTANCE_M ? 0 : 1;
}

/**
 * Returns the closest XY distance (metres) from `eyeLocal` to the tile-local AABB `[minX..maxX, minY..maxY]`.
 */
export function tileAabbXyDistance(
  eyeLocalX: number,
  eyeLocalY: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): number {
  const cx = eyeLocalX < minX ? minX : eyeLocalX > maxX ? maxX : eyeLocalX;
  const cy = eyeLocalY < minY ? minY : eyeLocalY > maxY ? maxY : eyeLocalY;
  return Math.hypot(cx - eyeLocalX, cy - eyeLocalY);
}

/**
 * Returns the XY distance (metres) from `eyeLocal` to the center of the tile-local AABB `[minX..maxX, minY..maxY]`.
 */
export function tileAabbCenterXyDistance(
  eyeLocalX: number,
  eyeLocalY: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): number {
  const cx = 0.5 * (minX + maxX);
  const cy = 0.5 * (minY + maxY);
  return Math.hypot(cx - eyeLocalX, cy - eyeLocalY);
}

/**
 * Returns `true` when the closest XY point on the tile-local AABB `[minX..maxX, minY..maxY]`
 * to `eyeLocal` lies within `maxDrawDistanceMeters` metres.
 */
export function tileAabbWithinXyDistance(
  eyeLocalX: number,
  eyeLocalY: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
  maxDrawDistanceMeters: number,
): boolean {
  return tileAabbXyDistance(eyeLocalX, eyeLocalY, minX, minY, maxX, maxY) <= maxDrawDistanceMeters;
}

/**
 * Exact 8-corner clip-space AABB frustum test against a column-major `pvTile` matrix
 * using `[0, 1]` clip Z (WebGPU / Metal / Vulkan).
 * Returns `false` (culled) if all 8 corners fail any single frustum plane:
 * `cx < -cw`, `cx > cw`, `cy < -cw`, `cy > cw`, `cz < 0`, `cz > cw`, or `cw <= 0`.
 */
export function isTileAabbVisibleInClip(
  pvTile: Mat4,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
  zPadMeters = 0,
): boolean {
  const m0 = pvTile[0]!, m1 = pvTile[1]!, m2 = pvTile[2]!, m3 = pvTile[3]!;
  const m4 = pvTile[4]!, m5 = pvTile[5]!, m6 = pvTile[6]!, m7 = pvTile[7]!;
  const m8 = pvTile[8]!, m9 = pvTile[9]!, m10 = pvTile[10]!, m11 = pvTile[11]!;
  const m12 = pvTile[12]!, m13 = pvTile[13]!, m14 = pvTile[14]!, m15 = pvTile[15]!;
  const z0 = minZ - zPadMeters;
  const z1 = maxZ + zPadMeters;

  let allLeft = true;
  let allRight = true;
  let allBottom = true;
  let allTop = true;
  let allNear = true;
  let allFar = true;
  let allBehind = true;

  for (let ix = 0; ix < 2; ix++) {
    const x = ix === 0 ? minX : maxX;
    const m0x = m0 * x + m12;
    const m1x = m1 * x + m13;
    const m2x = m2 * x + m14;
    const m3x = m3 * x + m15;
    for (let iy = 0; iy < 2; iy++) {
      const y = iy === 0 ? minY : maxY;
      const m0xy = m0x + m4 * y;
      const m1xy = m1x + m5 * y;
      const m2xy = m2x + m6 * y;
      const m3xy = m3x + m7 * y;
      for (let iz = 0; iz < 2; iz++) {
        const z = iz === 0 ? z0 : z1;
        const cx = m0xy + m8 * z;
        const cy = m1xy + m9 * z;
        const cz = m2xy + m10 * z;
        const cw = m3xy + m11 * z;
        if (cx >= -cw) allLeft = false;
        if (cx <= cw) allRight = false;
        if (cy >= -cw) allBottom = false;
        if (cy <= cw) allTop = false;
        if (cz >= 0) allNear = false;
        if (cz <= cw) allFar = false;
        if (cw > 0) allBehind = false;
      }
    }
  }
  return !(allLeft || allRight || allBottom || allTop || allNear || allFar || allBehind);
}

/** Partitions instances into 4 geographic quarters, sorts each by `scatter.rs::hash` priority, and enforces `cap <= 4000`. */
export function partitionAndSortTileQuarters(
  tile: { readonly z: number; readonly x: number; readonly y: number },
  instances: readonly EndureInstanceInput[],
  cap = TILE_PROP_MAXIMUM_PER_TILE,
): {
  readonly quarters: readonly [EndureInstanceInput[], EndureInstanceInput[], EndureInstanceInput[], EndureInstanceInput[]];
  readonly quarterStarts: readonly [number, number, number, number, number];
} {
  type Entry = { readonly prio: number; readonly cx: number; readonly cy: number; readonly idx: number; readonly inst: EndureInstanceInput };
  const buckets: [Entry[], Entry[], Entry[], Entry[]] = [[], [], [], []];
  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i]!;
    const q = tilePropQuarter(tile.z, tile.x, tile.y, inst.lng, inst.lat);
    const [prio, cx, cy] = treeInstancePriority(inst.lng, inst.lat);
    buckets[q]!.push({ prio, cx, cy, idx: i, inst });
  }
  for (let q = 0; q < 4; q++) {
    buckets[q]!.sort((a, b) => a.prio - b.prio || a.cx - b.cx || a.cy - b.cy || a.idx - b.idx);
  }
  const total = buckets[0].length + buckets[1].length + buckets[2].length + buckets[3].length;
  const maxTotal = Math.min(cap, TILE_PROP_MAXIMUM_PER_TILE);
  if (total > maxTotal) {
    const keep = [0, 0, 0, 0];
    let kept = 0;
    for (let q = 0; q < 4; q++) {
      keep[q] = Math.floor((buckets[q]!.length * maxTotal) / total);
      kept += keep[q]!;
    }
    let rem = Math.max(0, maxTotal - kept);
    for (let q = 0; q < 4 && rem > 0; q++) {
      if (keep[q]! < buckets[q]!.length) {
        keep[q] = keep[q]! + 1;
        rem -= 1;
      }
    }
    for (let q = 0; q < 4; q++) {
      buckets[q]!.length = keep[q]!;
    }
  }
  const q0 = buckets[0].map((e) => e.inst);
  const q1 = buckets[1].map((e) => e.inst);
  const q2 = buckets[2].map((e) => e.inst);
  const q3 = buckets[3].map((e) => e.inst);
  const s0 = 0;
  const s1 = q0.length;
  const s2 = s1 + q1.length;
  const s3 = s2 + q2.length;
  const s4 = s3 + q3.length;
  return { quarters: [q0, q1, q2, q3], quarterStarts: [s0, s1, s2, s3, s4] };
}

/**
 * Writes a camera-independent tile-local Z-up metres `EndureInstance` (80 bytes / 20 floats)
 * relative to `(tileLng, tileLat, 0)`. Premultiplying `EndureKitCamera` by `T_tile` reproduces
 * `writeEndureInstanceRecord` with zero per-frame GPU buffer rebuilds.
 */
export function writeTileLocalInstanceRecord(
  out: Float32Array,
  floatOffset: number,
  tileLat: number,
  tileLng: number,
  inst: EndureInstanceInput,
  groundM = 0,
  reliefStrength = 0,
): void {
  const tileLatRad = tileLat * DEG2RAD;
  const instLatRad = inst.lat * DEG2RAD;
  const [tileNx, tileNy] = ImmersiveMapProjection.worldMercator(tileLatRad, tileLng * DEG2RAD);
  const [instNx, instNy] = ImmersiveMapProjection.worldMercator(instLatRad, inst.lng * DEG2RAD);
  const tileCos = Math.max(1e-6, Math.abs(Math.cos(tileLatRad)));
  const instCos = Math.max(1e-6, Math.abs(Math.cos(instLatRad)));
  const tileMPerNorm = 40_075_016.686 * tileCos;
  let dnx = instNx - tileNx;
  if (dnx > 0.5) dnx -= 1;
  else if (dnx < -0.5) dnx += 1;
  const eastM = dnx * tileMPerNorm;
  const northM = (tileNy - instNy) * tileMPerNorm;
  const scaleRatio = tileCos / instCos;
  const altM = inst.clampSeaLevel === true ? Math.max(0, inst.altitudeMeters ?? 0) : (inst.altitudeMeters ?? 0);
  const localZM =
    reliefStrength > 0 && (inst.relativeToGround === true || inst.altitudeMeters === undefined)
      ? groundM * reliefStrength + altM * scaleRatio
      : altM * scaleRatio;
  writeEndureInstanceRecord(out, floatOffset, eastM, northM, localZM, scaleRatio, inst);
}

/** Precomputed geographic bounding sphere & LOD metadata for an instanced batch. */
export interface InstancedBatchBounds {
  readonly centerLng: number;
  readonly centerLat: number;
  readonly centerElevM: number;
  readonly boundingRadiusMeters: number;
  readonly halfElevSpanM: number;
  readonly maxDrawDistanceMeters: number;
  readonly hasRelativeToGround: boolean;
}

/** Computes a conservative per-tile bounding sphere & effective draw distance for an instanced batch. */
export function computeInstancedBatchBounds(
  instances: readonly EndureInstanceInput[],
  assetBoundingRadiusMeters: number,
  assetDefaultMaxDist?: number,
): InstancedBatchBounds {
  let minLng = Number.POSITIVE_INFINITY;
  let maxLng = Number.NEGATIVE_INFINITY;
  let minLat = Number.POSITIVE_INFINITY;
  let maxLat = Number.NEGATIVE_INFINITY;
  let minElev = Number.POSITIVE_INFINITY;
  let maxElev = Number.NEGATIVE_INFINITY;
  let maxScale = 1;
  let maxDrawDistanceMeters = 0;
  let hasRelativeToGround = false;

  for (let i = 0; i < instances.length; i++) {
    const inst = instances[i]!;
    if (inst.lng < minLng) minLng = inst.lng;
    if (inst.lng > maxLng) maxLng = inst.lng;
    if (inst.lat < minLat) minLat = inst.lat;
    if (inst.lat > maxLat) maxLat = inst.lat;
    const alt = inst.altitudeMeters ?? 0;
    if (alt < minElev) minElev = alt;
    if (alt > maxElev) maxElev = alt;
    let s = 1;
    if (typeof inst.scale === "number") s = Math.abs(inst.scale);
    else if (inst.scale !== undefined) s = Math.max(Math.abs(inst.scale[0]), Math.abs(inst.scale[1]), Math.abs(inst.scale[2]));
    if (s > maxScale) maxScale = s;
    const d = resolveInstanceMaxDistance(inst, assetDefaultMaxDist);
    if (d > maxDrawDistanceMeters) maxDrawDistanceMeters = d;
    if (inst.relativeToGround === true || inst.altitudeMeters === undefined) {
      hasRelativeToGround = true;
    }
  }

  if (!Number.isFinite(minLng)) {
    return {
      centerLng: 0,
      centerLat: 0,
      centerElevM: 0,
      boundingRadiusMeters: 0,
      halfElevSpanM: 0,
      maxDrawDistanceMeters: ENDURE_DEFAULT_CULL_DISTANCE_METERS.prop,
      hasRelativeToGround: false,
    };
  }
  const centerLng = 0.5 * (minLng + maxLng);
  const centerLat = 0.5 * (minLat + maxLat);
  const centerElevM = 0.5 * (minElev + maxElev);
  const padM = Math.max(25, assetBoundingRadiusMeters * maxScale);
  const halfElevSpanM = 0.5 * (maxElev - minElev) + padM;
  const boundingRadiusMeters =
    maxLng - minLng > 180
      ? Number.POSITIVE_INFINITY
      : Math.hypot(
          0.5 * (maxLng - minLng) * 111_320 * Math.max(0.05, Math.abs(Math.cos(centerLat * DEG2RAD))),
          0.5 * (maxLat - minLat) * 111_320,
        ) *
          1.02 +
        padM;
  return {
    centerLng,
    centerLat,
    centerElevM,
    boundingRadiusMeters,
    halfElevSpanM,
    maxDrawDistanceMeters,
    hasRelativeToGround,
  };
}

/** Packs bitflags matching `EndureInstance.tint_and_flags.w` in `endure-kits.wgsl`. */
export function packInstanceFlags(inst: EndureInstanceInput, mirroredByScale: boolean): number {
  let flags = 0;
  if (inst.nightLit) flags |= 1;
  if (inst.landmark) flags |= 2;
  if (inst.mirrored || mirroredByScale) flags |= 4;
  if (inst.highlighted) flags |= 8;
  if (inst.windEnabled) flags |= 16;
  return flags;
}

/**
 * Computes a float64 instance model matrix (`T * Rz(-yaw) * Rx(pitch) * Ry(roll) * S`)
 * and writes the 80-byte `EndureInstance` (16 floats column-major + `tint_and_flags`)
 * into `out` at `floatOffset`.
 */
export function writeEndureInstanceRecord(
  out: Float32Array,
  floatOffset: number,
  worldX: number,
  worldY: number,
  worldZ: number,
  unitsPerMeter: number,
  inst: EndureInstanceInput,
): void {
  const yaw = -(inst.yawDeg ?? 0) * DEG2RAD;
  const pitch = (inst.pitchDeg ?? 0) * DEG2RAD;
  const roll = (inst.rollDeg ?? 0) * DEG2RAD;

  const cz = Math.cos(yaw);
  const sz = Math.sin(yaw);
  const cx = Math.cos(pitch);
  const sx = Math.sin(pitch);
  const cy = Math.cos(roll);
  const sy = Math.sin(roll);

  // R = Rz(yaw) * Rx(pitch) * Ry(roll)
  const r00 = cz * cy - sz * sx * sy;
  const r01 = -sz * cx;
  const r02 = cz * sy + sz * sx * cy;

  const r10 = sz * cy + cz * sx * sy;
  const r11 = cz * cx;
  const r12 = sz * sy - cz * sx * cy;

  const r20 = -cx * sy;
  const r21 = sx;
  const r22 = cx * cy;

  let scX: number;
  let scY: number;
  let scZ: number;
  if (typeof inst.scale === "number") {
    scX = scY = scZ = inst.scale;
  } else if (inst.scale !== undefined) {
    scX = inst.scale[0];
    scY = inst.scale[1];
    scZ = inst.scale[2];
  } else {
    scX = scY = scZ = 1;
  }
  const detSign = scX * scY * scZ;
  const sxU = scX * unitsPerMeter;
  const syU = scY * unitsPerMeter;
  const szU = scZ * unitsPerMeter;

  // Column 0
  out[floatOffset + 0] = r00 * sxU;
  out[floatOffset + 1] = r10 * sxU;
  out[floatOffset + 2] = r20 * sxU;
  out[floatOffset + 3] = 0;

  // Column 1
  out[floatOffset + 4] = r01 * syU;
  out[floatOffset + 5] = r11 * syU;
  out[floatOffset + 6] = r21 * syU;
  out[floatOffset + 7] = 0;

  // Column 2
  out[floatOffset + 8] = r02 * szU;
  out[floatOffset + 9] = r12 * szU;
  out[floatOffset + 10] = r22 * szU;
  out[floatOffset + 11] = 0;

  // Column 3 (translation)
  out[floatOffset + 12] = worldX;
  out[floatOffset + 13] = worldY;
  out[floatOffset + 14] = worldZ;
  out[floatOffset + 15] = 1;

  // tint_and_flags
  const tint = inst.tint;
  out[floatOffset + 16] = tint ? tint[0] : 1;
  out[floatOffset + 17] = tint ? tint[1] : 1;
  out[floatOffset + 18] = tint ? tint[2] : 1;
  out[floatOffset + 19] = packInstanceFlags(inst, detSign < 0);
}

/** Builds a unit hemisphere dome mesh (stride = 3 floats: `domePos`) for `vs_clouds` in `endure-weather.wgsl`. */
export function buildCloudDomeMesh(rings = 16, segments = 32): { readonly vertices: Float32Array; readonly indices: Uint32Array } {
  const verts: number[] = [];
  const indices: number[] = [];
  for (let r = 0; r <= rings; r++) {
    // Slightly below horizon (-0.04) to zenith (PI/2) so edge never clips early.
    const phi = -0.04 + (r / rings) * (Math.PI * 0.5 + 0.04);
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);
    for (let s = 0; s <= segments; s++) {
      const theta = (s / segments) * Math.PI * 2;
      verts.push(cosPhi * Math.cos(theta), cosPhi * Math.sin(theta), sinPhi);
    }
  }
  const stride = segments + 1;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segments; s++) {
      const a = r * stride + s;
      const b = a + 1;
      const c = (r + 1) * stride + s;
      const d = c + 1;
      indices.push(a, c, b, b, c, d);
    }
  }
  return { vertices: new Float32Array(verts), indices: new Uint32Array(indices) };
}

/**
 * Builds camera-facing ribbon triangles (stride = 4 floats: `boltPos.xyz`, `intensity`)
 * for branching lightning bolts (`vs_lightning` in `endure-weather.wgsl`).
 */
export function buildLightningBoltVertices(
  bolts: readonly EndureLightningBolt[],
  cameraRight: Vec3,
  projectPoint: (lng: number, lat: number, altMeters: number) => readonly [number, number, number, number],
): Float32Array {
  if (bolts.length === 0) return new Float32Array(0);
  let totalSegs = 0;
  for (const bolt of bolts) totalSegs += bolt.segments.length;
  if (totalSegs === 0) return new Float32Array(0);
  // 2 triangles = 6 vertices per segment, 4 floats per vertex.
  const out = new Float32Array(totalSegs * 6 * 4);
  let cursor = 0;
  const rx = cameraRight[0];
  const ry = cameraRight[1];
  const rz = cameraRight[2];
  for (const bolt of bolts) {
    for (const seg of bolt.segments) {
      const [x0, y0, z0, u0] = projectPoint(seg.from[0], seg.from[1], seg.from[2]);
      const [x1, y1, z1, u1] = projectPoint(seg.to[0], seg.to[1], seg.to[2]);
      const intensity = seg.intensity ?? 1.0;
      const halfW0 = 1.8 * u0 * (0.5 + 0.5 * intensity);
      const halfW1 = 1.4 * u1 * (0.5 + 0.5 * intensity);
      const ox0 = rx * halfW0;
      const oy0 = ry * halfW0;
      const oz0 = rz * halfW0;
      const ox1 = rx * halfW1;
      const oy1 = ry * halfW1;
      const oz1 = rz * halfW1;

      // Tri 1: (0L, 0R, 1R)
      out[cursor++] = x0 - ox0;
      out[cursor++] = y0 - oy0;
      out[cursor++] = z0 - oz0;
      out[cursor++] = intensity;

      out[cursor++] = x0 + ox0;
      out[cursor++] = y0 + oy0;
      out[cursor++] = z0 + oz0;
      out[cursor++] = intensity;

      out[cursor++] = x1 + ox1;
      out[cursor++] = y1 + oy1;
      out[cursor++] = z1 + oz1;
      out[cursor++] = intensity;

      // Tri 2: (0L, 1R, 1L)
      out[cursor++] = x0 - ox0;
      out[cursor++] = y0 - oy0;
      out[cursor++] = z0 - oz0;
      out[cursor++] = intensity;

      out[cursor++] = x1 + ox1;
      out[cursor++] = y1 + oy1;
      out[cursor++] = z1 + oz1;
      out[cursor++] = intensity;

      out[cursor++] = x1 - ox1;
      out[cursor++] = y1 - oy1;
      out[cursor++] = z1 - oz1;
      out[cursor++] = intensity;
    }
  }
  return out;
}

/**
 * Builds a terrain-draped 3D mitered route ribbon mesh matching `RouteVertexIn`
 * in `endure-overlays.wgsl` (stride = 9 floats: `pos.xyz`, `uv.xy`, `color.rgba`).
 */
export function buildDrapedRouteMesh(
  route: EndureDrapedRoute,
  projectPoint: (lng: number, lat: number, altOffsetMeters: number) => readonly [number, number, number, number],
): { readonly vertices: Float32Array; readonly indices: Uint32Array } {
  const pts = route.points;
  const n = pts.length;
  if (n < 2) return { vertices: new Float32Array(0), indices: new Uint32Array(0) };

  const baseAlt = route.altitudeOffsetMeters ?? 0.4;
  const halfWidthMeters = Math.max(0.25, (route.widthMeters ?? 4.5) * 0.5);
  const defColor = route.color ?? ([0.18, 0.72, 1.0, 0.95] as const);

  // Project all points and compute cumulative length for progress UV in [0, 1].
  const px = new Float64Array(n);
  const py = new Float64Array(n);
  const pz = new Float64Array(n);
  const pu = new Float64Array(n);
  const cumLen = new Float64Array(n);
  let totalLen = 0;

  for (let i = 0; i < n; i++) {
    const pt = pts[i]!;
    const [x, y, z, unitsPerMeter] = projectPoint(pt.lng, pt.lat, baseAlt + (pt.altitudeOffsetMeters ?? 0));
    px[i] = x;
    py[i] = y;
    pz[i] = z;
    pu[i] = unitsPerMeter;
    if (i > 0) {
      totalLen += Math.hypot(x - px[i - 1]!, y - py[i - 1]!);
    }
    cumLen[i] = totalLen;
  }

  const vertices = new Float32Array(n * 2 * 9);
  const indices = new Uint32Array((n - 1) * 6);
  const invTotal = totalLen > 1e-12 ? 1 / totalLen : 0;

  for (let i = 0; i < n; i++) {
    let tx = 0;
    let ty = 0;
    if (i > 0) {
      const dx = px[i]! - px[i - 1]!;
      const dy = py[i]! - py[i - 1]!;
      const d = Math.hypot(dx, dy);
      if (d > 1e-12) {
        tx += dx / d;
        ty += dy / d;
      }
    }
    if (i + 1 < n) {
      const dx = px[i + 1]! - px[i]!;
      const dy = py[i + 1]! - py[i]!;
      const d = Math.hypot(dx, dy);
      if (d > 1e-12) {
        tx += dx / d;
        ty += dy / d;
      }
    }
    const tLen = Math.hypot(tx, ty);
    let nx = 0;
    let ny = 1;
    let miterScale = 1;
    if (tLen > 1e-12) {
      tx /= tLen;
      ty /= tLen;
      nx = -ty;
      ny = tx;
      // Miter length clamping so hairpin bends stay smooth.
      if (i > 0 && i + 1 < n) {
        const dx1 = px[i]! - px[i - 1]!;
        const dy1 = py[i]! - py[i - 1]!;
        const d1 = Math.hypot(dx1, dy1) || 1;
        const segNx = -dy1 / d1;
        const segNy = dx1 / d1;
        const dot = Math.max(0.35, nx * segNx + ny * segNy);
        miterScale = Math.min(2.2, 1 / dot);
      }
    }

    const hw = halfWidthMeters * pu[i]! * miterScale;
    const progress = totalLen > 1e-12 ? cumLen[i]! * invTotal : i / (n - 1);
    const col = pts[i]!.color ?? defColor;
    const x = px[i]!;
    const y = py[i]!;
    const z = pz[i]!;

    // Left edge (u = -1)
    const vLeft = i * 2 * 9;
    vertices[vLeft + 0] = x - nx * hw;
    vertices[vLeft + 1] = y - ny * hw;
    vertices[vLeft + 2] = z;
    vertices[vLeft + 3] = -1;
    vertices[vLeft + 4] = progress;
    vertices[vLeft + 5] = col[0];
    vertices[vLeft + 6] = col[1];
    vertices[vLeft + 7] = col[2];
    vertices[vLeft + 8] = col[3];

    // Right edge (u = +1)
    const vRight = (i * 2 + 1) * 9;
    vertices[vRight + 0] = x + nx * hw;
    vertices[vRight + 1] = y + ny * hw;
    vertices[vRight + 2] = z;
    vertices[vRight + 3] = 1;
    vertices[vRight + 4] = progress;
    vertices[vRight + 5] = col[0];
    vertices[vRight + 6] = col[1];
    vertices[vRight + 7] = col[2];
    vertices[vRight + 8] = col[3];
  }

  for (let i = 0; i < n - 1; i++) {
    const base = i * 2;
    const idx = i * 6;
    indices[idx + 0] = base;
    indices[idx + 1] = base + 1;
    indices[idx + 2] = base + 2;
    indices[idx + 3] = base + 1;
    indices[idx + 4] = base + 3;
    indices[idx + 5] = base + 2;
  }

  return { vertices, indices };
}

/**
 * Builds combined extruded 3D volume geometry (wildfire hotspots, fire perimeters,
 * AQI columns, smoke plumes) matching `VolumeVertexIn` in `endure-overlays.wgsl`
 * (stride = 11 floats: `pos.xyz`, `normal.xyz`, `color.rgba`, `height_frac`).
 */
export function buildOverlayVolumesMesh(
  volumes: readonly EndureOverlayVolume[],
  projectPoint: (lng: number, lat: number, altOffsetMeters: number) => readonly [number, number, number, number],
): { readonly vertices: Float32Array; readonly indices: Uint32Array } {
  if (volumes.length === 0) return { vertices: new Float32Array(0), indices: new Uint32Array(0) };

  const verts: number[] = [];
  const indices: number[] = [];

  for (const vol of volumes) {
    const baseAlt = vol.baseAltitudeMeters ?? 0;
    const heightM = Math.max(0.5, vol.heightMeters);
    const [r, g, b, a] = vol.color;

    if (vol.ring !== undefined && vol.ring.length >= 2) {
      // Extruded perimeter wall along geographic ring.
      const ring = vol.ring;
      const isClosed = ring.length >= 3 && ring[0]![0] === ring[ring.length - 1]![0] && ring[0]![1] === ring[ring.length - 1]![1];
      const segCount = isClosed ? ring.length - 1 : ring.length;
      for (let i = 0; i < segCount; i++) {
        const p0 = ring[i]!;
        const p1 = ring[(i + 1) % ring.length]!;
        const [x0, y0, z0, u0] = projectPoint(p0[0], p0[1], baseAlt);
        const [x1, y1, z1, u1] = projectPoint(p1[0], p1[1], baseAlt);
        const dx = x1 - x0;
        const dy = y1 - y0;
        const d = Math.hypot(dx, dy);
        if (d < 1e-12) continue;
        const nx = dy / d;
        const ny = -dx / d;
        const z0Top = z0 + heightM * u0;
        const z1Top = z1 + heightM * u1;

        const baseVertex = verts.length / 11;
        verts.push(x0, y0, z0, nx, ny, 0, r, g, b, a, 0);
        verts.push(x1, y1, z1, nx, ny, 0, r, g, b, a, 0);
        verts.push(x1, y1, z1Top, nx, ny, 0, r, g, b, a, 1);
        verts.push(x0, y0, z0Top, nx, ny, 0, r, g, b, a, 1);
        indices.push(baseVertex, baseVertex + 1, baseVertex + 2, baseVertex, baseVertex + 2, baseVertex + 3);
      }
      continue;
    }

    if (vol.lng === undefined || vol.lat === undefined) continue;
    const segments = Math.max(6, Math.min(48, Math.round(vol.segments ?? 16)));
    const radiusM = Math.max(1, vol.radiusMeters ?? 40);
    const [cx, cy, cz, unitsPerMeter] = projectPoint(vol.lng, vol.lat, baseAlt);
    const radW = radiusM * unitsPerMeter;
    const topZ = cz + heightM * unitsPerMeter;

    // Taper slightly at top for smoke plumes; crisp cylinder for AQI/hotspots.
    const topRadiusScale = vol.kind === "smokePlume" ? 1.45 : vol.kind === "wildfireHotspot" ? 0.85 : 1.0;
    const baseVertex = verts.length / 11;

    for (let s = 0; s <= segments; s++) {
      const angle = (s / segments) * Math.PI * 2;
      const cosA = Math.cos(angle);
      const sinA = Math.sin(angle);
      // Bottom ring vertex
      verts.push(cx + cosA * radW, cy + sinA * radW, cz, cosA, sinA, 0, r, g, b, a, 0);
      // Top ring vertex
      verts.push(cx + cosA * radW * topRadiusScale, cy + sinA * radW * topRadiusScale, topZ, cosA, sinA, 0.2, r, g, b, a, 1);
    }

    for (let s = 0; s < segments; s++) {
      const i0 = baseVertex + s * 2;
      const i1 = i0 + 1;
      const i2 = i0 + 2;
      const i3 = i0 + 3;
      indices.push(i0, i2, i3, i0, i3, i1);
    }

    // Top cap fan
    const capCenter = verts.length / 11;
    verts.push(cx, cy, topZ, 0, 0, 1, r, g, b, a, 1);
    for (let s = 0; s < segments; s++) {
      const t0 = baseVertex + s * 2 + 1;
      const t1 = baseVertex + (s + 1) * 2 + 1;
      indices.push(capCenter, t0, t1);
    }
  }

  return { vertices: new Float32Array(verts), indices: new Uint32Array(indices) };
}

/** World-space picking ray. */
export interface WorldRay {
  readonly origin: Vec3;
  readonly dir: Vec3;
}

const invPvScratch = new Float64Array(16);

/** Unprojects a screen pixel `(screenX, screenY)` (in CSS pixels) through the CPU `projectionView` into a unit world-space ray. */
export function screenPointToWorldRay(
  screenX: number,
  screenY: number,
  viewportWidth: number,
  viewportHeight: number,
  projectionView: Mat4,
): WorldRay | null {
  if (!(viewportWidth > 0) || !(viewportHeight > 0)) return null;
  if (!mat4Invert(invPvScratch, projectionView)) return null;
  const ndcX = (screenX / viewportWidth) * 2 - 1;
  const ndcY = 1 - (screenY / viewportHeight) * 2;

  const near = unprojectPoint(invPvScratch, ndcX, ndcY, 0);
  const far = unprojectPoint(invPvScratch, ndcX, ndcY, 1);
  if (near === null || far === null) return null;

  const dx = far[0] - near[0];
  const dy = far[1] - near[1];
  const dz = far[2] - near[2];
  const len = Math.hypot(dx, dy, dz);
  if (!(len > 1e-12)) return null;
  return { origin: near, dir: [dx / len, dy / len, dz / len] };
}

function unprojectPoint(inv: Mat4, x: number, y: number, z: number): Vec3 | null {
  const w = inv[3]! * x + inv[7]! * y + inv[11]! * z + inv[15]!;
  if (Math.abs(w) < 1e-12) return null;
  const invW = 1 / w;
  return [
    (inv[0]! * x + inv[4]! * y + inv[8]! * z + inv[12]!) * invW,
    (inv[1]! * x + inv[5]! * y + inv[9]! * z + inv[13]!) * invW,
    (inv[2]! * x + inv[6]! * y + inv[10]! * z + inv[14]!) * invW,
  ];
}

/** Slab ray-AABB intersection. Returns nearest positive `t` along ray, or `null` if missed. */
export function rayIntersectAabb(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): number | null {
  let tMin = 0;
  let tMax = Number.POSITIVE_INFINITY;

  const axes: readonly [number, number, number, number][] = [
    [ox, dx, minX, maxX],
    [oy, dy, minY, maxY],
    [oz, dz, minZ, maxZ],
  ];
  for (const [o, d, lo, hi] of axes) {
    if (Math.abs(d) < 1e-12) {
      if (o < lo || o > hi) return null;
    } else {
      const invD = 1 / d;
      let t0 = (lo - o) * invD;
      let t1 = (hi - o) * invD;
      if (t0 > t1) {
        const tmp = t0;
        t0 = t1;
        t1 = tmp;
      }
      if (t0 > tMin) tMin = t0;
      if (t1 < tMax) tMax = t1;
      if (tMax < tMin) return null;
    }
  }
  return tMin >= 0 ? tMin : tMax >= 0 ? tMax : null;
}

/** Ray-sphere intersection. Returns nearest positive `t`, or `null` if missed. */
export function rayIntersectSphere(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): number | null {
  const vx = ox - cx;
  const vy = oy - cy;
  const vz = oz - cz;
  const b = vx * dx + vy * dy + vz * dz;
  const c = vx * vx + vy * vy + vz * vz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const sqrtD = Math.sqrt(disc);
  const t0 = -b - sqrtD;
  if (t0 >= 0) return t0;
  const t1 = -b + sqrtD;
  return t1 >= 0 ? t1 : null;
}

/** Möller–Trumbore ray-triangle intersection (double-sided). Returns positive `t` or `null`. */
export function rayIntersectTriangle(
  ox: number,
  oy: number,
  oz: number,
  dx: number,
  dy: number,
  dz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): number | null {
  const e1x = bx - ax;
  const e1y = by - ay;
  const e1z = bz - az;
  const e2x = cx - ax;
  const e2y = cy - ay;
  const e2z = cz - az;
  const hx = dy * e2z - dz * e2y;
  const hy = dz * e2x - dx * e2z;
  const hz = dx * e2y - dy * e2x;
  const a = e1x * hx + e1y * hy + e1z * hz;
  if (Math.abs(a) < 1e-10) return null;
  const f = 1 / a;
  const sx = ox - ax;
  const sy = oy - ay;
  const sz = oz - az;
  const u = f * (sx * hx + sy * hy + sz * hz);
  if (u < 0 || u > 1) return null;
  const qx = sy * e1z - sz * e1y;
  const qy = sz * e1x - sx * e1z;
  const qz = sx * e1y - sy * e1x;
  const v = f * (dx * qx + dy * qy + dz * qz);
  if (v < 0 || u + v > 1) return null;
  const t = f * (e2x * qx + e2y * qy + e2z * qz);
  return t > 1e-6 ? t : null;
}
