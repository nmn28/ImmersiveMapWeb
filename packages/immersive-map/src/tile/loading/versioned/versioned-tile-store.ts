// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Loads the tiles of a layer a frame wants and releases the ones it has
 * left, the models' and the buildings', a port of the Swift
 * `VersionedTileStore`.
 *
 * A frame names the tiles in and around its view (`contents`). The store
 * answers with the ones already on the GPU and starts loading the rest, a
 * few at a time, nearest first. A frame that draws a tile it did not ask for
 * in place of one still on its way holds it (`heldContents`). A load that
 * ends asks for a frame (`invalidate`), so the on-demand render loop draws
 * the tile without waiting for a gesture.
 *
 * The tiles a frame wants are never released. The ones the camera has
 * left stay, so a return costs nothing, until the total passes the memory
 * budget, and then the longest unused go first.
 *
 * A tile the source does not have is remembered as empty and never asked
 * again. A zoom the source does not have is remembered too
 * (`missingZooms`). A tile that could not be fetched is asked again after a
 * pause that grows with each failure, or as long as the host asks, for as
 * long as a frame wants it. A tile whose bytes are not a tile this engine
 * reads is reported once and not asked again (the worker drops the copy it
 * kept on disk).
 *
 * A store made anew on an open map for another style may be given the one
 * it follows (`predecessor`): it takes over what that one held, and those
 * tiles stay on screen until its own arrive (`standIns`).
 *
 * The load itself (the source or the disk, the decode in a worker's Wasm,
 * the upload) is the caller's (`VersionedTileLoad`), so the store holds only
 * the policy, as the Swift store does.
 */

import { type Tile, tileFromKey, tileKey } from "../../tile.ts";
import { LruMemoryCache } from "../../../utils/lru-memory-cache.ts";

/** What the store asks of a loaded tile: its coordinates, what it costs on the GPU, and how to let go of it. */
export interface VersionedTileContents {
  readonly tile: Tile;
  readonly costInBytes: number;
  destroy(): void;
}

/** Why a load failed: bytes that are not a tile (`unreadable`, not asked again), or a source that could not answer (`unavailable`, asked again after a pause, not sooner than `retryAfter` seconds when the host named them). */
export class VersionedTileLoadFailure extends Error {
  constructor(
    readonly kind: "unreadable" | "unavailable",
    readonly reason: string,
    readonly retryAfter?: number,
  ) {
    super(reason);
  }
}

/**
 * One tile's load: the tile on the GPU, `missing` for one with nothing in
 * it, or `zoomMissing` when the source holds no tiles of the tile's zoom at
 * all. Throws a `VersionedTileLoadFailure`.
 */
export type VersionedTileLoad<Contents> = (tile: Tile) => Promise<{ readonly kind: "contents"; readonly contents: Contents } | { readonly kind: "missing" } | { readonly kind: "zoomMissing" }>;

type LoadState = { readonly kind: "loading"; readonly failedAttempts: number } | { readonly kind: "failed"; readonly attempts: number; readonly retryAt: number };

export interface VersionedTileStoreOptions<Contents extends VersionedTileContents> {
  readonly costLimitBytes: number;
  readonly load: VersionedTileLoad<Contents>;
  /** A load ended, or a retry's pause did: the frame that draws it is wanted. */
  readonly invalidate: () => void;
  /** The loads the store runs at once, `maximumConcurrentLoads` when left out. */
  readonly concurrentLoads?: number;
  /** The store this one takes over from, emptied by it. */
  readonly predecessor?: VersionedTileStore<Contents> | undefined;
  /** What the console is told of a failed load, `undefined` for nothing. The first line of each minute is printed. */
  readonly notice?: (tile: Tile, failure: { readonly kind: "unreadable" | "unavailable"; readonly reason: string }) => string | undefined;
  /** Seconds. */
  readonly now?: () => number;
  /** Runs `body` after `seconds` (the end of a retry's pause asks for a frame). */
  readonly schedule?: (seconds: number, body: () => void) => void;
  /** Where the notices go, the console when left out. */
  readonly warn?: (message: string) => void;
}

export class VersionedTileStore<Contents extends VersionedTileContents> {
  static readonly maximumConcurrentLoads = 4;
  static readonly retryBaseDelay = 5;
  static readonly retryMaximumDelay = 60;
  /** The empty tiles remembered before the list starts over: a session that has crossed this many tiles has long left the first ones. */
  static readonly maximumRememberedEmptyTiles = 16_384;

