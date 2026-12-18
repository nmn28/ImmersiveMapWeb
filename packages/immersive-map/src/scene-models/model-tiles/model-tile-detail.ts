// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The levels of detail a model archive holds its models at, the coarsest
 * first, a port of the Swift `ModelTileDetail`. Each level is the tiles of
 * one zoom of the archive: a model is in the tile of that zoom its origin
 * lies in, once per level, so the levels are a pyramid over the same ground
 * and a tile of a coarser level holds the models of the four tiles under it
 * in the next one, made lighter.
 *
 * A map shows one level at a time, chosen by the camera's zoom, and asks
 * for the tiles of that level's zoom alone. The levels go deeper than the
 * map's own tiles may: the models of zoom 16 lie under map tiles of zoom
 * 15, the deepest a map archive usually holds, and the map asks for them
 * under its deepest tiles all the same. A baker writes a model into
 * each level it has a mesh for, with the same id and the same origin in
 * every one: the map swaps a tile for the tiles
 * over the same ground and expects the same models there.
 *
 * An archive need not hold every level. The zoom range in the archive's
 * header says which it has, and a map shows the nearest level the archive
 * holds in place of a missing one, so an archive of the `high` level alone
 * draws as it always did.
 */
export type ModelTileDetail = "low" | "medium" | "high";

/** The levels, the coarsest first: `low` the lightest models, for the zooms a city is seen whole at, `high` the models in full. */
export const modelTileDetails: readonly ModelTileDetail[] = ["low", "medium", "high"];

const tileZooms: Readonly<Record<ModelTileDetail, number>> = { low: 14, medium: 15, high: 16 };

/** The zoom of the archive's tiles that hold a level. */
export function modelTileDetailZoom(detail: ModelTileDetail): number {
  return tileZooms[detail];
}

/** The level whose tiles are of `tileZoom`, `undefined` for a zoom no level is at. */
export function modelTileDetailOfZoom(tileZoom: number): ModelTileDetail | undefined {
  return modelTileDetails.find((detail) => tileZooms[detail] === tileZoom);
}

/** A level's place among the levels: a coarser one is lower. */
export function modelTileDetailRank(detail: ModelTileDetail): number {
  return modelTileDetails.indexOf(detail);
}
