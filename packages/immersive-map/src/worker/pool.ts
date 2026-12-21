// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The tile workers as the loader's pipeline: each stage of `TileLoader` is a
 * message to a worker, and the materialize (the GPU upload into the render
 * store) runs here, on the main thread, as the stage's answer arrives. Each
 * worker has its own Wasm instance (no shared memory, so no cross-origin
 * isolation is asked of the host page). A tile always goes to the worker of
 * its 8x8 block: its download's bytes stay in that worker for its parse, and
 * neighbours share the leaf directories it holds.
 *
 * The availability index (the Swift `PreparedTileAvailabilityIndex`) lives
 * here: seeded from the cache when the workers start, kept current by their
 * saves, so `isPreparedOnDisk` is a set lookup.
 *
 * The workers start as soon as the map knows its archives, before the
 * parser's configuration is known (`WorkerSetup`), and read the archives'
 * indexes through one copy kept here (`ArchiveDirectoryCache`): the header is
 * asked for before the first worker's script has loaded, and a directory is
 * one request however many workers need it.
 *
 * The workers fetch and decode the relief's terrain tiles too
 * (`loadTerrain`): a terrain tile goes to a worker by its own address, as
 * it shares nothing with its neighbours. The building tiles load and parse
 * in them the same way (`loadBuilding`).
 */

import type { BuildingTileAnswer, BuildingTileWorkerSource } from "../buildings/building-tile-loader.ts";
import type { SystemGlyph, SystemGlyphPicture } from "../labels/glyphs/system-glyph.ts";
import type { DownloadOutcome, MaterializeOutcome, PrepareOutcome, TileLoadPipeline, TileParseLayerTiming } from "../tile/loading/tile-loader.ts";
import { type TerrainLoadRequest, type TerrainLoadResult, terrainTileURL } from "../tile/relief/store/terrain-fetch.ts";
import { type Tile, tileKey } from "../tile/tile.ts";
import { ArchiveFailure } from "../tile/loading/archive-client.ts";
import { ArchiveDirectoryCache } from "../tile/loading/archive-directory-cache.ts";
import type { FromWorker, PreparedTilePayload, ToWorker, WorkerArchives, WorkerSetup } from "./protocol.ts";
import { workerFailure } from "./worker-failure.ts";

export interface DownloadHandle {
  worker: number;
  handle: number;
}

const noLayerTimings: readonly TileParseLayerTiming[] = Object.freeze([]);

type Pending = { resolve: (message: FromWorker) => void; reject: (error: Error) => void; worker: number };

export class WorkerTilePipeline implements TileLoadPipeline<DownloadHandle> {
  readonly hasPreparedDiskCache: boolean;
  readonly ready: Promise<void>;
  /** Turns a prepared tile into GPU state, on the main thread. */
  materialize: (tile: Tile, prepared: PreparedTilePayload) => MaterializeOutcome = () => "allocationOrStoreFailed";
  onParsed: ((tile: Tile, timings: { parse: number }) => void) | undefined;
  /** The archive's deepest zoom as a worker read it from the header. */
  onArchiveDepth: ((maxZoom: number) => void) | undefined;
  /**
   * What a prepared tile waits for before it is materialized: the pipelines
   * that draw it, still compiling while a map starts. The tiles are read,
   * downloaded and parsed meanwhile.
   */
  landing: Promise<unknown> = Promise.resolve();

  private readonly workers: Worker[] = [];
  private readonly pending = new Map<number, Pending>();
  private readonly available = new Set<string>();
  /** The workers that failed, by index, and their errors. */
  private readonly failures = new Map<number, Error>();
  private readonly directories = new ArchiveDirectoryCache();
  private nextId = 1;
  private nextGlyphWorker = 0;
  private destroyed = false;

