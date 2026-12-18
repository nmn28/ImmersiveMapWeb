// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Which building tiles a frame wants and draws, and their roofs: the core's
 * own rules (`map_frame::buildings`, the Swift `BuildingCoveragePlanner` and
 * `BuildingRoofCoverage`) in the frame's Wasm, over the engine's squares.
 *
 * A wanted tile still on its way is drawn as the tile of another zoom that
 * was on screen, finer or coarser, so a change of zoom leaves no frame
 * without buildings and none with one drawn twice. A coarser tile standing
 * in for some of its four leaves out the quarters of those that are in.
 */

import { type BuildingRoofCoverage, coarsestRaisedBuildingZoom, placeBuildingTiles as placeTiles, wantedBuildingTiles as wantTiles } from "../wasm/frame_wasm/frame_wasm.js";
import type { VisibleTile } from "../tile/placement/place-tile.ts";
import type { Tile } from "../tile/tile.ts";

export { BuildingRoofCoverage } from "../wasm/frame_wasm/frame_wasm.js";

/** What the labels read of the roofs. */
export type BuildingRoofs = Pick<BuildingRoofCoverage, "isEmpty" | "roofOfLabel">;

/** What the store says of a wanted tile: on the GPU, known to have no buildings, or not in (on its way, or waiting out a retry). */
export type BuildingTileState = "ready" | "empty" | "absent";

/** One draw: a building tile in its own square, and its quarters that draw (`TileQuarters`). */
export interface BuildingPlacement {
  readonly placeIn: VisibleTile;
  readonly quarters: number;
}

const stateCodes: Readonly<Record<BuildingTileState, number>> = { ready: 0, empty: 1, absent: 2 };

function flat(squares: readonly VisibleTile[]): Int32Array {
  const values = new Int32Array(squares.length * 4);
  squares.forEach(({ tile, worldWrap }, i) => values.set([tile.z, tile.x, tile.y, worldWrap], i * 4));
  return values;
}

const square = (values: Int32Array, at: number): VisibleTile => ({ tile: { z: values[at]!, x: values[at + 1]!, y: values[at + 2]! }, worldWrap: values[at + 3]! });

/** The coarsest tile zoom whose buildings rise, for a camera that raises them from `minimumZoom` on. The far ground of a tilted view is in coarser tiles, and its buildings lie flat. */
export function coarsestRaisedZoom(minimumZoom: number): number {
  return coarsestRaisedBuildingZoom(minimumZoom);
}

/** The building tiles under the frame's targets, in the targets' order, each once. None off the flat map. */
export function wantedBuildingTiles(targets: readonly VisibleTile[], onFlatMap: boolean): VisibleTile[] {
  if (!onFlatMap || targets.length === 0) return [];
  const wanted = wantTiles(flat(targets), onFlatMap);
  return Array.from({ length: wanted.length / 4 }, (_, i) => square(wanted, i * 4));
}

/** The frame's draws. `shown` are the squares the last frame drew, and `held` every building tile on the GPU, asked for only when a wanted one is not in. */
export function placeBuildingTiles(wanted: readonly VisibleTile[], state: (tile: Tile) => BuildingTileState, shown: readonly VisibleTile[], held: () => readonly Tile[]): BuildingPlacement[] {
  if (wanted.length === 0) return [];
  const states = Uint8Array.from(wanted, ({ tile }) => stateCodes[state(tile)]);
  const standIns = states.includes(stateCodes.absent) ? held() : [];
  const placed = placeTiles(flat(wanted), states, flat(shown), Int32Array.from(standIns.flatMap(({ z, x, y }) => [z, x, y])));
  return Array.from({ length: placed.length / 5 }, (_, i) => ({ placeIn: square(placed, i * 5), quarters: placed[i * 5 + 4]! }));
}