  private readonly cache: LruMemoryCache<string, Contents>;
  private readonly states = new Map<string, LoadState>();
  private readonly emptyTiles = new Set<string>();
  private wantedTiles: Set<string> = new Set();
  private readonly zoomsTheSourceLacks = new Set<number>();
  /**
   * The tiles taken over from the store before this one, let go once every
   * wanted tile is this store's own. One map however many stores follow each
   * other, as they do under a slider that changes the style faster than the
   * tiles load.
   */
  private readonly standIns: Map<string, Contents>;
  private readonly concurrentLoads: number;
  private costLimitBytes: number;
  private readonly now: () => number;
  private readonly schedule: (seconds: number, body: () => void) => void;
  private readonly warn: (message: string) => void;
  private lastWarning = -Infinity;
  private destroyed = false;

  private readonly options: Omit<VersionedTileStoreOptions<Contents>, "predecessor">;

  constructor({ predecessor, ...options }: VersionedTileStoreOptions<Contents>) {
    this.options = options;
    this.costLimitBytes = Math.max(0, options.costLimitBytes);
    this.cache = new LruMemoryCache(this.costLimitBytes);
    this.concurrentLoads = options.concurrentLoads ?? VersionedTileStore.maximumConcurrentLoads;
    this.standIns = predecessor?.handOver() ?? new Map();
    this.now = options.now ?? (() => performance.now() / 1000);
    this.schedule = options.schedule ?? ((seconds, body) => setTimeout(body, seconds * 1000));
    this.warn = options.warn ?? ((message) => console.warn(message));
  }

  /**
   * One call a frame. `wanted` is the tiles the frame wants, nearest first:
   * the order the missing ones start loading in. Returns the wanted tiles
   * on the GPU now, in the same order, and the ones still on their way, some
   * of them with a stand-in among the ready. A tile waiting out its retry
   * after a failure is not on its way: what waits for it does not wait
   * forever.
   */
  contents(wanted: readonly Tile[]): { ready: Contents[]; pending: Tile[] } {
    const ready: Contents[] = [];
    const pending: Tile[] = [];
    const toLoad: Tile[] = [];
    this.wantedTiles = new Set(wanted.map(tileKey));
    let running = 0;
    for (const state of this.states.values()) if (state.kind === "loading") running++;
    const time = this.now();
    let isWaiting = false;
    for (const tile of wanted) {
      const key = tileKey(tile);
      const contents = this.cache.value(key);
      if (contents !== undefined) {
        ready.push(contents);
        continue;
      }
      if (this.emptyTiles.has(key)) continue;
      isWaiting = true;
      // The store before this one had the tile: it stays until its own arrives.
      const standIn = this.standIns.get(key);
      if (standIn !== undefined) ready.push(standIn);
      const state = this.states.get(key);
      if (state?.kind === "loading") {
        pending.push(tile);
        continue;
      }
      if (state?.kind === "failed" && time < state.retryAt) continue;
      // Past the limit the tile waits for a later frame: a load that ends asks for one.
      pending.push(tile);
      if (running < this.concurrentLoads) {
        running++;
        toLoad.push(tile);
      }
    }
    if (!isWaiting && wanted.length > 0) this.releaseStandIns();
    for (const tile of toLoad) {
      const key = tileKey(tile);
      const state = this.states.get(key);
      this.states.set(key, { kind: "loading", failedAttempts: state?.kind === "failed" ? state.attempts : 0 });
      this.startLoad(tile, key);
    }
    return { ready, pending };
  }

  /**
   * A tile the frame did not ask for, if it is on the GPU: one drawn in
   * place of a wanted tile still on its way. Nothing is loaded for it. The
   * tile is held like a wanted one until the next frame's `contents`, so the
   * frame that draws it does not lose it to the budget.
   */
  heldContents(tile: Tile): Contents | undefined {
    const key = tileKey(tile);
    const contents = this.cache.value(key);
    if (contents === undefined) return this.emptyTiles.has(key) ? undefined : this.standIns.get(key);
    this.wantedTiles.add(key);
    return contents;
  }

  /** Every tile on the GPU a frame may draw (`heldContents`), the stand-ins among them. */
  drawableTiles(): Tile[] {
    const tiles: Tile[] = [...this.cache.keys()].map(tileFromKey);
    for (const [key, contents] of this.standIns) if (!this.cache.has(key) && !this.emptyTiles.has(key)) tiles.push(contents.tile);
    return tiles;
  }

  /** Whether the source is known to have nothing in a tile. */
  isKnownEmpty(tile: Tile): boolean {
    return this.emptyTiles.has(tileKey(tile));
  }

  /** The zooms the source holds no tiles of, as far as the loads so far have found. */
  get missingZooms(): ReadonlySet<number> {
    return this.zoomsTheSourceLacks;
  }

