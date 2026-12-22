// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * What the models tell the rest of a frame, a port of the Swift
 * `SceneModelFrameState` and `StaticModelCasterKey`: the ids of the models
 * the frame draws, whose buildings it leaves out, and what the models cast
 * into the shadow map. It lives in Render because both the models and the
 * buildings read it, and neither reaches into the other.
 */

import { ImmersiveMapProjection } from "../../geo/immersive-map-projection.ts";
import type { ShadowCasterKeyPlacement } from "../../shadows/shadow-map-reuse-controller.ts";
import { quarterChild } from "../../tile/tile-quarters.ts";
import { type Tile, tileKey, tileParentAt } from "../../tile/tile.ts";

/**
 * Geographic 3D AABB of one currently drawn archive model:
 * `minX..=maxX`, `minY..=maxY` in normalized Web Mercator `[0, 1]`,
 * and `minZM..=maxZM` in metres above the model's ground datum.
 */
export interface ArchiveModelFootprint {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly minZM: number;
  readonly maxZM: number;
}

const MODEL_TILE_EXTENT = 4096;

/**
 * Converts a model's tile-space AABB (`boundsMin`, `boundsMax`, `0..4096` units,
 * X east, Y north, Z up) in slippy tile `(z, x, y)` into normalized Web Mercator `[0, 1]`
 * XY bounds and vertical height range in metres (matches Core `ArchiveModelFootprint::from_model_tile_bounds`).
 */
export function archiveModelFootprintFromTileBounds(
  z: number,
  x: number,
  y: number,
  boundsMin: readonly [number, number, number],
  boundsMax: readonly [number, number, number],
): ArchiveModelFootprint | null {
  if (z < 0 || z > 24) return null;
  const tilesPerAxis = 2 ** z;
  const x0 = (x + boundsMin[0] / MODEL_TILE_EXTENT) / tilesPerAxis;
  const x1 = (x + boundsMax[0] / MODEL_TILE_EXTENT) / tilesPerAxis;
  // Tile space Y is north-up (0 = south edge, 4096 = north edge);
  // Web Mercator Y is south-down (y / 2^z = north edge, (y + 1) / 2^z = south edge).
  const y0 = (y + 1 - boundsMax[1] / MODEL_TILE_EXTENT) / tilesPerAxis;
  const y1 = (y + 1 - boundsMin[1] / MODEL_TILE_EXTENT) / tilesPerAxis;
  const minX = Math.min(x0, x1);
  const maxX = Math.max(x0, x1);
  const minY = Math.min(y0, y1);
  const maxY = Math.max(y0, y1);
  if (!(Number.isFinite(minX) && Number.isFinite(maxX) && Number.isFinite(minY) && Number.isFinite(maxY) && maxX > minX && maxY > minY)) {
    return null;
  }
  const tileLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY((y + 0.5) / tilesPerAxis);
  const tileSizeM = 1 / Math.max(ImmersiveMapProjection.worldUnitsPerMeter(tileLatRad, tilesPerAxis), 1e-12);
  const unitM = tileSizeM / MODEL_TILE_EXTENT;
  const z0 = boundsMin[2] * unitM;
  const z1 = boundsMax[2] * unitM;
  if (!(Number.isFinite(z0) && Number.isFinite(z1))) return null;
  return {
    minX,
    minY,
    maxX,
    maxY,
    minZM: Math.min(z0, z1),
    maxZM: Math.max(z0, z1),
  };
}

/** Returns `true` if normalized Web Mercator `(nx, ny)` lies inside this footprint's XY bounds. */
export function footprintContainsMercatorXY(fp: ArchiveModelFootprint, nx: number, ny: number): boolean {
  return nx >= fp.minX && nx <= fp.maxX && ny >= fp.minY && ny <= fp.maxY;
}

/**
 * Returns `true` if normalized Web Mercator `(nx, ny)` at relative elevation `elevM`
 * lies inside this footprint's XY bounds and at or below its 3D AABB top (`maxZM`).
 */
export function footprintContainsMercatorXYZ(fp: ArchiveModelFootprint, nx: number, ny: number, elevM: number): boolean {
  return footprintContainsMercatorXY(fp, nx, ny) && elevM <= fp.maxZM;
}