  /** `setup` may still be on its way: the workers start on the archives and take it when it comes. */
  constructor(
    private readonly archives: WorkerArchives,
    setup: WorkerSetup | Promise<WorkerSetup>,
    size: number,
  ) {
    this.hasPreparedDiskCache = archives.cacheEnabled;
    if (typeof archives.archive === "string") this.directories.warm(archives.archive, archives.requestHeaders);
    if (archives.overviewEnabled && typeof archives.overviewURL === "string") this.directories.warm(archives.overviewURL, {});
    const readies: Promise<void>[] = [];
    for (let index = 0; index < size; index++) {
      const worker = new Worker(new URL("./tile-worker.ts", import.meta.url), { type: "module", name: `tiles-${index}` });
      readies.push(
        new Promise((resolve, reject) => {
          worker.addEventListener("message", (event: MessageEvent<FromWorker>) => {
            const message = event.data;
            if (message.type === "ready") {
              for (const [key] of message.available ?? []) this.available.add(key);
              resolve();
            } else if (message.type === "init-error") {
              reject(new Error(message.message));
            } else if (message.type === "directory") {
              this.readDirectory(worker, message);
            } else if (message.type === "directoryReset") {
              const source = this.directorySource(message.source);
              if (source !== undefined) this.directories.reset(source.url, message.staleETag);
            } else if (message.type === "archiveDepth") {
              this.onArchiveDepth?.(message.maxZoom);
            } else if (message.type === "saved") {
              this.available.add(tileKey(message.tile));
            } else {
              this.receive(message);
            }
          });
          // A script that does not load, or throws, sends no message: the
          // map is not built on it (ready rejects), and its tiles fail.
          worker.addEventListener("error", (event) => {
            event.preventDefault();
            const error = workerFailure("tile worker", event);
            reject(error);
            this.fail(index, error);
          });
        }),
      );
      worker.postMessage({ type: "start", archives } satisfies ToWorker);
      this.workers.push(worker);
    }
    const configured = Promise.resolve(setup).then((resolved) => {
      for (const worker of this.workers) worker.postMessage({ type: "init", setup: resolved } satisfies ToWorker);
    });
    this.ready = Promise.all([configured, ...readies]).then(() => undefined);
  }

  private directorySource(source: "archive" | "overview"): { url: string; headers: Record<string, string> } | undefined {
    if (source === "overview") return typeof this.archives.overviewURL === "string" ? { url: this.archives.overviewURL, headers: {} } : undefined;
    return typeof this.archives.archive === "string" ? { url: this.archives.archive, headers: this.archives.requestHeaders } : undefined;
  }

