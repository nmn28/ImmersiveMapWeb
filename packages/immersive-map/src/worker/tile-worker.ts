// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/// <reference lib="webworker" />

/**
 * A tile worker: the stages of the loader that do not touch the GPU, the
 * worker half of the Swift `DefaultTileLoadPipeline`. The disk stage reads
 * the prepared cache (IndexedDB), the network stage downloads the tile from
 * the tile source and lays the overview in, the CPU stage parses it with the
 * Wasm parser and saves the result. A download keeps its bytes here under a
 * handle until the CPU stage of the same tile takes them, so the bytes never
 * cross to the main thread. Prepared tiles go back as transferred buffers.
 * The relief's terrain tiles are fetched and decoded here too (in Wasm),
 * their heights sent back as transferred half floats, and the building tiles
 * are loaded and parsed here (`BuildingTileLoader`).
 */

import init, { Archive, decodeTerrainTile, glyphDistanceField, LocateKind, TileParser as TileParser_ } from "../wasm/worker_wasm/worker_wasm.js";
import { buildingTileDatabaseName, BuildingTileLoader, buildingTileNamespace, type BuildingTileWorkerSource, type KeptBuildingTileMeta } from "../buildings/building-tile-loader.ts";
import { buildingTileZooms } from "../buildings/building-tile-zooms.ts";
import type { SystemGlyph } from "../labels/glyphs/system-glyph.ts";
import { type ArchiveDirectoryReader, ArchiveFailure, type ArchiveModule, type ArchiveRange, PMTilesArchiveClient } from "../tile/loading/archive-client.ts";
import { TileArchiveVersion } from "../tile/loading/archive-version.ts";
import { openPreparedTileDatabase, PreparedTileDiskCache } from "../tile/loading/prepared-tile-cache.ts";
import { TileAddressClient } from "../tile/loading/tile-address-client.ts";
import { VersionedTileSource } from "../tile/loading/versioned/versioned-tile-source.ts";
import { TileDownloader } from "../tile/loading/tile-downloader.ts";
import { OverviewTileSource } from "../tile/overview/overview-tile-source.ts";
import { fetchTerrainTile, type TerrainDecode } from "../tile/relief/store/terrain-fetch.ts";
import type { Tile } from "../tile/tile.ts";
import type { DirectorySource, FromWorker, PreparedTilePayload, ToWorker, WorkerArchives, WorkerSetup } from "./protocol.ts";
import { SystemGlyphCanvas } from "./system-glyph-canvas.ts";

declare const self: DedicatedWorkerGlobalScope;

/** The overview covers tile zooms 0 to 7. */
const OVERVIEW_MAXIMUM_ZOOM = 7;

/** The parse stage: the bytes of one tile to its prepared form. */
interface TileParser {
  parse(bytes: Uint8Array, tile: Tile): PreparedTilePayload;
}

/**
 * The Wasm parser (crates/tile-parse through crates/worker-wasm): the tile's
 * GPU arena and the metadata JSON beside it, read here so the main thread
 * receives a structured object.
 */
class ArenaParser implements TileParser {
  constructor(
    private readonly parser: TileParser_,
    /** Whether the names are set with the system's glyphs, whose pieces of text go with the tile. */
    private readonly systemGlyphs: boolean,
  ) {}

  parse(bytes: Uint8Array, tile: Tile): PreparedTilePayload {
    const parsed = this.parser.parse(bytes, tile.z, tile.x, tile.y);
    const arena = parsed.takeArena();
    const meta = JSON.parse(parsed.meta) as Record<string, unknown>;
    if (this.systemGlyphs) meta.glyphTexts = parsed.takeGlyphTexts();
    parsed.free();
    return { arena: arena.buffer as ArrayBuffer, meta };
  }
}

interface State {
  downloader: TileDownloader;
  overview: OverviewTileSource | undefined;
  cache: PreparedTileDiskCache<unknown> | undefined;
  version: TileArchiveVersion | undefined;
  parser: TileParser;
  /** The same Wasm parser, what the buildings are parsed by. */
  buildingParser: TileParser_;
  module: ArchiveModule;
  /** The canvas the system's glyphs are measured and drawn with, none with the baked atlases. */
  glyphCanvas: SystemGlyphCanvas | undefined;
}

/** What the worker has once it has started: the Wasm module and the archives, their indexes on the way. */
interface Started {
  downloader: TileDownloader;
  overview: OverviewTileSource | undefined;
  remote: boolean;
  module: ArchiveModule;
}

