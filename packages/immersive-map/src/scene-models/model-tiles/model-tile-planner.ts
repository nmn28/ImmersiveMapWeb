// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Decides which level of detail a frame shows and which model tiles it
 * draws while the tiles of that level are still on their way, a port of the
 * Swift `ModelTilePlanner`.
 *
 * The level is the camera zoom's (`ModelArchiveSettings.minimumZoom`,
 * `mediumDetailZoom`, `highDetailZoom`), one for the whole frame. The frame
 * asks the store for the tiles of that level alone. Until they are loaded
 * the ground keeps the models it had: a wanted tile still on its way is
 * drawn as the loaded tile of a coarser level it lies in, or as the loaded
 * tiles of a finer level that lie in it, and the swap is one frame, with no
 * frame of bare ground and none of a model drawn twice. What the last
 * frame showed stays: a coarser tile stands in only where it was on
 * screen, or where nothing under it was, so the camera going from the
 * middle level to the full one keeps the middle level's models meanwhile,
 * never the lightest ones.
 *
 * No ground is drawn twice because the levels are a pyramid: a tile holds
 * the models of the tiles under it and no others (`ModelTileDetail`). So a
 * coarser tile standing in for one wanted tile stands in for every wanted
 * tile under it, the loaded ones among them, until all of them are in, and
 * then gives way to them at once.
 *
 * Pure functions over tiles, with no mesh and no store: the subsystem hands
 * in what the store answered.
 */

import { type VisibleTile, visibleTileKey } from "../../tile/placement/place-tile.ts";
import { type Tile, tileCovers, tileKey, tileParentAt, tilesShareGround } from "../../tile/tile.ts";
import { type ModelTileDetail, modelTileDetailRank, modelTileDetails, modelTileDetailZoom } from "./model-tile-detail.ts";

/** What the store says of a wanted tile: on the GPU, on its way, or not coming this frame (the archive has no models there, or the tile failed and waits out its retry). */
export type ModelTileState = "ready" | "pending" | "absent";

/** The zooms a frame's level is chosen by (`ModelArchiveSettings`). */
export interface ModelTileDetailZooms {
  readonly minimumZoom: number;
  readonly mediumDetailZoom: number;
  readonly highDetailZoom: number;
  readonly detailSwitchMargin: number;
}

export interface ModelTilePlan {
  /** The tiles the frame draws, each in its copy of the world: the wanted ones that are loaded, and the tiles of other levels drawn in place of the ones that are not. */
  readonly drawn: VisibleTile[];
  /** The wanted tiles still on their way with nothing drawn in their place, by `tileKey`: the map's buildings under them wait (`SceneModelFrameState.pendingModelTiles`). */
  readonly waiting: Set<string>;
}

/**
 * The level of detail at a camera zoom. `current` is the level the last
 * frame showed: the camera has to go `detailSwitchMargin` back under a
 * level's zoom before the level before it returns, so a camera resting on
 * that zoom does not swap the two with every small move. Below
 * `minimumZoom` the answer is the level that zoom shows: its tiles are the
 * ones to have loaded when the camera arrives.
 */
export function modelTileDetailAtZoom(zoom: number, current: ModelTileDetail | undefined, settings: ModelTileDetailZooms): ModelTileDetail {
  const level = (z: number): ModelTileDetail => (z >= settings.highDetailZoom ? "high" : z >= settings.mediumDetailZoom ? "medium" : "low");
  const at = Math.max(zoom, settings.minimumZoom);
  const reached = level(at);
  if (current === undefined) return reached;
  if (modelTileDetailRank(reached) > modelTileDetailRank(current)) return reached;
  const kept = level(at + Math.max(settings.detailSwitchMargin, 0));
  return modelTileDetailRank(kept) < modelTileDetailRank(current) ? kept : current;
}

/**
 * The zoom of the tiles to ask for at a level: the level's own, or of the
 * nearest level the archive holds when it was baked without this one
 * (`missingZooms`, what the store has found so far), a finer one before a
 * coarser. `undefined` for an archive with no level at all.
 */
export function modelTileZoomOfDetail(detail: ModelTileDetail, missingZooms: ReadonlySet<number>): number | undefined {
  const rank = modelTileDetailRank(detail);
  const finer = modelTileDetails.filter((d) => modelTileDetailRank(d) >= rank);
  const coarser = modelTileDetails.filter((d) => modelTileDetailRank(d) < rank).reverse();
  return [...finer, ...coarser].map(modelTileDetailZoom).find((zoom) => !missingZooms.has(zoom));
}

/**
 * The frame's draws. `wanted` are the tiles the frame asked the store for,
 * all of one level's zoom, and `state` the store's answer for each.
 * `holdIfLoaded` says whether a tile of another level is on the GPU, and
 * holds it for the frame if so (`ModelTileStore.heldMesh`): nothing is
 * loaded for a stand-in. `shown` is what the last frame drew
 * (`ModelTilePlan.drawn`): a coarser tile does not take
 * the place of the finer ones on screen.
 */
