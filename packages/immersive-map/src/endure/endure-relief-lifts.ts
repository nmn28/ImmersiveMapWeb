// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import type { PlaceTile, ResidentTile } from "../tile/placement/place-tile.ts";
import type { GroundReliefFrame } from "../tile/relief/frame/ground-relief-frame.ts";
import type { GroundRelief } from "../tile/relief/lifts/ground-relief.ts";
import { type Tile, tileCovers, tileParentAt } from "../tile/tile.ts";

const DEG2RAD = Math.PI / 180;
const EARTH_CIRCUMFERENCE_METERS = 40_075_016.686;

/** Byte size of `EndureReliefLiftUniform`, `EndureKitReliefUniform`, and `EndureWaterReliefUniform`. */
export const ENDURE_RELIEF_UNIFORM_BYTES = 32;

/** Cached GPU-ready per-building `(upperLiftM, baseLiftM)` lift pairs for one Endure procedural building tile. */
export interface EndureBuildingTileLifts {
  /** Packed `(upperLiftM, baseLiftM)` pairs (`count * 2` floats). */
  readonly pairs: Float32Array;
  readonly count: number;
  readonly terrainId: number;
  readonly revision: number;
  readonly originX: number;
  readonly originY: number;
  readonly scale: number;
  readonly tileSizeM: number;
  readonly minLiftM: number;
  readonly maxLiftM: number;
}

/** Parses `"z/x/y"` (or `"prefix:z/x/y"`) into a slippy `Tile`, or `null` if not a tile key. */
export function parseSlippyTileKey(key: string): Tile | null {
  const match = /(?:^|:)(\d+)\/(\d+)\/(\d+)$/.exec(key);
  if (match === null) return null;
  const z = Number(match[1]);
  const x = Number(match[2]);
  const y = Number(match[3]);
  if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 24) return null;
  return { z, x, y };
}

/** Returns the slippy tile at zoom `z` containing `(lngDeg, latDeg)`. */
export function tileFromGeo(lngDeg: number, latDeg: number, z: number): Tile {
  const zoom = Math.max(0, Math.trunc(z));
  const count = 2 ** zoom;
  const [rawX, rawY] = ImmersiveMapProjection.worldMercator(latDeg * DEG2RAD, lngDeg * DEG2RAD);
  const nx = ImmersiveMapProjection.wrapNormalizedWorldX(rawX);
  const ny = ImmersiveMapProjection.clampNormalizedWorldY(rawY);
  return {
    z: zoom,
    x: Math.min(Math.floor(nx * count), count - 1),
    y: Math.min(Math.floor(ny * count), count - 1),
  };
}

/** Exact Mercator tile width/height in metres at the tile's midpoint latitude. */
export function tileSizeMetres(tile: Tile): number {
  const count = 2 ** tile.z;
  const midLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY((tile.y + 0.5) / count);
  return (EARTH_CIRCUMFERENCE_METERS * Math.cos(midLatRad)) / count;
}

/**
 * Resolves the displacement terrain tile that an Endure or model tile `tile` must sample,
 * matching the visible ground `PlaceTile` covering `tile` (exact match, finest ancestor, or
 * finest child) and returning `placement.displacement`. Falls back to `relief.displacementSource`
 * when off-screen (no covering visible ground placement).
 */
export function resolveEndureDisplacement(
  tile: Tile,
  groundPlacements: readonly PlaceTile<ResidentTile>[] | undefined,
  relief: GroundReliefFrame | undefined,
  targetZoom?: number,
): Tile | undefined {
  if (relief === undefined || !relief.isActive) return undefined;

  if (groundPlacements !== undefined && groundPlacements.length > 0) {
    let exact: PlaceTile<ResidentTile> | undefined;
    let ancestor: PlaceTile<ResidentTile> | undefined;
    let child: PlaceTile<ResidentTile> | undefined;

    for (const p of groundPlacements) {
      if (p.isHorizonBackdrop) continue;
      const pt = p.placeIn.tile;
      if (pt.z === tile.z && pt.x === tile.x && pt.y === tile.y) {
        if (exact === undefined || (p.displacement?.z ?? -1) > (exact.displacement?.z ?? -1)) {
          exact = p;
        }
      } else if (pt.z < tile.z && tileCovers(pt, tile)) {
        if (
          ancestor === undefined ||
          pt.z > ancestor.placeIn.tile.z ||
          (pt.z === ancestor.placeIn.tile.z && (p.displacement?.z ?? -1) > (ancestor.displacement?.z ?? -1))
        ) {
          ancestor = p;
        }
      } else if (pt.z > tile.z && tileCovers(tile, pt)) {
        if (
          child === undefined ||
          pt.z > child.placeIn.tile.z ||
          (pt.z === child.placeIn.tile.z && (p.displacement?.z ?? -1) > (child.displacement?.z ?? -1))
        ) {
          child = p;
        }
      }
    }

    const matched = exact ?? ancestor ?? child;
    if (matched !== undefined) {
      const disp = matched.displacement;
      if (disp === undefined) return undefined;
      return disp.z > tile.z ? tileParentAt(disp, tile.z) : disp;
    }
  }

  const fallback = relief.displacementSource(tile, targetZoom ?? tile.z);
  return fallback.z > tile.z ? tileParentAt(fallback, tile.z) : fallback;
}