/**
 * Returns `true` if normalized Web Mercator `(nx, ny)` expanded horizontally by `padNorm`
 * lies inside this footprint's XY bounds and at or below its 3D AABB top (`maxZM`).
 */
export function footprintContainsMercatorXYZExpanded(
  fp: ArchiveModelFootprint,
  nx: number,
  ny: number,
  elevM: number,
  padNorm: number,
): boolean {
  const pad = padNorm > 0 ? padNorm : 0;
  return (
    nx >= fp.minX - pad &&
    nx <= fp.maxX + pad &&
    ny >= fp.minY - pad &&
    ny <= fp.maxY + pad &&
    elevM <= fp.maxZM
  );
}

/** Returns `true` if this footprint's XY bounds intersect the given normalized Mercator rect. */
export function footprintOverlapsMercatorRect(fp: ArchiveModelFootprint, minX: number, minY: number, maxX: number, maxY: number): boolean {
  return fp.maxX >= minX && fp.minX <= maxX && fp.maxY >= minY && fp.minY <= maxY;
}

/** Returns `true` when two footprint lists are element-for-element identical. */
export function archiveModelFootprintsEqual(a: readonly ArchiveModelFootprint[], b: readonly ArchiveModelFootprint[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const fa = a[i]!;
    const fb = b[i]!;
    if (
      fa.minX !== fb.minX ||
      fa.minY !== fb.minY ||
      fa.maxX !== fb.maxX ||
      fa.maxY !== fb.maxY ||
      fa.minZM !== fb.minZM ||
      fa.maxZM !== fb.maxZM
    ) {
      return false;
    }
  }
  return true;
}

/**
 * The map's own buildings a frame leaves out, by tile feature id: a model
 * drawn this frame stands in for each.
 *
 * An id names a building only within a zoom. The deepest map tiles carry
 * one feature per OSM element, and the tiles above them merge buildings
 * into groups that go by the id of one member, so the same id is one
 * building in one zoom and a group of buildings in another. A model tile
 * therefore lists what it replaces zoom by zoom (`byMapTileZoom`), and a
 * map tile takes the list of its own zoom. App-level hidden OSM ids
 * (`globalHiddenIds`) apply across every map tile zoom.
 */
const emptyIds: ReadonlySet<number> = new Set();

export class ReplacedBuildings {
  static readonly none: ReplacedBuildings = new ReplacedBuildings(new Map());

  /** Left out of the map tiles of one zoom, by that zoom. */
  readonly byMapTileZoom: ReadonlyMap<number, ReadonlySet<number>>;
  /** Left out of every map tile regardless of zoom (app-level hidden OSM ids). */
  readonly globalHiddenIds: ReadonlySet<number>;

  constructor(
    byMapTileZoom: ReadonlyMap<number, ReadonlySet<number>> | Readonly<Record<number, readonly number[]>> = new Map(),
    globalHiddenIds: ReadonlySet<number> = emptyIds,
  ) {
    if (byMapTileZoom instanceof Map) {
      this.byMapTileZoom = byMapTileZoom as ReadonlyMap<number, ReadonlySet<number>>;
    } else {
      const map = new Map<number, ReadonlySet<number>>();
      for (const [zoom, ids] of Object.entries(byMapTileZoom as Readonly<Record<number, readonly number[]>>)) map.set(Number(zoom), new Set(ids));
      this.byMapTileZoom = map;
    }
    this.globalHiddenIds = globalHiddenIds;
  }

  get isEmpty(): boolean {
    if (this.globalHiddenIds.size > 0) return false;
    for (const ids of this.byMapTileZoom.values()) if (ids.size > 0) return false;
    return true;
  }

  /**
   * The ids left out of a map tile of `zoom`: the list of that zoom, and
   * for a tile deeper than every list the deepest one, since the tiles
   * below the archive's deepest carry the same one feature per element. A
   * shallower tile with no list of its own takes none: its ids are groups
   * the deeper lists know nothing of. App-level `globalHiddenIds` are always
   * included.
   */
  ids(forMapTileZoom: number): ReadonlySet<number> {
    let zoomIds = this.byMapTileZoom.get(forMapTileZoom);
    if (zoomIds === undefined) {
      let deepest = -1;
      for (const zoom of this.byMapTileZoom.keys()) deepest = Math.max(deepest, zoom);
      zoomIds = deepest >= 0 && forMapTileZoom > deepest ? (this.byMapTileZoom.get(deepest) ?? emptyIds) : emptyIds;
    }
    if (this.globalHiddenIds.size === 0) return zoomIds;
    if (zoomIds.size === 0) return this.globalHiddenIds;
    const merged = new Set<number>(zoomIds);
    for (const id of this.globalHiddenIds) merged.add(id);
    return merged;
  }

