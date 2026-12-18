// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The building coverage as the engine asks the core for it (the Swift
// `BuildingCoveragePlannerTests` are the core's): the tiles go over the
// border and come back whole, and a change of zoom leaves no frame without
// buildings.

import { describe, expect, test } from "vitest";
import type { VisibleTile } from "../tile/placement/place-tile.ts";
import { quartersAll } from "../tile/tile-quarters.ts";
import { type Tile, tileKey } from "../tile/tile.ts";
import { type BuildingTileState, coarsestRaisedZoom, placeBuildingTiles, wantedBuildingTiles } from "./building-coverage.ts";

const v = (z: number, x: number, y: number, worldWrap = 0): VisibleTile => ({ tile: { z, x, y }, worldWrap });
const parent = v(14, 10706, 7004);
const children = [v(15, 21412, 14008), v(15, 21413, 14008), v(15, 21412, 14009), v(15, 21413, 14009)];
const stateOf =
  (ready: VisibleTile[], empty: VisibleTile[] = []) =>
  (tile: Tile): BuildingTileState => {
    const among = (list: VisibleTile[]) => list.some((s) => tileKey(s.tile) === tileKey(tile));
    return among(ready) ? "ready" : among(empty) ? "empty" : "absent";
  };
const none = (): Tile[] => [];

describe("wantedBuildingTiles", () => {
  test("asks for the buildings' own zooms, a deeper target for the deepest, none under 13 or off the flat map", () => {
    expect(wantedBuildingTiles([v(13, 5353, 3502), v(14, 10707, 7005, 1)], true)).toEqual([v(13, 5353, 3502), v(14, 10707, 7005, 1)]);
    expect(wantedBuildingTiles([v(16, 42824, 28016), v(16, 42825, 28017)], true)).toEqual([v(15, 21412, 14008)]);
    expect(wantedBuildingTiles([v(12, 2676, 1751)], true)).toEqual([]);
    expect(wantedBuildingTiles([parent], false)).toEqual([]);
  });

  test("buildings rise from 13 on for a camera that raises them there", () => {
    expect(coarsestRaisedZoom(13)).toBe(13);
  });
});

describe("placeBuildingTiles", () => {
  test("the tiles that are in draw, the empty ones do not, and nothing held is asked for", () => {
    const placed = placeBuildingTiles(children, stateOf(children.slice(0, 3), [children[3]!]), [], () => {
      throw new Error("asked for what is held");
    });
    expect(placed).toEqual(children.slice(0, 3).map((placeIn) => ({ placeIn, quarters: quartersAll })));
  });

  test("zooming in, the coarser tile keeps the ground of the tiles on their way, and no building draws twice", () => {
    const placed = placeBuildingTiles(children, stateOf([children[0]!]), [parent], () => [parent.tile, children[0]!.tile]);
    expect(placed.length).toBeGreaterThan(0);
    const coarse = placed.find((p) => p.placeIn.tile.z === 14)!;
    expect(coarse.placeIn).toEqual(parent);
    const finer = placed.filter((p) => p.placeIn.tile.z === 15);
    expect(finer.length === 0 ? coarse.quarters : coarse.quarters & 1, "one tile a piece of ground").toBe(finer.length === 0 ? quartersAll : 0);
    expect(placeBuildingTiles(children, stateOf(children), [parent], none).map((p) => p.placeIn)).toEqual(children);
  });

  test("zooming out, the finer tiles stand until the coarser one is in", () => {
    const held = children.map((c) => c.tile);
    const waiting = placeBuildingTiles([parent], stateOf([]), children, () => held);
    expect(new Set(waiting.map((p) => tileKey(p.placeIn.tile)))).toEqual(new Set(held.map(tileKey)));
    expect(placeBuildingTiles([parent], stateOf([parent]), children, () => held)).toEqual([{ placeIn: parent, quarters: quartersAll }]);
  });
});