  /** A worker's read of an archive's index, answered from the one copy the workers share. */
  private readDirectory(worker: Worker, message: Extract<FromWorker, { type: "directory" }>): void {
    const { request } = message;
    const source = this.directorySource(message.source);
    const range = source === undefined
      ? Promise.reject(new ArchiveFailure({ kind: "archiveUnreadable", reason: "the archive is not read over HTTP" }))
      : this.directories.read(source.url, source.headers, message.offset, message.length, message.expectedETag, message.allowShort);
    range.then(
      ({ bytes, etag }) => {
        if (this.destroyed) return;
        // A view into a longer body (a server that ignored the range) is sent as its own bytes.
        const own = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
        worker.postMessage({ type: "directory", request, bytes: own, etag } satisfies ToWorker);
      },
      (error: unknown) => {
        if (this.destroyed) return;
        const failure: ArchiveFailure["failure"] = error instanceof ArchiveFailure ? error.failure : { kind: "network", description: String(error) };
        worker.postMessage({ type: "directoryError", request, failure } satisfies ToWorker);
      },
    );
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const worker of this.workers) worker.terminate();
    this.workers.length = 0;
    for (const pending of this.pending.values()) pending.reject(new Error("the tile workers stopped"));
    this.pending.clear();
    this.available.clear();
    this.failures.clear();
    this.onParsed = undefined;
    this.onArchiveDepth = undefined;
  }

  isPreparedOnDisk(tile: Tile): boolean {
    return this.available.has(tileKey(tile));
  }

  async readDisk(tile: Tile, signal: AbortSignal): Promise<MaterializeOutcome | undefined> {
    const answer = await this.call(tile, (id) => ({ type: "disk", id, tile }), signal);
    if (answer.type !== "disk" || !answer.prepared) return undefined;
    await this.landing;
    signal.throwIfAborted();
    return this.materialize(tile, answer.prepared);
  }

  removeDiskEntry(tile: Tile): void {
    this.available.delete(tileKey(tile));
    this.workers[this.workerOf(tile)]?.postMessage({ type: "remove", tile } satisfies ToWorker);
  }

  async download(tile: Tile, signal: AbortSignal): Promise<DownloadOutcome<DownloadHandle>> {
    const answer = await this.call(tile, (id) => ({ type: "download", id, tile }), signal);
    if (answer.type !== "download") throw new Error("unexpected answer");
    if (!answer.result.ok) return answer.result;
    return { ok: true, handle: { worker: this.workerOf(tile), handle: answer.result.handle }, etag: answer.result.etag, bytes: answer.result.bytes };
  }

  /** The parser reports no per-layer timings, so `onParsed` hears an empty list: the parse stage's own duration is what the panel shows. */
  async prepare(
    tile: Tile,
    download: { handle: DownloadHandle; etag: string | undefined },
    signal: AbortSignal,
    onParsed?: (layerTimings: readonly TileParseLayerTiming[]) => void,
  ): Promise<PrepareOutcome> {
    let answer: FromWorker;
    try {
      answer = await this.call(tile, (id) => ({ type: "prepare", id, tile, handle: download.handle.handle, etag: download.etag }), signal);
    } catch (error) {
      if (signal.aborted) throw error;
      return { ok: false, reason: "parseFailed" };
    }
    if (answer.type !== "prepare" || !answer.prepared) return { ok: false, reason: "parseFailed" };
    this.onParsed?.(tile, answer.timings);
    onParsed?.(noLayerTimings);
    await this.landing;
    signal.throwIfAborted();
    return { ok: true, materialize: this.materialize(tile, answer.prepared) };
  }

  /**
   * A terrain tile's heights, fetched and decoded by a worker (the Swift
   * `GroundReliefURLTerrainSource`): `missing` for an HTTP 404, a template
   * that makes no URL or an image that does not decode. Rejects for a load
   * that failed (no answer, another status), which the caller tries again.
   * A relative template is resolved against the page.
   */
  async loadTerrain(tile: Tile, request: TerrainLoadRequest, signal: AbortSignal): Promise<TerrainLoadResult> {
    const url = terrainTileURL(request.tileURLTemplate, tile, globalThis.location?.href);
    if (url === undefined) return { kind: "missing" };
    const message = (id: number): ToWorker => ({ type: "terrain", id, tile, url, encoding: request.encoding, source: request.tileURLTemplate });
    const answer = await this.call(tile, message, signal, this.ownWorkerOf(tile));
    if (answer.type !== "terrain") throw new Error("unexpected answer");
    return answer.result;
  }

  /** Where the building tiles asked for from now on are read, `undefined` for nowhere. */
  setBuildingSource(source: BuildingTileWorkerSource | undefined): void {
    for (const worker of this.workers) worker.postMessage({ type: "buildingSource", source } satisfies ToWorker);
  }

  /**
   * A building tile, read and parsed by a worker. A tile's loads all go to
   * one worker, which knows whether the source has answered for it in this
   * session. Rejects when the worker is gone.
   */
  async loadBuilding(tile: Tile): Promise<BuildingTileAnswer> {
    const answer = await this.call(tile, (id) => ({ type: "building", id, tile }), new AbortController().signal, this.ownWorkerOf(tile));
    if (answer.type !== "building") throw new Error("unexpected answer");
    await this.landing;
    return answer.answer;
  }

  /**
   * The pictures of glyphs, drawn by a worker's canvas, in the glyphs'
   * order. Every worker has the same fonts, so the workers take the
   * requests in turn.
   */
  async drawGlyphs(glyphs: SystemGlyph[]): Promise<SystemGlyphPicture[]> {
    const worker = this.nextGlyphWorker++ % this.workers.length;
    const answer = await this.call(undefined, (id) => ({ type: "glyphs", id, glyphs }), new AbortController().signal, worker);
    if (answer.type !== "glyphs") throw new Error("unexpected answer");
    return answer.pictures;
  }

  releaseDownload(handle: DownloadHandle): void {
    this.workers[handle.worker]?.postMessage({ type: "release", handle: handle.handle } satisfies ToWorker);
  }

  private workerOf(tile: Tile): number {
    const hash = (((tile.x >> 3) * 73856093) ^ ((tile.y >> 3) * 19349663) ^ (tile.z * 83492791)) >>> 0;
    return hash % this.workers.length;
  }

  /** The worker of a tile that shares nothing with its neighbours, by the tile's own address. */
  private ownWorkerOf(tile: Tile): number {
    const hash = (Math.imul(tile.x, 73856093) ^ Math.imul(tile.y, 19349663) ^ Math.imul(tile.z, 83492791)) >>> 0;
    return hash % this.workers.length;
  }

  private call(tile: Tile | undefined, make: (id: number) => ToWorker, signal: AbortSignal, worker = tile === undefined ? 0 : this.workerOf(tile)): Promise<FromWorker> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new DOMException("aborted", "AbortError"));
        return;
      }
      const failure = this.failures.get(worker);
      if (failure) {
        reject(failure);
        return;
      }
      this.pending.set(id, { resolve, reject, worker });
      signal.addEventListener(
        "abort",
        () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          this.workers[worker]?.postMessage({ type: "cancel", id } satisfies ToWorker);
          reject(new DOMException("aborted", "AbortError"));
        },
        { once: true },
      );
      this.workers[worker]!.postMessage(make(id));
    });
  }

  /** A worker that failed: its calls on their way reject, and every later one at once. */
  private fail(worker: number, error: Error): void {
    this.failures.set(worker, error);
    for (const [id, pending] of this.pending) {
      if (pending.worker !== worker) continue;
      this.pending.delete(id);
      pending.reject(error);
    }
  }

  private receive(message: FromWorker): void {
    if (!("id" in message)) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.type === "error") pending.reject(new Error(message.message));
    else pending.resolve(message);
  }
}