  /** These buildings and the ones of `other`, zoom by zoom. */
  union(other: ReadonlyMap<number, ReadonlySet<number>>): ReplacedBuildings {
    if (other.size === 0) return this;
    const merged = new Map<number, Set<number>>();
    for (const [zoom, ids] of this.byMapTileZoom) merged.set(zoom, new Set(ids));
    for (const [zoom, ids] of other) {
      const into = merged.get(zoom);
      if (into === undefined) merged.set(zoom, new Set(ids));
      else for (const id of ids) into.add(id);
    }
    return new ReplacedBuildings(merged, this.globalHiddenIds);
  }

  /** Returns a view with additional app-level hidden OSM ids applied at every zoom. */
  withGlobalHiddenIds(hiddenIds: ReadonlySet<bigint | number>): ReplacedBuildings {
    if (hiddenIds.size === 0) return this;
    const normalized = new Set<number>(this.globalHiddenIds);
    for (const id of hiddenIds) {
      const n = Number(id);
      if (Number.isFinite(n)) normalized.add(n);
    }
    return new ReplacedBuildings(this.byMapTileZoom, normalized);
  }

  /** The same ids for every zoom and global hidden set (the Swift `Equatable`). */
  equals(other: ReplacedBuildings): boolean {
    if (this === other) return true;
    if (this.globalHiddenIds.size !== other.globalHiddenIds.size) return false;
    for (const id of this.globalHiddenIds) if (!other.globalHiddenIds.has(id)) return false;
    const zooms = new Set([...this.byMapTileZoom.keys(), ...other.byMapTileZoom.keys()]);
    for (const zoom of zooms) {
      const a = this.byMapTileZoom.get(zoom) ?? emptyIds;
      const b = other.byMapTileZoom.get(zoom) ?? emptyIds;
      if (a.size !== b.size) return false;
      for (const id of a) if (!b.has(id)) return false;
    }
    return true;
  }
}

/**
 * The models' part of one frame. The scene models' subsystem starts it
 * over each frame and the model tiles' subsystem adds to it. The buildings
 * read it once every subsystem has updated.
 */
export class SceneModelFrameState {
  /** A scene model is animating: the frames keep coming. */
  hasActiveAnimations = false;
  /** At least one model survived the light's culling this frame: it opens the shadow gate with the buildings. */
  hasShadowCasters = false;
  /** At least one of those casters can move between frames (the app's scene models): the shadow map renders again every frame while one is in it. */
  hasMovingShadowCasters = false;
  /**
   * The casters that never move, the model tiles, one key each in the
   * shadow map's caster set (`ShadowMapReuseController.casterKey`): the
   * map renders again when the set changes.
   */
  staticShadowCasters: ShadowCasterKeyPlacement[] = [];
  /**
   * The ids of the models of the model archive the frame draws. A building
   * that names one is left out of the same frame, its shadow too. A model is
   * here only once it is loaded and shown, so there is never a frame with
   * neither.
   */
  drawnModelIDs: ReadonlySet<string> = new Set();
  /** Primary OSM building IDs of currently drawn archive models (extracted from `ModelTilePickableModel.primaryOsmId`). */
  drawnModelPrimaryOsmIds: ReadonlySet<number> = new Set();
  /** Legacy zoom-keyed replaced building IDs (kept for compatibility with `ReplacedBuildings` callers). */
  replacedBuildings: ReplacedBuildings = ReplacedBuildings.none;
  /** At least one model draws in the world pass this frame. */
  hasDrawnModels = false;
  /** Whether a model tile is still rising out of the ground. */
  isRising = false;
  /**
   * App-supplied OSM/feature building IDs hidden from engine extrusions
   * across every zoom. Persistent across per-frame `reset()`.
   */
  appHiddenOsmIds: ReadonlySet<bigint | number> = new Set();
  /**
   * Tile keys (`"z/x/y"`, e.g. z14/z15) covered by Endure procedural buildings:
   * engine extrusions on those tiles or quarters are hidden atomically.
   * Persistent across per-frame `reset()`.
   */
  proceduralCoveredTiles: ReadonlySet<string> = new Set();
  /**
   * Geographic 3D footprints of currently drawn archive models (used to suppress
   * overlapping instanced trees and Endure environment props). Updated atomically
   * each frame by `ModelTileRenderSubsystem.update()`; preserved across `reset()`
   * so `footprintsVersion` only bumps when the active footprint set changes.
   */
  private modelFootprintsList: readonly ArchiveModelFootprint[] = [];
  private footprintsVersionCounter = 0;
  private endureTreeCoveredZ15Set: ReadonlySet<string> = new Set();
  private endureTreeSparseFootprintsList: readonly ArchiveModelFootprint[] = [];
  private endureTreeSuppressionVersionCounter = 0;
  private cachedCoveredTilesRef: ReadonlySet<string> | null = null;
  private cachedParsedCoveredTiles: readonly Tile[] = [];

