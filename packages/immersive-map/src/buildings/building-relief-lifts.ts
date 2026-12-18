// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import type { GroundReliefFrame } from "../tile/relief/frame/ground-relief-frame.ts";
import { type Tile, tileKey, tileParentAt, tilesShareGround } from "../tile/tile.ts";

/** What the lifts read of a tile: its buildings' anchors by ordinal, x and y two by two in the tile's render units (y up, 0 to 4096). */
export interface BuildingAnchorTile {
  readonly tile: Tile;
  readonly buildingAnchors: Float32Array;
}

/** A map tile the frame draws, as the lifts read it: its tile and the terrain its ground rises by (`PlaceTile.displacement`). */
export interface LiftingGround {
  readonly resident: { readonly tile: Tile };
  readonly displacement: Tile | undefined;
}

/** One tile's lifts: the terrain's metres under each building's anchor, and the terrain they were read from. */
export interface BuildingLifts {
  readonly metres: Float32Array;
  readonly terrainId: number;
  readonly revision: number;
}

/**
 * The terrain tile the ground under a building tile rises by: the finest
 * over the whole tile among the map tiles drawn there, which may be of
 * another zoom. `undefined` where the ground lies on the plane.
 */
export function displacementUnder(tile: Tile, ground: readonly LiftingGround[]): Tile | undefined {
  let finest: Tile | undefined;
  for (const { resident, displacement } of ground) {
    if (displacement === undefined || (finest !== undefined && displacement.z <= finest.z) || !tilesShareGround(resident.tile, tile)) continue;
    const over = tileParentAt(tile, displacement.z);
    if (over !== undefined && tileKey(over) === tileKey(displacement)) finest = displacement;
  }
  return finest;
}

/**
 * The buildings' lifts over the ground relief, a port of the Swift
 * `BuildingReliefLifts`: for each drawn building tile, the terrain's height
 * under each volume's anchor, in the terrain's metres, which the extruded
 * vertex stage reads by the volume's ordinal (tile-extruded.wgsl,
 * `kExtrudedRelief`). Buildings on a slope stand level at the height of
 * their anchor. Metres, not world units, which change with the zoom, and
 * not as drawn, which changes with the relief's fade: the drawer binds the
 * units a metre rises by this frame beside them.
 *
 * A tile's lifts are made once, when its terrain arrives or changes (a weld,
 * `GroundReliefTile.revision`), and kept while the tile draws with the same
 * terrain. The tile is named by its object, so a tile allocated where a
 * released one was is not handed the old lifts.
 */
export class BuildingReliefLifts<R extends BuildingAnchorTile> {
  private byTile = new Map<R, BuildingLifts>();

  /**
   * The lifts of each building tile, index-aligned with `tiles`, at the
   * heights the ground under them is drawn at (`ground`, the map tiles of
   * the frame): `undefined` for one whose terrain is not in. With no relief
   * every entry is `undefined` and the cache is let go.
   */
  update(tiles: readonly R[], ground: readonly LiftingGround[], relief: GroundReliefFrame | undefined): (BuildingLifts | undefined)[] {
    if (relief === undefined || !relief.isActive) {
      this.byTile.clear();
      return tiles.map(() => undefined);
    }
    const kept = new Map<R, BuildingLifts>();
    const lifts = tiles.map((tile) => {
      const anchors = tile.buildingAnchors;
      const displacement = anchors.length === 0 ? undefined : displacementUnder(tile.tile, ground);
      const under = displacement === undefined ? undefined : relief.relief(tile.tile, displacement);
      if (under === undefined) return undefined;
      const cached = this.byTile.get(tile) ?? kept.get(tile);
      if (cached !== undefined && cached.terrainId === under.terrain.id && cached.revision === under.terrain.revision) {
        kept.set(tile, cached);
        return cached;
      }
      const metres = new Float32Array(anchors.length / 2);
      for (let index = 0; index < metres.length; index++) {
        // The anchor is render space (y up), the terrain's v grows from the north edge.
        metres[index] = under.metresAtTileUV(anchors[index * 2]! / 4096, (4096 - anchors[index * 2 + 1]!) / 4096);
      }
      const made = { metres, terrainId: under.terrain.id, revision: under.terrain.revision };
      kept.set(tile, made);
      return made;
    });
    this.byTile = kept;
    return lifts;
  }
}