/** The worker's state, settled by its `init`: the stages that arrive before it wait here. */
let settleState!: { resolve: (state: State) => void; reject: (error: unknown) => void };
const state = new Promise<State>((resolve, reject) => (settleState = { resolve, reject }));
// A failed start is told by `init-error`, and each stage answers with it.
state.catch(() => undefined);
let started: Promise<Started> | undefined;
let nextHandle = 1;
const downloads = new Map<number, { bytes: Uint8Array<ArrayBuffer>; tile: Tile }>();
const inFlight = new Map<number, AbortController>();

function post(message: FromWorker, transfer: Transferable[] = []): void {
  self.postMessage(message, transfer);
}

let nextDirectoryRequest = 1;
const directoryRequests = new Map<number, { resolve: (range: ArchiveRange) => void; reject: (error: ArchiveFailure) => void }>();

/** An archive's index as the map's workers share it: read by the main thread, once for all of them. */
function sharedDirectories(source: DirectorySource): ArchiveDirectoryReader {
  return {
    read: (offset, length, expectedETag, allowShort) =>
      new Promise((resolve, reject) => {
        const request = nextDirectoryRequest++;
        directoryRequests.set(request, { resolve, reject });
        post({ type: "directory", request, source, offset, length, expectedETag, allowShort });
      }),
    reset: (staleETag) => post({ type: "directoryReset", source, staleETag }),
  };
}

/** The Wasm module and the archives: all a worker can do before it is told how to parse. */
async function start(archives: WorkerArchives): Promise<Started> {
  await init({ module_or_path: new URL("../wasm/worker_wasm/worker_wasm_bg.wasm", import.meta.url) });
  const module: ArchiveModule = { Archive, LocateKind, tileId: (z, x, y) => Archive.tileId(z, x, y) };
  const source = archives.archive;
  let tiles: PMTilesArchiveClient | TileAddressClient;
  if (typeof source === "string" || source instanceof Blob) {
    tiles = new PMTilesArchiveClient(module, source, archives.requestHeaders, sharedDirectories("archive"));
    // The first tile finds the index read.
    tiles.warm();
  } else {
    tiles = new TileAddressClient(source, archives.requestHeaders);
  }
  const overviewSource = archives.overviewURL;
  // An archive's bytes are read in the worker, an archive over HTTP through the directories the workers share.
  const overview = archives.overviewEnabled
    ? new OverviewTileSource(module, overviewSource, typeof overviewSource === "string" ? sharedDirectories("overview") : undefined)
    : undefined;
  overview?.warm();
  return { downloader: new TileDownloader(tiles), overview, remote: typeof source === "string", module };
}

async function initialize(setup: WorkerSetup): Promise<State> {
  if (started === undefined) throw new Error("the tile worker was not started");
  const { downloader, overview, remote, module } = await started;
  // The parser's configuration is JSON (the Swift `TileParseOptions`, the theme, the label language and glyphs).
  const config = typeof setup.parse === "string" ? setup.parse : JSON.stringify(setup.parse ?? {});
  const glyphCanvas = setup.glyphs === "system" ? new SystemGlyphCanvas() : undefined;
  // The canvas is the parser's host by its methods (crates/worker-wasm `GlyphHost`).
  const parser = glyphCanvas === undefined ? new TileParser_(config) : TileParser_.withSystemGlyphs(config, glyphCanvas);
  let cache: PreparedTileDiskCache<unknown> | undefined;
  let version: TileArchiveVersion | undefined;
  let available: [string, number][] | undefined;
  if (setup.cache) {
    const { namespace, byteQuota, timeToLive, sourceRevision } = setup.cache;
    const db = await openPreparedTileDatabase();
    // The arena format, what the style bakes and how the text is laid out are part of the cache's identity: another revision is another namespace.
    const c = new PreparedTileDiskCache<unknown>(db, `${namespace}/format-${parser.formatVersion}/style-${parser.styleRevision}/text-${parser.textRevision}`, { byteQuota, timeToLive });
    cache = c;
    available = [...(await c.availableTiles()).entries()];
    // A local archive and tiles by address are not checked: they have no ETag.
    if (remote) {
      version = new TileArchiveVersion(await c.rememberedArchiveETag(sourceRevision), module.tileId, (etag) => void c.rememberArchiveETag(sourceRevision, etag));
    }
  }
  post({ type: "ready", available });
  return { downloader, overview, cache, version, parser: new ArenaParser(parser, glyphCanvas !== undefined), buildingParser: parser, module, glyphCanvas };
}

/** Asks the archive for its ETag once a session: a map whose tiles are all on disk downloads nothing. */
function startArchiveCheckIfNeeded(s: State): void {
  if (!s.version?.beginCheck()) return;
  s.downloader.archiveETag().then(
    (etag) => s.version?.recordArchiveETag(etag),
    () => s.version?.recordUnreachable(),
  );
}

