// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * A model tile read from its address, the Swift `ModelTileSource.addressedTile`:
 * no archive is read. A tile of a zoom the models are baked at
 * (`ModelTileDetail`) is asked of its address, HTTP 204 is a tile with no
 * models, and each tile is kept on disk with the ETag it came with. Asked
 * again in a later session it is asked with that ETag (`If-None-Match`), and
 * HTTP 304 serves the copy on disk. A tile asked once in a session is not
 * asked again in it, and with no network the copy on disk serves.
 */

import type { ConditionalOutcome } from "../../tile/loading/tile-address-client.ts";
import { tileKey, type Tile } from "../../tile/tile.ts";
import { modelTileDetailOfZoom } from "./model-tile-detail.ts";

/** The disk cache, as far as tiles by address use it. */
export interface AddressedTileCache {
  get(tile: Tile): Promise<{ arena: ArrayBuffer; sourceETag: string | undefined } | undefined>;
  put(tile: Tile, entry: { arena: ArrayBuffer; meta: null; sourceETag: string | undefined }): Promise<void>;
  remove(tile: Tile): Promise<void>;
}

export type AddressedTile = { bytes: Uint8Array; fromDisk: boolean } | "zoomMissing" | undefined;

export async function addressedTileBytes(
  addresses: { conditionalTileBytes(tile: Tile, etag: string | undefined): Promise<ConditionalOutcome> },
  cache: AddressedTileCache | undefined,
  confirmed: Set<string>,
  tile: Tile,
): Promise<AddressedTile> {
  if (modelTileDetailOfZoom(tile.z) === undefined) return "zoomMissing";
  const key = tileKey(tile);
  const cached = await cache?.get(tile).catch(() => undefined);
  const kept = cached !== undefined && cached.arena.byteLength > 0 ? cached : undefined;
  if (kept !== undefined && confirmed.has(key)) return { bytes: new Uint8Array(kept.arena), fromDisk: true };
  let answer: ConditionalOutcome;
  try {
    answer = await addresses.conditionalTileBytes(tile, kept?.sourceETag || undefined);
  } catch (error) {
    // No network, or a host in trouble: the copy on disk serves until the host answers.
    if (kept === undefined) throw error;
    return { bytes: new Uint8Array(kept.arena), fromDisk: true };
  }
  confirmed.add(key);
  switch (answer.kind) {
    case "notModified":
      // Asked with an ETag only for a tile on disk.
      return { bytes: new Uint8Array(kept!.arena), fromDisk: true };
    case "missing":
      if (cached !== undefined) await cache?.remove(tile).catch(() => undefined);
      return undefined;
    case "tile":
      if (answer.bytes.byteLength === 0) {
        if (cached !== undefined) await cache?.remove(tile).catch(() => undefined);
        return undefined;
      }
      // The save keeps its own copy: the bytes are decoded here and their blocks transferred.
      if (cache !== undefined) void cache.put(tile, { arena: answer.bytes.slice().buffer, meta: null, sourceETag: answer.etag }).catch(() => undefined);
      return { bytes: answer.bytes, fromDisk: false };
  }
}