/** Resolves the `GroundRelief` subrect for `tile` from the exact displacement terrain tile drawn under it. */
export function resolveEndureGroundRelief(
  tile: Tile,
  groundPlacements: readonly PlaceTile<ResidentTile>[] | undefined,
  relief: GroundReliefFrame | undefined,
  targetZoom?: number,
): GroundRelief | undefined {
  if (relief === undefined || !relief.isActive) return undefined;
  const displacement = resolveEndureDisplacement(tile, groundPlacements, relief, targetZoom);
  if (displacement === undefined) return undefined;
  return relief.relief(tile, displacement);
}

/** Resolved terrain tile and UV under a geographic point `(lngDeg, latDeg)`. */
export interface ResolvedGeoGround {
  readonly ground: GroundRelief;
  readonly u: number;
  readonly v: number;
}

/**
 * Resolves the covering `GroundRelief` and tile-local `(u, v)` at `(lngDeg, latDeg)`
 * from the active `groundPlacements` (preferring the finest covering placement's `displacement`),
 * falling back to `relief.displacementSource` when off-screen.
 */
export function resolveEndureGroundAtGeo(
  lngDeg: number,
  latDeg: number,
  groundPlacements: readonly PlaceTile<ResidentTile>[] | undefined,
  relief: GroundReliefFrame | undefined,
  fallbackZoom: number,
): ResolvedGeoGround | undefined {
  if (relief === undefined || !relief.isActive) return undefined;
  const [rawX, rawY] = ImmersiveMapProjection.worldMercator(latDeg * DEG2RAD, lngDeg * DEG2RAD);
  const nx = ImmersiveMapProjection.wrapNormalizedWorldX(rawX);
  const ny = ImmersiveMapProjection.clampNormalizedWorldY(rawY);

  if (groundPlacements !== undefined && groundPlacements.length > 0) {
    let best: PlaceTile<ResidentTile> | undefined;
    for (const p of groundPlacements) {
      if (p.isHorizonBackdrop) continue;
      const pt = p.placeIn.tile;
      const count = 2 ** pt.z;
      const tx = Math.min(Math.floor(nx * count), count - 1);
      const ty = Math.min(Math.floor(ny * count), count - 1);
      if (tx !== pt.x || ty !== pt.y) continue;
      if (
        best === undefined ||
        pt.z > best.placeIn.tile.z ||
        (pt.z === best.placeIn.tile.z && (p.displacement?.z ?? -1) > (best.displacement?.z ?? -1))
      ) {
        best = p;
      }
    }
    if (best !== undefined) {
      const disp = best.displacement;
      if (disp === undefined) return undefined;
      const pt = best.placeIn.tile;
      const clampedDisp = disp.z > pt.z ? tileParentAt(disp, pt.z) : disp;
      if (clampedDisp === undefined) return undefined;
      const ground = relief.relief(pt, clampedDisp);
      if (ground === undefined) return undefined;
      const count = 2 ** pt.z;
      return {
        ground,
        u: Math.min(Math.max(nx * count - pt.x, 0), 1),
        v: Math.min(Math.max(ny * count - pt.y, 0), 1),
      };
    }
  }

  const z = Math.max(0, Math.trunc(fallbackZoom));
  const count = 2 ** z;
  const tx = Math.min(Math.floor(nx * count), count - 1);
  const ty = Math.min(Math.floor(ny * count), count - 1);
  const tile: Tile = { z, x: tx, y: ty };
  const disp = relief.displacementSource(tile, z);
  const clampedDisp = disp.z > tile.z ? tileParentAt(disp, tile.z)! : disp;
  const ground = relief.relief(tile, clampedDisp) ?? relief.reliefOfZoom(tile, clampedDisp.z);
  if (ground === undefined) return undefined;
  return {
    ground,
    u: Math.min(Math.max(nx * count - tx, 0), 1),
    v: Math.min(Math.max(ny * count - ty, 0), 1),
  };
}

/** Samples exact drawn terrain elevation in metres at `(lngDeg, latDeg)` using the active covering displacement terrain. */
export function sampleEndureGroundMetresAtGeo(
  lngDeg: number,
  latDeg: number,
  groundPlacements: readonly PlaceTile<ResidentTile>[] | undefined,
  relief: GroundReliefFrame | undefined,
  fallbackZoom: number,
): number | undefined {
  const resolved = resolveEndureGroundAtGeo(lngDeg, latDeg, groundPlacements, relief, fallbackZoom);
  return resolved === undefined ? undefined : resolved.ground.metresAtTileUV(resolved.u, resolved.v);
}

