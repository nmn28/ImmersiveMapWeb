// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * A building tile's load in a tile worker: from the disk, where it is kept
 * prepared, or from the source, parsed by the worker's Wasm and then kept
 * (the Swift `BuildingTileStore`'s load, whose disk keeps the bytes as they
 * came and parses them each time). The kept tile's place names everything it
 * depends on: the core's format, what the style bakes into it, the source
 * and the tile (`buildingTileNamespace`).
 */

import type { ImmersiveMapBuildingTileSource } from "../configuration/building-tiles-settings.ts";
import { versionedTileFailure, type VersionedTileOutcome } from "../tile/loading/versioned/versioned-tile-source.ts";
import type { PreparedTileEntry } from "../tile/loading/prepared-tile-cache.ts";
import type { Tile } from "../tile/tile.ts";
import { type BuildingTileMeta, type PreparedBuildingTile, readExtrudedGeometry } from "./building-tile-format.ts";

/** The database the building tiles are kept in, apart from the map's and the models' and their quotas. */
export const buildingTileDatabaseName = "immersive-map-building-tiles";

/** Where a worker reads the building tiles, as the map tells it. */
export interface BuildingTileWorkerSource {
  /** The addresses or the archive, an archive's URL absolute. */
  readonly source: ImmersiveMapBuildingTileSource;
  /** What a relative template is resolved against: the page's URL. */
  readonly base: string;
  readonly requestHeaders: Readonly<Record<string, string>>;
  /** Names the source on disk (`buildingTileSourceIdentity`). */
  readonly identity: string;
  /** The byte quota of the tiles kept on disk, 0 for none. */
  readonly diskCacheSizeInBytes: number;
}

/** What a worker answers a load with. */
export type BuildingTileAnswer =
  | { readonly kind: "tile"; readonly tile: PreparedBuildingTile }
  | { readonly kind: "missing" }
  | { readonly kind: "zoomMissing" }
  | { readonly kind: "failed"; readonly failure: "unreadable" | "unavailable"; readonly reason: string; readonly retryAfter: number | undefined };

/** What the disk keeps beside a tile's bytes, which are its arena and its roofs, one after the other. */
export interface KeptBuildingTileMeta {
  readonly meta: BuildingTileMeta;
  readonly arenaByteCount: number;
}

/** The place of a source's tiles on disk: another format of the core's, or a style that bakes other things into a tile, is another place. */
export function buildingTileNamespace(identity: string, formatVersion: number, styleRevision: number): string {
  return `${identity}/format-${formatVersion}/style-${styleRevision}`;
}

/** The worker's Wasm parser, as far as the buildings use it (`TileParser.parseBuildings`). */
export interface BuildingTileParser {
  parseBuildings(mvt: Uint8Array, z: number, x: number, y: number): { takeArena(): Uint8Array; readonly meta: string; takeRoofs(): Uint8Array; free(): void } | undefined;
}

/** The versioned source a loader reads (`VersionedTileSource`). */
export interface BuildingTileOrigin {
  tile(tile: Tile): Promise<VersionedTileOutcome<KeptBuildingTileMeta>>;
  keep(tile: Tile, entry: PreparedTileEntry<KeptBuildingTileMeta>): Promise<void>;
  discard(tile: Tile): Promise<void>;
}

export class BuildingTileLoader {
  constructor(
    private readonly origin: BuildingTileOrigin,
    private readonly parser: BuildingTileParser,
    private readonly formatVersion: number,
  ) {}

  async load(tile: Tile): Promise<BuildingTileAnswer> {
    let found: VersionedTileOutcome<KeptBuildingTileMeta>;
    try {
      found = await this.origin.tile(tile);
      if (found.kind === "kept") {
        const kept = this.unpack(found.entry);
        if (kept !== undefined) return { kind: "tile", tile: kept };
        // A copy cut short or gone bad: without it the source is asked again.
        await this.origin.discard(tile);
        found = await this.origin.tile(tile);
      }
    } catch (error) {
      return { kind: "failed", failure: "unavailable", ...versionedTileFailure(error) };
    }
    if (found.kind === "kept") return { kind: "failed", failure: "unavailable", reason: "the copy on disk cannot be read", retryAfter: undefined };
    if (found.kind !== "fresh") return found;
    let prepared: PreparedBuildingTile | undefined;
    try {
      prepared = this.parse(found.bytes, tile);
    } catch (error) {
      return { kind: "failed", failure: "unreadable", reason: error instanceof Error ? error.message : String(error), retryAfter: undefined };
    }
    if (prepared === undefined) return { kind: "missing" };
    // The tile itself goes to the main thread, the disk takes its own copy.
    void this.origin.keep(tile, pack(prepared, found.sourceETag));
    return { kind: "tile", tile: prepared };
  }

  private parse(bytes: Uint8Array, { z, x, y }: Tile): PreparedBuildingTile | undefined {
    const parsed = this.parser.parseBuildings(bytes, z, x, y);
    if (parsed === undefined) return undefined;
    try {
      const arena = parsed.takeArena().slice().buffer;
      return { arena, meta: JSON.parse(parsed.meta) as BuildingTileMeta, roofs: parsed.takeRoofs().slice() };
    } finally {
      parsed.free();
    }
  }

  private unpack({ arena: bytes, meta: kept }: PreparedTileEntry<KeptBuildingTileMeta>): PreparedBuildingTile | undefined {
    const arenaByteCount = kept?.arenaByteCount;
    if (!Number.isInteger(arenaByteCount) || arenaByteCount <= 0 || arenaByteCount > bytes.byteLength) return undefined;
    const { meta } = kept;
    if (readExtrudedGeometry(meta, arenaByteCount) === undefined || meta.formatVersion !== this.formatVersion) return undefined;
    return { arena: bytes.slice(0, arenaByteCount), meta, roofs: new Uint8Array(bytes.slice(arenaByteCount)) };
  }
}

function pack({ arena, meta, roofs }: PreparedBuildingTile, sourceETag: string | undefined): PreparedTileEntry<KeptBuildingTileMeta> {
  const bytes = new Uint8Array(arena.byteLength + roofs.byteLength);
  bytes.set(new Uint8Array(arena));
  bytes.set(roofs, arena.byteLength);
  return { arena: bytes.buffer, meta: { meta, arenaByteCount: arena.byteLength }, sourceETag };
}