async function readDisk(id: number, tile: Tile): Promise<void> {
  const s = await state;
  if (!s.cache) {
    post({ type: "disk", id, prepared: undefined });
    return;
  }
  startArchiveCheckIfNeeded(s);
  const entry = await s.cache.get(tile, s.version?.expectedSourceETag(tile.z, tile.x, tile.y));
  if (!entry) {
    post({ type: "disk", id, prepared: undefined });
    return;
  }
  post({ type: "disk", id, prepared: { arena: entry.arena, meta: entry.meta } }, [entry.arena]);
}

let archiveDepthChecked = false;

/**
 * Reads the archive's depth once a session, at the first download (the Swift
 * `startArchiveDepthCheckIfNeeded`): a failure leaves the depth the map kept.
 */
function startArchiveDepthCheckIfNeeded(s: State): void {
  if (archiveDepthChecked) return;
  archiveDepthChecked = true;
  s.downloader.archiveMaximumZoom().then(
    (maxZoom) => post({ type: "archiveDepth", maxZoom }),
    () => undefined,
  );
}

async function download(id: number, tile: Tile, signal: AbortSignal): Promise<void> {
  const s = await state;
  startArchiveDepthCheckIfNeeded(s);
  // The overview's tile beside the map's, not after it.
  const overviewBytes = s.overview && tile.z <= OVERVIEW_MAXIMUM_ZOOM ? s.overview.tileBytes(tile, signal) : undefined;
  // Read below only after a download that arrived: a cancelled one leaves it unread.
  overviewBytes?.catch(() => undefined);
  const result = await s.downloader.download(tile, signal);
  // Every answer says which upload the archive is now, and a request that did
  // not arrive says the disk is all there is for the moment.
  if (result.ok) s.version?.recordSourceETag(result.etag);
  else if (result.failure.kind === "network") s.version?.recordUnreachable();
  if (!result.ok) {
    post({ type: "download", id, result });
    return;
  }
  let bytes = result.bytes;
  const overview = await overviewBytes;
  if (overview) bytes = OverviewTileSource.merge(bytes, overview);
  const handle = nextHandle++;
  downloads.set(handle, { bytes, tile });
  post({ type: "download", id, result: { ok: true, handle, etag: result.etag, bytes: bytes.length } });
}

async function prepare(id: number, tile: Tile, handle: number, etag: string | undefined): Promise<void> {
  const s = await state;
  const download = downloads.get(handle);
  downloads.delete(handle);
  if (!download) {
    post({ type: "prepare", id, prepared: undefined, timings: { parse: 0 } });
    return;
  }
  // A second engine sharing the namespace may have saved the entry between
  // the disk miss and the download: reuse it when it is from these very bytes.
  if (s.cache && etag) {
    const cached = await s.cache.get(tile, etag);
    if (cached) {
      post({ type: "prepare", id, prepared: { arena: cached.arena, meta: cached.meta }, timings: { parse: 0 } }, [cached.arena]);
      return;
    }
  }
  const start = performance.now();
  let prepared: PreparedTilePayload;
  try {
    prepared = s.parser.parse(download.bytes, tile);
  } catch (error) {
    post({ type: "error", id, message: `parse failed: ${String(error)}` });
    return;
  }
  const parse = performance.now() - start;
  if (s.cache) {
    // The save keeps its own copy: the arena itself goes to the main thread.
    const copy = prepared.arena.slice(0);
    void s.cache.put(tile, { arena: copy, meta: prepared.meta, sourceETag: etag }).then(() => post({ type: "saved", tile }));
  }
  post({ type: "prepare", id, prepared, timings: { parse } }, [prepared.arena]);
}

/** A terrain image to its half floats in the worker's Wasm (crates/ground-relief): throws for an image it cannot read. */
const decodeTerrain: TerrainDecode = (bytes, encoding) => {
  const decoded = decodeTerrainTile(bytes, encoding === "mapbox" ? 1 : 0);
  try {
    const halves = decoded.takeHalves() as Uint16Array<ArrayBuffer>;
    return { size: decoded.size, halves, minMetres: decoded.minMetres, maxMetres: decoded.maxMetres };
  } finally {
    decoded.free();
  }
};

async function terrain(id: number, message: Extract<ToWorker, { type: "terrain" }>, signal: AbortSignal): Promise<void> {
  // The Wasm module is instantiated by the worker's initialization.
  await state;
  const result = await fetchTerrainTile(message.url, message.tile, message.encoding, message.source, decodeTerrain, signal);
  post({ type: "terrain", id, result }, result.kind === "heights" ? [result.halves.buffer] : []);
}

