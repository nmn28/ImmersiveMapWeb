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

import { ImmersiveMapTilesService } from "../../configuration/tiles-service.ts";
import { ArchiveFailure } from "../../tile/loading/archive-client.ts";
import type { ConditionalOutcome, TileAddresses } from "../../tile/loading/tile-address-client.ts";
import { tileKey, type Tile } from "../../tile/tile.ts";
import { modelTileDetailOfZoom } from "./model-tile-detail.ts";

/** Whether `url` is an addressed tile URL template containing `{z}`, `{x}`, and `{y}`. */
export function isAddressedTileURLTemplate(url: string): boolean {
  return url.includes("{z}") && url.includes("{x}") && url.includes("{y}");
}

/**
 * Normalizes a tile archive or template URL into a stable IndexedDB cache
 * namespace by stripping rotating query strings (e.g. CloudFront signed URL
 * `Policy`/`Signature`/`Key-Pair-Id` parameters) and URL fragments so cached
 * tiles and their ETags survive signature refreshes (`If-None-Match` -> `304`).
 */
export function cacheNamespaceForURL(url: string, base?: string): string {
  try {
    const parsed = base === undefined ? new URL(url) : new URL(url, base);
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url.split(/[?#]/, 1)[0] ?? url;
  }
}

export interface ResolvedModelTileSourceConfig {
  readonly archiveURL: string;
  readonly tileAddresses: TileAddresses | undefined;
  readonly cacheNamespace: string;
}

/**
 * Resolves a model or landmark archive URL into worker config:
 * - The hosted sentinel (`ImmersiveMapTilesService.modelArchiveURL`) uses the
 *   hosted addressed tile template.
 * - Any URL template containing `{z}`, `{x}`, and `{y}` (e.g. signed CloudFront
 *   `.../v7/{z}/{x}/{y}.tile?Policy=...&Signature=...&Key-Pair-Id=...`) uses
 *   addressed mode directly, preserving query strings verbatim on every tile
 *   request while stripping query strings from the disk cache namespace.
 * - Any other URL (e.g. `.pmtiles`) uses PMTiles range-request mode.
 */
export function resolveModelTileSourceConfig(archiveURL: string, base: string): ResolvedModelTileSourceConfig {
  const resolvedArchiveURL = new URL(archiveURL, base).href;
  const cacheNamespace = cacheNamespaceForURL(resolvedArchiveURL);
  if (archiveURL === ImmersiveMapTilesService.modelArchiveURL) {
    return {
      archiveURL: resolvedArchiveURL,
      tileAddresses: { template: ImmersiveMapTilesService.modelTileURLTemplate, base, maximumZoom: Infinity },
      cacheNamespace,
    };
  }
  if (isAddressedTileURLTemplate(archiveURL)) {
    return {
      archiveURL: resolvedArchiveURL,
      // Keep the raw template so `{z}`, `{x}`, `{y}` are substituted before `new URL(...)` percent-encodes braces,
      // and so any signed query string survives substitution intact.
      tileAddresses: { template: archiveURL, base, maximumZoom: Infinity },
      cacheNamespace,
    };
  }
  return {
    archiveURL: resolvedArchiveURL,
    tileAddresses: undefined,
    cacheNamespace,
  };
}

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
    // Offline (no network): the copy on disk serves until the host answers.
    // HTTP failures (403 expired signature, 500 server error, etc.) fail loudly.
    const isNetworkError = error instanceof ArchiveFailure && error.failure.kind === "network";
    if (kept === undefined || !isNetworkError) throw error;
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
