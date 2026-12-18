// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { deepFreeze, mergeOptions } from "./deep.ts";
import type { Options } from "./deep.ts";

/**
 * Where the tiles of the map's buildings come from: each at an address of
 * its own, or all of them in one PMTiles archive
 * (`ImmersiveMapSettings.buildingTiles`).
 *
 * A tile is MVT with one layer, `buildings`, of polygons, at zooms 13, 14
 * and 15. At zooms 13 and 14 the buildings of a block may be one shape, and
 * one with a model is always a shape of its own. At zoom 15 each building
 * is. A shape's id is its OSM element as the map's own tiles have it, which
 * is how a name finds the roof it stands on. Its tags:
 *
 * - `kind`: `building`, or `building_part` for a part of one.
 * - `height`, `min_height`: where it ends and starts, metres over the
 *   ground. Either may be absent.
 * - `model`: the id of the model that stands in for it, letter for letter as
 *   the model tiles have it. Absent for a building with none.
 */
export type ImmersiveMapBuildingTileSource =
  | {
      /**
       * A tile by its address: a URL over HTTP(S) with `{z}`, `{x}` and
       * `{y}` in it, in the XYZ scheme. HTTP 204 is a tile with no
       * buildings. A query string is sent as written, so a key can live
       * there.
       */
      readonly tileURLTemplate: string;
    }
  | {
      /**
       * One PMTiles v3 archive, read over HTTP(S) range requests. A query
       * string is sent as written, so a key can live there.
       */
      readonly archiveURL: string;
    };

/**
 * Where the map's buildings come from: tiles of their own, zooms 13 to 15,
 * read apart from the map's tiles and from the models'
 * (`ModelArchiveSettings`). From zoom 13 on the buildings of the map's own
 * tiles are never drawn, so a map with no source here stands no building
 * there. Under zoom 13 the map's tiles still paint theirs flat.
 *
 * A building may name the model that stands in for it. While that model is
 * drawn the building is not, and in every other case it is drawn as any
 * other.
 */
export interface BuildingTilesSettings {
  /**
   * The tiles by their address, a URL with `{z}`, `{x}` and `{y}` in it
   * (`ImmersiveMapBuildingTileSource`). Null with no `archiveURL` is a map
   * without buildings from zoom 13 on.
   */
  readonly tileURLTemplate: string | null;
  /** The tiles in one PMTiles archive, read in place of the addresses. Null reads the addresses. */
  readonly archiveURL: string | null;
  /** HTTP header fields added to every request, for credentials that travel as headers. */
  readonly requestHeaders: Readonly<Record<string, string>>;
  /**
   * The GPU memory the loaded building tiles may hold. The tiles in view
   * stay whatever they cost. The ones left behind stay too, for a quick
   * return, until the total passes this budget, and then the longest unused
   * go first.
   */
  readonly memoryBudgetInBytes: number;
  /** The byte quota of the building tiles kept on disk, where a tile seen before comes back from without the network. */
  readonly diskCacheSizeInBytes: number;
}

/** The source the settings name, the archive before the addresses, null for none. */
export function buildingTileSource(settings: BuildingTilesSettings): ImmersiveMapBuildingTileSource | null {
  if (settings.archiveURL !== null) return { archiveURL: settings.archiveURL };
  return settings.tileURLTemplate === null ? null : { tileURLTemplate: settings.tileURLTemplate };
}

/** `base` pointed at `source`, with the headers its requests carry. */
export function withBuildingTileSource(
  base: BuildingTilesSettings,
  source: ImmersiveMapBuildingTileSource | null,
  requestHeaders: Readonly<Record<string, string>>,
): BuildingTilesSettings {
  return deepFreeze({
    ...base,
    tileURLTemplate: source !== null && "tileURLTemplate" in source ? source.tileURLTemplate : null,
    archiveURL: source !== null && "archiveURL" in source ? source.archiveURL : null,
    requestHeaders,
  });
}

/** `base` with the fields given set in place. */
export function withBuildingTilesOptions(base: BuildingTilesSettings, options: Options<BuildingTilesSettings>): BuildingTilesSettings {
  return deepFreeze(mergeOptions(base, options));
}