/** The loader of the building tiles' current source, `undefined` for a map without one. */
let buildings: Promise<BuildingTileLoader | undefined> = Promise.resolve(undefined);

async function openBuildings({ source, base, requestHeaders, identity, diskCacheSizeInBytes }: BuildingTileWorkerSource): Promise<BuildingTileLoader> {
  const { buildingParser: parser, module } = await state;
  const formatVersion = parser.buildingFormatVersion;
  let cache: PreparedTileDiskCache<KeptBuildingTileMeta> | undefined;
  if (diskCacheSizeInBytes > 0) {
    // The cache is an optimisation: without it every tile comes from the source.
    const db = await openPreparedTileDatabase(buildingTileDatabaseName).catch(() => undefined);
    // No time to live: an entry goes by the quota, or when its source has another tile.
    if (db !== undefined) cache = new PreparedTileDiskCache(db, buildingTileNamespace(identity, formatVersion, parser.styleRevision), { byteQuota: diskCacheSizeInBytes, timeToLive: Infinity });
  }
  const { coarsest, deepest } = buildingTileZooms;
  const origin =
    "archiveURL" in source
      ? { archive: new PMTilesArchiveClient(module, source.archiveURL, requestHeaders) }
      : {
          addresses: new TileAddressClient({ template: source.tileURLTemplate, base, maximumZoom: deepest }, requestHeaders),
          hasZoom: (zoom: number) => zoom >= coarsest && zoom <= deepest,
        };
  return new BuildingTileLoader(new VersionedTileSource(origin, cache), parser, formatVersion);
}

async function building(id: number, tile: Tile): Promise<void> {
  // The source as it was when the tile was asked for.
  const loader = await buildings;
  const answer = loader === undefined ? ({ kind: "missing" } as const) : await loader.load(tile);
  post({ type: "building", id, answer }, answer.kind === "tile" ? [answer.tile.arena, answer.tile.roofs.buffer] : []);
}

/** The pictures of glyphs the main thread's atlas lacks, sent back as transferred buffers. */
async function drawGlyphs(id: number, glyphs: SystemGlyph[]): Promise<void> {
  const s = await state;
  if (s.glyphCanvas === undefined) throw new Error("the tile worker does not draw glyphs");
  const pictures = s.glyphCanvas.draw(glyphs, glyphDistanceField);
  post({ type: "glyphs", id, pictures }, pictures.map((picture) => picture.pixels.buffer));
}

function run(id: number, work: (signal: AbortSignal) => Promise<void>): void {
  const controller = new AbortController();
  inFlight.set(id, controller);
  work(controller.signal)
    .catch((error: unknown) => {
      if (!controller.signal.aborted) post({ type: "error", id, message: String(error) });
    })
    .finally(() => inFlight.delete(id));
}

self.onmessage = (event: MessageEvent<ToWorker>) => {
  const message = event.data;
  switch (message.type) {
    case "start":
      started = start(message.archives);
      // A start that failed is the `init`'s to report.
      started.catch(() => undefined);
      break;
    case "init":
      initialize(message.setup).then(settleState.resolve, (error: unknown) => {
        settleState.reject(error);
        post({ type: "init-error", message: String(error) });
      });
      break;
    case "directory":
      directoryRequests.get(message.request)?.resolve({ bytes: message.bytes, etag: message.etag });
      directoryRequests.delete(message.request);
      break;
    case "directoryError":
      directoryRequests.get(message.request)?.reject(new ArchiveFailure(message.failure));
      directoryRequests.delete(message.request);
      break;
    case "disk":
      run(message.id, () => readDisk(message.id, message.tile));
      break;
    case "download":
      run(message.id, (signal) => download(message.id, message.tile, signal));
      break;
    case "prepare":
      run(message.id, () => prepare(message.id, message.tile, message.handle, message.etag));
      break;
    case "terrain":
      run(message.id, (signal) => terrain(message.id, message, signal));
      break;
    case "buildingSource": {
      const { source } = message;
      buildings = source === undefined ? Promise.resolve(undefined) : openBuildings(source);
      // A worker that did not start answers each load with why.
      buildings.catch(() => undefined);
      break;
    }
    case "building":
      run(message.id, () => building(message.id, message.tile));
      break;
    case "glyphs":
      run(message.id, () => drawGlyphs(message.id, message.glyphs));
      break;
    case "release":
      downloads.delete(message.handle);
      break;
    case "remove":
      void state.then((s) => s.cache?.remove(message.tile), () => undefined);
      break;
    case "cancel":
      inFlight.get(message.id)?.abort();
      break;
  }
};