  /** Releases what the last frame did not want (the Swift memory warning). */
  handleMemoryWarning(): void {
    this.release(this.cache.trim(0, this.wantedTiles));
    for (const [key, contents] of this.standIns) {
      if (this.wantedTiles.has(key)) continue;
      this.standIns.delete(key);
      contents.destroy();
    }
  }

  /** A new budget for the loaded tiles, which the longest unused past it leave at once. */
  setCostLimit(bytes: number): void {
    this.costLimitBytes = Math.max(0, bytes);
    this.evict();
  }

  /** Releases the longest unused tiles past the budget. */
  evict(): void {
    this.release(this.cache.trim(this.costLimitBytes, this.wantedTiles));
  }

  /** What the loaded tiles hold on the GPU. */
  get residentCostInBytes(): number {
    return this.cache.totalCost;
  }

  get residentTiles(): ReadonlySet<string> {
    return new Set(this.cache.keys());
  }

  /** Lets go of every tile. A load still on its way is dropped when it ends. */
  destroy(): void {
    this.destroyed = true;
    this.release(this.cache.removeAll());
    this.releaseStandIns();
  }

  /** Everything the store draws from, for the store that follows it: its own tiles, and under them the ones it was standing in with. */
  private handOver(): Map<string, Contents> {
    const tiles = new Map<string, Contents>();
    for (const entry of this.cache.removeAll()) tiles.set(entry.key, entry.value);
    for (const [key, contents] of this.standIns) {
      if (tiles.has(key) || this.emptyTiles.has(key)) contents.destroy();
      else tiles.set(key, contents);
    }
    this.standIns.clear();
    return tiles;
  }

  private releaseStandIns(): void {
    for (const contents of this.standIns.values()) contents.destroy();
    this.standIns.clear();
  }

  private startLoad(tile: Tile, key: string): void {
    this.options.load(tile).then(
      (outcome) => {
        if (outcome.kind === "zoomMissing") this.zoomsTheSourceLacks.add(tile.z);
        this.finishLoad(key, outcome.kind === "contents" ? outcome.contents : undefined);
      },
      (error: unknown) => {
        const failure = error instanceof VersionedTileLoadFailure ? error : new VersionedTileLoadFailure("unavailable", String(error));
        const notice = this.destroyed ? undefined : this.options.notice?.(tile, failure);
        if (notice !== undefined) this.report(notice);
        if (failure.kind === "unreadable") this.finishLoad(key, undefined);
        else this.failLoad(key, failure.retryAfter);
      },
    );
  }

  private finishLoad(key: string, contents: Contents | undefined): void {
    this.states.delete(key);
    if (this.destroyed) {
      contents?.destroy();
      return;
    }
    if (contents !== undefined) {
      this.release(this.cache.set(key, contents, contents.costInBytes, this.wantedTiles));
    } else {
      if (this.emptyTiles.size >= VersionedTileStore.maximumRememberedEmptyTiles) this.emptyTiles.clear();
      this.emptyTiles.add(key);
    }
    // An empty tile changes no picture, but a load that ended frees a slot
    // the next waiting tile takes on the frame this asks for.
    this.options.invalidate();
  }

  /**
   * The network is back after being away: the tiles waiting out a pause
   * after a failure are asked again on the frame this requests, and their
   * failures are forgotten, so one that fails again (the network is often
   * up a moment before a request gets through) waits the base pause and not
   * the minute it had grown to offline.
   */
  networkDidReturn(): void {
    let released = false;
    for (const [key, state] of this.states) {
      if (state.kind !== "failed") continue;
      this.states.delete(key);
      released = true;
    }
    if (released && !this.destroyed) this.options.invalidate();
  }

  private failLoad(key: string, retryAfter: number | undefined): void {
    const state = this.states.get(key);
    const attempts = state?.kind === "loading" ? state.failedAttempts + 1 : 1;
    const pause = Math.min(VersionedTileStore.retryMaximumDelay, VersionedTileStore.retryBaseDelay * 2 ** (attempts - 1));
    // A host that says when to come back (HTTP 429) is not asked sooner.
    const delay = Math.max(pause, retryAfter ?? 0);
    this.states.set(key, { kind: "failed", attempts, retryAt: this.now() + delay });
    if (this.destroyed) return;
    // The slot is free now, and the pause's end must draw a frame:
    // on-demand rendering would otherwise wait for a gesture.
    this.options.invalidate();
    this.schedule(delay, () => {
      if (!this.destroyed) this.options.invalidate();
    });
  }

  /** A warning about the source, one line a minute: every wanted tile carries the same news. */
  private report(message: string): void {
    const time = this.now();
    if (time - this.lastWarning < 60) return;
    this.lastWarning = time;
    this.warn(message);
  }

  private release(entries: readonly { readonly value: Contents }[]): void {
    for (const entry of entries) entry.value.destroy();
  }
}
