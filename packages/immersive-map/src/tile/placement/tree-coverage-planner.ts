// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { type TileSettings, resolvedMaximumZoomLevel } from "../../configuration/tile-settings.ts";
import { quarterChild, quarterCount, quartersAll } from "../tile-quarters.ts";
import { tileParentAt } from "../tile.ts";
import { makePlaceTile, type PlaceTile, type ResidentTile, type VisibleTile, visibleTileKey } from "./place-tile.ts";
import { PlaceTilesContext } from "./place-tiles-context.ts";

/** What the tree coverage needs of a resident tile past its identity. */
export interface TreeSourceTile extends ResidentTile {
  /**
   * Whether the tile keeps its trees by quarters (`TileQuarters`), as a tile
   * coarser than the tileset's deepest zoom does: the Swift engine's
   * non-empty `treeQuarterStarts`.
   */
  readonly keepsTreesByQuarters: boolean;
}

/** The settings `minimumSourceZoom` reads. Structural, so `ImmersiveMapSettings` passes. */
export interface TreeSourceZoomSettings {
  readonly scene: { readonly trees: { readonly isEnabled: boolean }; readonly extrusion: { readonly buildingsMinimumZoom: number } };
  readonly tiles: Pick<TileSettings, "coverage" | "network">;
}

/**
 * The coarsest tile zoom that may carry trees, one finer than the
 * buildings': the parser's lattice is laid for it, and a tile coarser than
 * this would parse thousands of trees no camera is near enough to see.
 */
const coarsestZoom = 14;

/**
 * The flat map's tree coverage: which map tiles draw their trees this frame,
 * a port of the Swift `TreeCoveragePlanner`.
 *
 * The trees follow the ground. Every tile the ground shows this frame
 * (`buildPlacements`), in its own slot or standing in, whose zoom is the
 * trees' zoom or finer (`minimumSourceZoom`), draws its trees in its own
 * square. Where two of them overlap (a tile standing in for its loading
 * children over ground some of them already show, a far ring's coarse tile
 * reaching under a nearer ring's finer tiles) the finer one draws: a tile
 * coarser than the tileset's deepest zoom keeps its trees by quarters
 * (`TileQuarters`), and draws only the quarters whose child is not there
 * (`PlaceTile.quarters`). So no tree draws twice, and no ground the coarse
 * tile covers is left without them. A tile kept whole that a finer tile lies
 * under draws whole and the finer one waits, as does a tile under a coarser
 * one's drawn quarter. The planner never demands a tile.
 *
 * The camera zoom the trees draw from is the settings'
 * (`TreeSettings.minimumZoom`), read each frame.
 */
export const TreeCoveragePlanner = {
  coarsestZoom,

  /**
   * The coarsest tile zoom that carries trees: the zoom of the tiles a
   * camera at `ExtrusionSettings.buildingsMinimumZoom` targets, within the
   * tileset's zooms and never coarser than `coarsestZoom`. A tile without
   * trees standing in for tiles with them would open a hole in a wood with
   * every move of the camera. The parser places no tree in a coarser tile.
   * Null with the trees off.
   */
  minimumSourceZoom(settings: TreeSourceZoomSettings): number | null {
    if (!settings.scene.trees.isEnabled) return null;
    const minimumZoom = settings.scene.extrusion.buildingsMinimumZoom;
    const wanted = Number.isFinite(minimumZoom) ? Math.floor(Math.max(minimumZoom, 0)) : Number.MAX_SAFE_INTEGER;
    return Math.max(coarsestZoom, Math.min(wanted, resolvedMaximumZoomLevel(settings.tiles)));
  },

  /**
   * `groundPlacements` are the frame's ground placements (`buildPlacements`).
   * `onFlatMap` is false on the globe, where no tree stands. `minimumZoom`
   * is the coarsest tile zoom that carries trees (`minimumSourceZoom`), null
   * with the trees off.
   */
  plan<R extends TreeSourceTile>(groundPlacements: readonly PlaceTile<R>[], onFlatMap: boolean, minimumZoom: number | null): PlaceTilesContext<R> {
    if (!onFlatMap || minimumZoom === null) return PlaceTilesContext.empty();
    const floorZoom = minimumZoom;
    // The tiles the ground shows, by the world copy they show in.
    const sources = new Map<string, { readonly square: VisibleTile; readonly resident: R }>();
    for (const placement of groundPlacements) {
      if (placement.resident.tile.z < floorZoom) continue;
      const square: VisibleTile = { tile: placement.resident.tile, worldWrap: placement.placeIn.worldWrap };
      sources.set(visibleTileKey(square), { square, resident: placement.resident });
    }
    // From the coarsest down, so a tile knows what its ancestors draw: the
    // ground a tile drawn whole takes, and the squares of the quarters drawn.
    const takenWhole = new Set<string>();
    const takenQuarters = new Set<string>();
    const result: PlaceTile<R>[] = [];
    const ordered = [...sources.values()].sort((lhs, rhs) => lhs.square.tile.z - rhs.square.tile.z);
    for (const { square, resident } of ordered) {
      let isTaken = false;
      for (let zoom = square.tile.z - 1; zoom >= floorZoom && !isTaken; zoom--) {
        const ancestor = tileParentAt(square.tile, zoom);
        if (ancestor === undefined) continue;
        const ground = visibleTileKey({ tile: ancestor, worldWrap: square.worldWrap });
        isTaken = takenWhole.has(ground) || takenQuarters.has(ground);
      }
      if (isTaken) continue;
      let quarters = quartersAll;
      if (!resident.keepsTreesByQuarters) {
        takenWhole.add(visibleTileKey(square));
      } else {
        // A quarter whose child the ground shows is the child's.
        for (let quarter = 0; quarter < quarterCount; quarter++) {
          const child = visibleTileKey({ tile: quarterChild(square.tile, quarter), worldWrap: square.worldWrap });
          if (sources.has(child)) quarters &= ~(1 << quarter);
          else takenQuarters.add(child);
        }
        if (quarters === 0) continue;
      }
      result.push(makePlaceTile(resident, square, { quarters }));
    }
    result.sort((lhs, rhs) => {
      const a = lhs.placeIn;
      const b = rhs.placeIn;
      if (a.worldWrap !== b.worldWrap) return a.worldWrap - b.worldWrap;
      if (a.tile.z !== b.tile.z) return a.tile.z - b.tile.z;
      if (a.tile.x !== b.tile.x) return a.tile.x - b.tile.x;
      return a.tile.y - b.tile.y;
    });
    return { tilePlacements: result };
  },
} as const;