export function planModelTiles(
  wanted: readonly VisibleTile[],
  state: (tile: Tile) => ModelTileState,
  holdIfLoaded: (tile: Tile) => boolean,
  shown: readonly VisibleTile[] = [],
): ModelTilePlan {
  const plan: ModelTilePlan = { drawn: [], waiting: new Set() };
  const zoom = wanted[0]?.tile.z;
  if (zoom === undefined) return plan;
  const coarsestZoom = Math.min(modelTileDetailZoom("low"), zoom);
  const finestZoom = Math.max(modelTileDetailZoom("high"), zoom);
  const shownKeys = new Set(shown.map(visibleTileKey));

  /** Whether the last frame showed a tile finer than `node` on its ground, in its copy of the world. */
  const hasShownTile = (node: VisibleTile): boolean =>
    shown.some((tile) => tile.worldWrap === node.worldWrap && tile.tile.z > node.tile.z && tileCovers(node.tile, tile.tile));

  /** The loaded tiles of the finer levels inside a tile that is not loaded, the nearest level first. False when there are none. */
  const drawFiner = (node: VisibleTile): boolean => {
    if (node.tile.z >= finestZoom) return false;
    let drewAny = false;
    for (let dy = 0; dy <= 1; dy++) {
      for (let dx = 0; dx <= 1; dx++) {
        const child: VisibleTile = { tile: { x: node.tile.x * 2 + dx, y: node.tile.y * 2 + dy, z: node.tile.z + 1 }, worldWrap: node.worldWrap };
        if (holdIfLoaded(child.tile)) {
          plan.drawn.push(child);
          drewAny = true;
        } else if (drawFiner(child)) {
          drewAny = true;
        }
      }
    }
    return drewAny;
  };

  /** The draws over the ground of `node`, a tile of the wanted zoom or a coarser tile the wanted `members` lie in. */
  const draw = (node: VisibleTile, members: readonly VisibleTile[]): void => {
    if (node.tile.z === zoom) {
      const answer = state(node.tile);
      if (answer === "ready") plan.drawn.push(node);
      else if (answer === "pending" && !drawFiner(node)) plan.waiting.add(tileKey(node.tile));
      return;
    }
    // Every wanted tile here has its answer: they draw, and a coarser tile
    // over them has nothing left to stand in for.
    if (members.every((member) => state(member.tile) !== "pending")) {
      for (const member of members) if (state(member.tile) === "ready") plan.drawn.push(member);
      return;
    }
    // The tile on screen stays. A finer one on screen under it stays too,
    // the coarser tile standing in only on ground nothing was shown on.
    if ((shownKeys.has(visibleTileKey(node)) || !hasShownTile(node)) && holdIfLoaded(node.tile)) {
      plan.drawn.push(node);
      return;
    }
    for (const [child, childMembers] of groups(members, node.tile.z + 1)) draw(child, childMembers);
  };

  for (const [root, members] of groups(wanted, coarsestZoom)) draw(root, members);
  return plan;
}

/** Coarsest camera zoom at which distant-horizon landmarks (`lmk_*`) draw at z14. */
export const LANDMARK_MINIMUM_ZOOM = 12;

/** Distant-horizon landmark visibility radius in metres (≥4.5 km). */
export const LANDMARK_VIEW_DISTANCE_METERS = 5500;

/**
 * Plans z14 landmark-horizon tiles covering `radiusMeters` (default 5.5 km,
 * ≥4.5 km) around `(centerLatDeg, centerLonDeg)`, deduplicated against any
 * tile in `nearWanted` sharing the same ground so landmarks never double-draw.
 */
export function landmarkHorizonTiles(
  centerLatDeg: number,
  centerLonDeg: number,
  worldWrap: number,
  nearWanted: readonly VisibleTile[],
  radiusMeters: number = LANDMARK_VIEW_DISTANCE_METERS,
): VisibleTile[] {
  if (!Number.isFinite(centerLatDeg) || !Number.isFinite(centerLonDeg) || !(radiusMeters > 0)) {
    return [];
  }
  const zoom = modelTileDetailZoom("low"); // z14
  const n = 1 << zoom;
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, centerLatDeg));
  const latRad = (clampedLat * Math.PI) / 180;
  const cx = ((centerLonDeg + 180) / 360) * n;
  const cy = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;

  // Slippy z14 tile width in metres at this latitude.
  const tileMeters = Math.max(1, (40_075_016.686 * Math.cos(latRad)) / n);
  const tileRadius = Math.min(8, Math.max(1, Math.ceil(radiusMeters / tileMeters)));
  const maxDistSq = (radiusMeters / tileMeters + Math.SQRT1_2) ** 2;

  const centerX = Math.floor(cx);
  const centerY = Math.floor(cy);
  const out: VisibleTile[] = [];
  for (let dy = -tileRadius; dy <= tileRadius; dy++) {
    const ty = centerY + dy;
    if (ty < 0 || ty >= n) continue;
    for (let dx = -tileRadius; dx <= tileRadius; dx++) {
      if (dx * dx + dy * dy > maxDistSq) continue;
      const rawX = centerX + dx;
      const wrappedX = ((rawX % n) + n) % n;
      const wrapOffset = Math.floor(rawX / n);
      const candidate: VisibleTile = { tile: { x: wrappedX, y: ty, z: zoom }, worldWrap: worldWrap + wrapOffset };
      if (nearWanted.some((near) => near.worldWrap === candidate.worldWrap && tilesShareGround(near.tile, candidate.tile))) {
        continue;
      }
      out.push(candidate);
    }
  }
  return out;
}

/** The tiles grouped by the tile of `zoom` each lies in, in its copy of the world, the groups in the order their first tile came in. */
function groups(tiles: readonly VisibleTile[], zoom: number): [VisibleTile, VisibleTile[]][] {
  const byKey = new Map<string, [VisibleTile, VisibleTile[]]>();
  for (const tile of tiles) {
    const parent = tileParentAt(tile.tile, zoom);
    if (parent === undefined) continue;
    const key: VisibleTile = { tile: parent, worldWrap: tile.worldWrap };
    const id = visibleTileKey(key);
    let group = byKey.get(id);
    if (group === undefined) {
      group = [key, []];
      byKey.set(id, group);
    }
    group[1].push(tile);
  }
  return [...byKey.values()];
}
