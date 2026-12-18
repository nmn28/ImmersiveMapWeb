// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/// <reference lib="webworker" />

/**
 * The model tile worker, the Swift `ModelTileSource` and the decoding half
 * of `ModelTileStore`'s load: a tile comes from the disk cache, or from the
 * model archive and is then kept on disk, and is decoded and checked in the
 * worker's own Wasm (crates/model-wasm, the port of `ModelTileFormat`).
 * What goes back is the tile as the GPU takes it: its vertex and index
 * blocks and its texture, the ASTC blocks as stored, or decoded to RGBA8 on
 * a GPU without ASTC, each transferred.
 *
 * Where a tile comes from and when its copy on disk still serves is the
 * versioned tiles' own rule (`VersionedTileSource`): the hosted archive's
 * tiles are at addresses of their own, which a CDN keeps close to whoever
 * asks (`ModelTileWorkerConfig.tileAddresses`), and another archive is a
 * PMTiles file like the map's, read by the same client: the header and the
 * directory once, then one range request per tile. A tile the directory does
 * not list costs no request, which matters here because most of the map has
 * no models.
 *
 * The disk cache (IndexedDB) is a database of its own, under the archive's
 * URL, with its own quota. A tile on disk whose bytes do not decode is
 * dropped, so the next request asks the source again.
 */

import init, { Archive, decodeModelTile, LocateKind } from "../../wasm/model_wasm/model_wasm.js";
import { type ArchiveModule, PMTilesArchiveClient } from "../../tile/loading/archive-client.ts";
import { TileAddressClient } from "../../tile/loading/tile-address-client.ts";
import { clearPreparedTileDatabase, openPreparedTileDatabase, PreparedTileDiskCache } from "../../tile/loading/prepared-tile-cache.ts";
import { VersionedTileSource, versionedTileFailure, type VersionedTileOutcome } from "../../tile/loading/versioned/versioned-tile-source.ts";
import type { Tile } from "../../tile/tile.ts";
import { cacheNamespaceForURL } from "./addressed-model-tiles.ts";
import { modelTileDetailOfZoom } from "./model-tile-detail.ts";
import { type FromModelTileWorker, type ModelTileMeta, modelTileDatabaseName, type ModelTileWorkerConfig, type ToModelTileWorker } from "./model-tile-worker-protocol.ts";

declare const self: DedicatedWorkerGlobalScope;

interface State {
  source: VersionedTileSource<null>;
  textureMode: 0 | 1;
}

let state: Promise<State> | undefined;

function post(message: FromModelTileWorker, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

async function initialize(config: ModelTileWorkerConfig): Promise<State> {
  await init({ module_or_path: new URL("../../wasm/model_wasm/model_wasm_bg.wasm", import.meta.url) });
  let cache: PreparedTileDiskCache<null> | undefined;
  if (config.diskCacheSizeInBytes > 0) {
    try {
      if (config.clearsDiskCache) await clearPreparedTileDatabase(modelTileDatabaseName);
      const db = await openPreparedTileDatabase(modelTileDatabaseName);
      // Strip rotating query strings (e.g. CloudFront signed URLs) from the cache namespace so ETag revalidation survives signature refreshes.
      const namespace = config.cacheNamespace ?? cacheNamespaceForURL(config.archiveURL);
      // No time to live: an entry goes by the quota, or when its archive was uploaded again.
      cache = new PreparedTileDiskCache<null>(db, namespace, { byteQuota: config.diskCacheSizeInBytes, timeToLive: Infinity });
    } catch {
      // The cache is an optimisation: without it every tile comes from the archive.
      cache = undefined;
    }
  }
  post({ type: "ready" });
  const module: ArchiveModule = { Archive, LocateKind, tileId: (z, x, y) => Archive.tileId(z, x, y) };
  const origin =
    config.tileAddresses === undefined
      ? { archive: new PMTilesArchiveClient(module, config.archiveURL, config.requestHeaders) }
      : { addresses: new TileAddressClient(config.tileAddresses, config.requestHeaders), hasZoom: (zoom: number) => modelTileDetailOfZoom(zoom) !== undefined };
  return { source: new VersionedTileSource(origin, cache), textureMode: config.textureMode === "astc" ? 0 : 1 };
}

async function load(id: number, tile: Tile): Promise<void> {
  const s = await state!;
  let found: VersionedTileOutcome<null>;
  try {
    found = await s.source.tile(tile);
  } catch (error) {
    post({ type: "failed", id, kind: "unavailable", ...versionedTileFailure(error) });
    return;
  }
  if (found.kind === "missing") {
    post({ type: "missing", id });
    return;
  }
  if (found.kind === "zoomMissing") {
    post({ type: "zoom-missing", id });
    return;
  }
  // Kept as it came: a tile that does not decode is dropped below.
  if (found.kind === "fresh") void s.source.keep(tile, { arena: found.bytes.slice().buffer, meta: null, sourceETag: found.sourceETag });
  const bytes = found.kind === "fresh" ? found.bytes : new Uint8Array(found.entry.arena);
  const start = performance.now();
  let decoded: ReturnType<typeof decodeModelTile>;
  try {
    decoded = decodeModelTile(bytes, tile.z, tile.x, tile.y, s.textureMode);
  } catch (error) {
    // The bytes may be a cached file gone bad: without it the next request asks the source again.
    await s.source.discard(tile);
    post({ type: "failed", id, kind: "unreadable", reason: error instanceof Error ? error.message : String(error) });
    return;
  }
  try {
    const meta = JSON.parse(decoded.meta) as ModelTileMeta;
    const vertices = decoded.takeVertices() as Uint8Array<ArrayBuffer>;
    const indices = decoded.takeIndices() as Uint32Array<ArrayBuffer>;
    const texture = decoded.takeTexture() as Uint8Array<ArrayBuffer>;
    const decodeMilliseconds = performance.now() - start;
    post({ type: "tile", id, tile: { meta, vertices, indices, texture }, decodeMilliseconds }, [vertices.buffer, indices.buffer, texture.buffer]);
  } finally {
    decoded.free();
  }
}

self.onmessage = (event: MessageEvent<ToModelTileWorker>) => {
  const message = event.data;
  switch (message.type) {
    case "init":
      state = initialize(message.config);
      state.catch((error: unknown) => post({ type: "init-error", message: String(error) }));
      break;
    case "load":
      load(message.id, message.tile).catch((error: unknown) => post({ type: "failed", id: message.id, kind: "unavailable", reason: String(error) }));
      break;
  }
};