  /** Geographic AABBs of currently drawn archive models. */
  get modelFootprints(): readonly ArchiveModelFootprint[] {
    return this.modelFootprintsList;
  }

  /** Monotonic revision bumped whenever `modelFootprints` changes. */
  get footprintsVersion(): number {
    return this.footprintsVersionCounter;
  }

  /** Dense CHM-covered `z15` tile keys (`"15/x/y"`, `>= 30` Endure trees) suppressing upstream trees at `z >= 15`. */
  get endureTreeCoveredZ15Tiles(): ReadonlySet<string> {
    return this.endureTreeCoveredZ15Set;
  }

  /** `8.0 m` normalized Mercator clearance boxes for sparse Endure trees (`1..29` per z15 tile), applied at `z >= 15`. */
  get endureTreeSparseFootprints(): readonly ArchiveModelFootprint[] {
    return this.endureTreeSparseFootprintsList;
  }

  /** Monotonic revision bumped ONLY when Endure tree suppression state changes (never per-frame). */
  get endureTreeSuppressionVersion(): number {
    return this.endureTreeSuppressionVersionCounter;
  }

  /** Replaces Endure tree suppression state, bumping `endureTreeSuppressionVersion` only when changed. */
  setEndureTreeSuppression(
    coveredZ15Tiles: ReadonlySet<string>,
    sparseFootprints: readonly ArchiveModelFootprint[],
  ): void {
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
    this.endureTreeCoveredZ15Set = coveredZ15Tiles.size === 0 ? new Set() : new Set(coveredZ15Tiles);
    this.endureTreeSparseFootprintsList = sparseFootprints.length === 0 ? [] : [...sparseFootprints];
    this.endureTreeSuppressionVersionCounter += 1;
  }

  /**
   * Returns `true` if upstream basemap trees for tile `(z, x, y)` are wholly suppressed
   * by a dense Endure CHM-covered z15 tile. Always `false` for `z < 15` (`z14` stays intact).
   */
  isEndureTreeTileCovered(z: number, x: number, y: number): boolean {
    if (z < 15 || x < 0 || y < 0 || this.endureTreeCoveredZ15Set.size === 0) return false;
    const shift = z - 15;
    if (shift >= 31) return false;
    return this.endureTreeCoveredZ15Set.has(`15/${x >>> shift}/${y >>> shift}`);
  }

  /**
   * Replaces the active drawn archive-model footprints, bumping `footprintsVersion`
   * only when the footprint set actually changes.
   */
  setModelFootprints(footprints: readonly ArchiveModelFootprint[]): void {
    if (archiveModelFootprintsEqual(this.modelFootprintsList, footprints)) return;
    this.modelFootprintsList = footprints.length === 0 ? [] : [...footprints];
    this.footprintsVersionCounter += 1;
  }

  /** Returns `true` if normalized Web Mercator `(nx, ny)` falls inside any drawn archive model footprint. */
  isMercatorXYInsideModel(nx: number, ny: number): boolean {
    for (const fp of this.modelFootprintsList) {
      if (footprintContainsMercatorXY(fp, nx, ny)) return true;
    }
    return false;
  }

  /**
   * Returns `true` if normalized Web Mercator `(nx, ny)` at relative elevation `elevM`
   * falls inside any drawn archive model footprint/AABB.
   */
  isMercatorXYZInsideModel(nx: number, ny: number, elevM: number): boolean {
    for (const fp of this.modelFootprintsList) {
      if (footprintContainsMercatorXYZ(fp, nx, ny, elevM)) return true;
    }
    return false;
  }

