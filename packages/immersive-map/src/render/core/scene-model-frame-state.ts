// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * What the models tell the rest of a frame, a port of the Swift
 * `SceneModelFrameState`, `ReplacedBuildings` and `StaticModelCasterKey`
 * (`FrameContextSharedState`): the map's buildings the drawn models stand
 * in for, the model tiles still on their way (the buildings under them
 * wait), and what the models cast into the shadow map. It lives in Render
 * because both the models and the buildings read it, and neither reaches
 * into the other.
 */

import type { ShadowCasterKeyPlacement } from "../../shadows/shadow-map-reuse-controller.ts";
import { modelTileDetails, modelTileDetailZoom } from "../../scene-models/model-tiles/model-tile-detail.ts";
import { quarterChild } from "../../tile/tile-quarters.ts";
import { type Tile, tileCovers, tileFromKey, tileKey, tileParentAt } from "../../tile/tile.ts";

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
 * over each frame and the model tiles' subsystem adds to it, both before
 * the buildings update.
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
   * The map's own buildings this frame leaves out. A building is named
   * only once its model is loaded and shown, so there is never a frame
   * with neither.
   */
  replacedBuildings: ReplacedBuildings = ReplacedBuildings.none;
  /** At least one model draws in the world pass this frame. */
  hasDrawnModels = false;
  /**
   * The model tiles still on their way this frame with nothing drawn in
   * their place, by `tileKey`, each of the zoom of its level of detail
   * (`modelTileDetailZoom`): the buildings under them wait, so the ones a
   * model stands in for are left out from their first frame instead of
   * standing until the model comes. A tile whose ground another level's
   * tiles draw meanwhile is not here: those models have the buildings out
   * already.
   */
  pendingModelTiles: ReadonlySet<string> = new Set();
  /**
   * The zoom of the frame's finest map tiles
   * (`VisibleContentState.tileZoomLevel`), infinite while the models are
   * not raised: a map tile of it stands for its ground at the finer levels'
   * zooms too.
   */
  baseMapZoom = Number.POSITIVE_INFINITY;

  /**
   * Whether a model tile over a map tile's ground is still on its way: the
   * one the map tile lies in, of any level of detail, or, for a map tile of
   * the frame's base zoom, one of the finer model tiles under it, which that
   * map tile asked for (`wantedModelTiles`). Any other map tile coarser than
   * the model tile does not wait for it, as a map tile coarser than every
   * level never did.
   */
  isModelTilePending(mapTile: Tile): boolean {
    if (this.pendingModelTiles.size === 0) return false;
    if (mapTile.z >= this.baseMapZoom) {
      for (const key of this.pendingModelTiles) if (tileCovers(mapTile, tileFromKey(key))) return true;
    }
    return modelTileDetails.some((detail) => {
      const parent = tileParentAt(mapTile, modelTileDetailZoom(detail));
      return parent !== undefined && this.pendingModelTiles.has(tileKey(parent));
    });
  }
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

  /** Effective replaced buildings combining ModelArchive replacements and `appHiddenOsmIds`. */
  replacedBuildingsWithAppHidden(): ReplacedBuildings {
    return this.appHiddenOsmIds.size === 0 ? this.replacedBuildings : this.replacedBuildings.withGlobalHiddenIds(this.appHiddenOsmIds);
  }

  /**
   * Returns the subset of `quarters` (4-bit mask) for `mapTile` NOT covered by
   * `proceduralCoveredTiles`. Returns 0 when the tile itself or an ancestor is
   * covered, and clears any quarter whose z+1 child tile is covered.
   */
  uncoveredBuildingQuarters(mapTile: Tile, quarters: number): number {
    const covered = this.proceduralCoveredTiles;
    if (covered.size === 0 || quarters === 0) return quarters;
    if (covered.has(tileKey(mapTile))) return 0;
    for (let z = mapTile.z - 1; z >= 0; z--) {
      const parent = tileParentAt(mapTile, z);
      if (parent !== undefined && covered.has(tileKey(parent))) return 0;
    }
    let remaining = quarters;
    for (let q = 0; q < 4; q++) {
      if ((remaining & (1 << q)) === 0) continue;
      if (covered.has(tileKey(quarterChild(mapTile, q)))) {
        remaining &= ~(1 << q);
      }
    }
    return remaining;
  }

  /**
   * Sorted unique list of building IDs currently replaced by `ModelArchive`
   * (excluding `appHiddenOsmIds`), so apps can hide duplicate procedural
   * buildings and props where ModelArchive meshes are active.
   */
  modelArchiveReplacedOsmIds(): number[] {
    if (this.replacedBuildings.byMapTileZoom.size === 0) return [];
    const merged = new Set<number>();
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
    this.replacedBuildings = ReplacedBuildings.none;
    this.hasDrawnModels = false;
    this.pendingModelTiles = new Set();
    this.baseMapZoom = Number.POSITIVE_INFINITY;
    this.isRising = false;
  }
}