/**
 * Per-tile procedural building relief lift cache mirroring `BuildingReliefLifts`:
 * samples centroid + 4 footprint corners on `ground = relief.relief(tile, displacement)`
 * and caches packed `(upperLiftM, baseLiftM)` pairs validated by `(terrain.id, terrain.revision, count)`.
 */
export class EndureBuildingReliefLifts<K extends object> {
  private readonly byTile = new Map<K, EndureBuildingTileLifts>();

  evict(): void {
    this.byTile.clear();
  }

  delete(key: K): void {
    this.byTile.delete(key);
  }

  getCached(key: K): EndureBuildingTileLifts | undefined {
    return this.byTile.get(key);
  }

  getOrCompute(key: K, tile: Tile, anchors: Float32Array, ground: GroundRelief): EndureBuildingTileLifts {
    const count = Math.floor(anchors.length / 6);
    const cached = this.byTile.get(key);
    if (
      cached !== undefined &&
      cached.terrainId === ground.terrain.id &&
      cached.revision === ground.terrain.revision &&
      cached.count === count &&
      cached.originX === ground.originX &&
      cached.originY === ground.originY &&
      cached.scale === ground.scale
    ) {
      return cached;
    }

    const sizeM = tileSizeMetres(tile);
    const invSize = sizeM > 0 ? 1 / sizeM : 0;
    const pairs = new Float32Array(count * 2);
    let minLiftM = Number.POSITIVE_INFINITY;
    let maxLiftM = Number.NEGATIVE_INFINITY;

    for (let i = 0; i < count; i++) {
      const b = i * 6;
      const cx = anchors[b]!;
      const cy = anchors[b + 1]!;
      const minE = anchors[b + 2]!;
      const minN = anchors[b + 3]!;
      const maxE = anchors[b + 4]!;
      const maxN = anchors[b + 5]!;

      const centroidM = sampleAtTileLocalM(ground, cx, cy, invSize);
      const swM = sampleAtTileLocalM(ground, minE, minN, invSize);
      const seM = sampleAtTileLocalM(ground, maxE, minN, invSize);
      const nwM = sampleAtTileLocalM(ground, minE, maxN, invSize);
      const neM = sampleAtTileLocalM(ground, maxE, maxN, invSize);
      const minCorner = Math.min(swM, seM, nwM, neM);
      const maxCorner = Math.max(swM, seM, nwM, neM);

      let upperLiftM: number;
      let baseLiftM: number;
      if (maxCorner - minCorner > 0.5) {
        upperLiftM = maxCorner;
        baseLiftM = minCorner - 1.0;
      } else {
        upperLiftM = centroidM;
        baseLiftM = minCorner - 0.15;
      }

      pairs[i * 2] = upperLiftM;
      pairs[i * 2 + 1] = baseLiftM;
      if (baseLiftM < minLiftM) minLiftM = baseLiftM;
      if (upperLiftM > maxLiftM) maxLiftM = upperLiftM;
    }

    if (!Number.isFinite(minLiftM)) {
      minLiftM = 0;
      maxLiftM = 0;
    }

    const made: EndureBuildingTileLifts = {
      pairs,
      count,
      terrainId: ground.terrain.id,
      revision: ground.terrain.revision,
      originX: ground.originX,
      originY: ground.originY,
      scale: ground.scale,
      tileSizeM: sizeM,
      minLiftM,
      maxLiftM,
    };
    this.byTile.set(key, made);
    return made;
  }
}

/**
 * Per-instance terrain height cache for `relativeToGround` props, trees, and T3 landmarks,
 * keyed by instance object and invalidated whenever the covering terrain's `(id, revision)` changes.
 */
export class EndurePropGroundCache {
  private readonly cache = new WeakMap<object, { terrainId: number; revision: number; metres: number }>();

  sample(
    instanceKey: object,
    lngDeg: number,
    latDeg: number,
    groundPlacements: readonly PlaceTile<ResidentTile>[] | undefined,
    relief: GroundReliefFrame | undefined,
    fallbackZoom: number,
  ): number | undefined {
    const resolved = resolveEndureGroundAtGeo(lngDeg, latDeg, groundPlacements, relief, fallbackZoom);
    if (resolved === undefined) return undefined;
    const { ground, u, v } = resolved;
    const cached = this.cache.get(instanceKey);
    if (cached !== undefined && cached.terrainId === ground.terrain.id && cached.revision === ground.terrain.revision) {
      return cached.metres;
    }
    const metres = ground.metresAtTileUV(u, v);
    this.cache.set(instanceKey, { terrainId: ground.terrain.id, revision: ground.terrain.revision, metres });
    return metres;
  }
}

function sampleAtTileLocalM(ground: GroundRelief, eastM: number, northM: number, invTileSizeM: number): number {
  const u = Math.min(Math.max(eastM * invTileSizeM, 0), 1);
  const v = Math.min(Math.max(1 - northM * invTileSizeM, 0), 1);
  return ground.metresAtTileUV(u, v);
}