  /** Effective replaced buildings combining ModelArchive replacements and `appHiddenOsmIds`. */
  replacedBuildingsWithAppHidden(): ReplacedBuildings {
    return this.appHiddenOsmIds.size === 0 ? this.replacedBuildings : this.replacedBuildings.withGlobalHiddenIds(this.appHiddenOsmIds);
  }

  /**
   * Returns the subset of `quarters` (4-bit mask) for `mapTile` NOT covered by
   * `proceduralCoveredTiles`. Returns 0 when the tile itself or an ancestor is
   * covered, and clears any quarter whose z+1 child tile OR any deeper descendant
   * `(cz > z + 1)` is covered.
   */
  uncoveredBuildingQuarters(mapTile: Tile, quarters: number): number {
    const covered = this.proceduralCoveredTiles;
    if (covered.size === 0 || quarters === 0) return quarters;
    if (covered.has(tileKey(mapTile))) return 0;
    for (let z = mapTile.z - 1; z >= 0; z--) {
      const parent = tileParentAt(mapTile, z);
      if (parent !== undefined && covered.has(tileKey(parent))) return 0;
    }
    const parsedCovered = this.parsedProceduralCoveredTiles(covered);
    const childZoom = mapTile.z + 1;
    let remaining = quarters;
    for (let q = 0; q < 4; q++) {
      if ((remaining & (1 << q)) === 0) continue;
      const child = quarterChild(mapTile, q);
      if (covered.has(tileKey(child))) {
        remaining &= ~(1 << q);
        continue;
      }
      for (let i = 0; i < parsedCovered.length; i++) {
        const desc = parsedCovered[i]!;
        if (desc.z <= childZoom) continue;
        const shift = desc.z - childZoom;
        if ((desc.x >>> shift) === child.x && (desc.y >>> shift) === child.y) {
          remaining &= ~(1 << q);
          break;
        }
      }
    }
    return remaining;
  }

  private parsedProceduralCoveredTiles(covered: ReadonlySet<string>): readonly Tile[] {
    if (this.cachedCoveredTilesRef === covered) return this.cachedParsedCoveredTiles;
    const parsed: Tile[] = [];
    for (const key of covered) {
      const firstSlash = key.indexOf("/");
      if (firstSlash <= 0) continue;
      const secondSlash = key.indexOf("/", firstSlash + 1);
      if (secondSlash <= firstSlash + 1) continue;
      const z = Number(key.slice(0, firstSlash));
      const x = Number(key.slice(firstSlash + 1, secondSlash));
      const y = Number(key.slice(secondSlash + 1));
      if (Number.isInteger(z) && Number.isInteger(x) && Number.isInteger(y) && z >= 0 && x >= 0 && y >= 0) {
        parsed.push({ z, x, y });
      }
    }
    this.cachedCoveredTilesRef = covered;
    this.cachedParsedCoveredTiles = parsed;
    return parsed;
  }

  /**
   * Sorted unique list of building IDs currently replaced by `ModelArchive`
   * (excluding `appHiddenOsmIds`), so apps can hide duplicate procedural
   * buildings and props where ModelArchive meshes are active.
   */
  modelArchiveReplacedOsmIds(): number[] {
    if (this.drawnModelPrimaryOsmIds.size === 0 && this.replacedBuildings.byMapTileZoom.size === 0) return [];
    const merged = new Set<number>(this.drawnModelPrimaryOsmIds);
    for (const ids of this.replacedBuildings.byMapTileZoom.values()) {
      for (const id of ids) merged.add(id);
    }
    if (merged.size === 0) return [];
    return [...merged].sort((a, b) => a - b);
  }

  /** Starts a frame over (keeps persistent app hidden IDs and procedural tile coverage). */
  reset(): void {
    this.hasActiveAnimations = false;
    this.hasShadowCasters = false;
    this.hasMovingShadowCasters = false;
    this.staticShadowCasters = [];
    this.drawnModelIDs = new Set();
    this.drawnModelPrimaryOsmIds = new Set();
    this.replacedBuildings = ReplacedBuildings.none;
    this.hasDrawnModels = false;
    this.isRising = false;
  }
}
