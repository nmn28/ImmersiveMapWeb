// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Where the tiles of a layer that changes under its addresses come from in a
 * worker, the models' and the buildings', a port of the Swift
 * `VersionedTileSource`: the disk cache, and behind it tiles by address or
 * one PMTiles archive.
 *
 * A tile at an address is kept on disk with the ETag it came with. Asked
 * again in a later session, it is asked with that ETag (`If-None-Match`),
 * and HTTP 304 serves the copy on disk. HTTP 204 is a tile with nothing in
 * it. A tile asked once in a session is not asked again in it, and with no
 * network the copy on disk serves. Two tiles may carry one ETag, so a copy
 * is always found by its tile and the ETag only checks it.
 *
 * An archive is read by the client the map's is. Its entries on disk
 * remember the archive's ETag: an archive published under one fixed name and
 * overwritten is read again, the tiles kept under the old upload missing
 * (and pushed out by the quota). With no network the ETag cannot be asked
 * for, and the tiles on disk still serve.
 *
 * What the disk keeps of a tile is the layer's: the bytes as they came, or
 * the tile prepared. The layer hands it over once it has read the tile
 * (`keep`), and drops a copy it cannot read (`discard`).
 */

import { type Tile, tileKey } from "../../tile.ts";
import { ArchiveFailure, type ArchiveOutcome } from "../archive-client.ts";
import type { PreparedTileEntry } from "../prepared-tile-cache.ts";
import type { ConditionalOutcome } from "../tile-address-client.ts";

/** The disk cache, as far as a source uses it. */
export interface VersionedTileCache<Meta> {
  get(tile: Tile, expectedSourceETag?: string): Promise<PreparedTileEntry<Meta> | undefined>;
  put(tile: Tile, entry: PreparedTileEntry<Meta>): Promise<void>;
  remove(tile: Tile): Promise<void>;
}

/** The tiles by address, with the zooms there are tiles at, or one archive. */
export type VersionedTileOrigin =
  | {
      readonly addresses: { conditionalTileBytes(tile: Tile, etag: string | undefined): Promise<ConditionalOutcome> };
      hasZoom(zoom: number): boolean;
    }
  | { readonly archive: { archiveETag(): Promise<string | undefined>; tileBytes(z: number, x: number, y: number): Promise<ArchiveOutcome> } };

export type VersionedTileOutcome<Meta> =
  /** The copy on disk, as it was kept. */
  | { readonly kind: "kept"; readonly entry: PreparedTileEntry<Meta> }
  /** The tile's bytes, decompressed, and the ETag to keep it with. */
  | { readonly kind: "fresh"; readonly bytes: Uint8Array<ArrayBuffer>; readonly sourceETag: string | undefined }
  /** The source has nothing in this tile. */
  | { readonly kind: "missing" }
  /** The source holds no tiles of this tile's zoom at all. */
  | { readonly kind: "zoomMissing" };

/** Why a load failed, as a worker tells it: in words, and how long the host asked to be left alone, in seconds (HTTP 429 and 503). */
export function versionedTileFailure(error: unknown): { reason: string; retryAfter: number | undefined } {
  if (!(error instanceof ArchiveFailure)) return { reason: String(error), retryAfter: undefined };
  const { failure } = error;
  switch (failure.kind) {
    case "archiveUnreadable":
      return { reason: `archive unreadable: ${failure.reason}`, retryAfter: undefined };
    case "http":
      return { reason: `HTTP ${failure.statusCode}`, retryAfter: failure.retryAfter };
    case "network":
      return { reason: failure.description, retryAfter: undefined };
    case "nonHTTPResponse":
      return { reason: "no HTTP answer", retryAfter: undefined };
  }
}

export class VersionedTileSource<Meta> {
  /** The tiles by address the host has answered for in this session: their copies on disk are the host's. */
  private readonly confirmed = new Set<string>();

  constructor(
    private readonly origin: VersionedTileOrigin,
    private readonly cache: VersionedTileCache<Meta> | undefined,
  ) {}

  /** The tile, from the disk or the network. Throws an `ArchiveFailure` when neither has it for now. */
  async tile(tile: Tile): Promise<VersionedTileOutcome<Meta>> {
    return "archive" in this.origin ? this.archivedTile(this.origin.archive, tile) : this.addressedTile(this.origin, tile);
  }

  /** Keeps what the layer made of a fresh tile, for the sessions to come. */
  async keep(tile: Tile, entry: PreparedTileEntry<Meta>): Promise<void> {
    // The cache is an optimisation: without it the tile is asked for again.
    await this.cache?.put(tile, entry).catch(() => undefined);
  }

  /** Drops a copy that cannot be read, so the next request asks the source. */
  async discard(tile: Tile): Promise<void> {
    this.confirmed.delete(tileKey(tile));
    await this.cache?.remove(tile).catch(() => undefined);
  }

  private async kept(tile: Tile, sourceETag?: string): Promise<PreparedTileEntry<Meta> | undefined> {
    const entry = await this.cache?.get(tile, sourceETag).catch(() => undefined);
    return entry !== undefined && entry.arena.byteLength > 0 ? entry : undefined;
  }

  private async addressedTile(origin: Extract<VersionedTileOrigin, { addresses: unknown }>, tile: Tile): Promise<VersionedTileOutcome<Meta>> {
    if (!origin.hasZoom(tile.z)) return { kind: "zoomMissing" };
    const key = tileKey(tile);
    const kept = await this.kept(tile);
    if (kept !== undefined && this.confirmed.has(key)) return { kind: "kept", entry: kept };
    let answer: ConditionalOutcome;
    try {
      answer = await origin.addresses.conditionalTileBytes(tile, kept?.sourceETag || undefined);
    } catch (error) {
      // Offline (no network): the copy on disk serves until the host answers.
      // HTTP failures (403 expired signature, 500 server error, etc.) fail loudly.
      const isNetworkError = error instanceof ArchiveFailure && error.failure.kind === "network";
      if (kept === undefined || !isNetworkError) throw error;
      return { kind: "kept", entry: kept };
    }
    this.confirmed.add(key);
    // Asked with an ETag only for a tile on disk.
    if (answer.kind === "notModified") return { kind: "kept", entry: kept! };
    if (answer.kind === "missing" || answer.bytes.byteLength === 0) {
      if (kept !== undefined) await this.cache?.remove(tile).catch(() => undefined);
      return { kind: "missing" };
    }
    return { kind: "fresh", bytes: answer.bytes, sourceETag: answer.etag };
  }

  private async archivedTile(archive: Extract<VersionedTileOrigin, { archive: unknown }>["archive"], tile: Tile): Promise<VersionedTileOutcome<Meta>> {
    // Without an answer (no network, or a host that sends none) any copy serves.
    const sourceETag = this.cache === undefined ? undefined : await archive.archiveETag().catch(() => undefined);
    const kept = await this.kept(tile, sourceETag);
    if (kept !== undefined) return { kind: "kept", entry: kept };
    const outcome = await archive.tileBytes(tile.z, tile.x, tile.y);
    if (outcome.kind === "outsideZoomRange") return { kind: "zoomMissing" };
    if (outcome.kind !== "tile" || outcome.bytes.byteLength === 0) return { kind: "missing" };
    return { kind: "fresh", bytes: outcome.bytes, sourceETag };
  }
}
