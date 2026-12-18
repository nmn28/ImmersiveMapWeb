// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { Tile } from "../../tile.ts";
import { type VersionedTileContents, type VersionedTileLoad, VersionedTileLoadFailure, VersionedTileStore, type VersionedTileStoreOptions } from "./versioned-tile-store.ts";

/**
 * Swift `VersionedTileStoreTests`: a wanted tile loads and is
 * answered on a later frame, an empty tile is asked for once, a failed one
 * again after a pause, and the tiles the camera has left go when the budget
 * is passed. The loads are promises the test settles, and every check waits
 * for the store's own `invalidate`, never for time.
 */

const tileA: Tile = { x: 9904, y: 5121, z: 14 };
const tileB: Tile = { x: 9905, y: 5121, z: 14 };

class FakeTile implements VersionedTileContents {
  destroyed = false;
  constructor(
    readonly tile: Tile,
    readonly costInBytes = 100,
  ) {}
  destroy(): void {
    this.destroyed = true;
  }
}

/** A store whose invalidations a test can wait for, one by one. */
function makeStore(load: VersionedTileLoad<FakeTile>, options: Partial<VersionedTileStoreOptions<FakeTile>> = {}) {
  let count = 0;
  const waiters: { target: number; resolve: () => void }[] = [];
  const scheduled: { seconds: number; body: () => void }[] = [];
  const warnings: string[] = [];
  const store = new VersionedTileStore<FakeTile>({
    costLimitBytes: 1 << 20,
    load,
    ...options,
    invalidate: () => {
      count++;
      for (const waiter of waiters.filter((w) => w.target <= count)) waiter.resolve();
    },
    schedule: (seconds, body) => scheduled.push({ seconds, body }),
    warn: (message) => warnings.push(message),
  });
  const invalidations = (target: number) =>
    target <= count ? Promise.resolve() : new Promise<void>((resolve) => waiters.push({ target, resolve }));
  return { store, invalidations, scheduled, warnings };
}

const tileLoad: VersionedTileLoad<FakeTile> = (tile) => Promise.resolve({ kind: "contents", contents: new FakeTile(tile) });

describe("VersionedTileStore", () => {
  it("loads a wanted tile and answers it on a later frame", async () => {
    const { store, invalidations } = makeStore(tileLoad);
    const first = store.contents([tileA]);
    expect(first.ready).toEqual([]);
    expect(first.pending).toEqual([tileA]);
    await invalidations(1);
    const second = store.contents([tileA]);
    expect(second.ready.map((m) => m.tile)).toEqual([tileA]);
    expect(second.pending).toEqual([]);
  });

  it("asks for a tile the source does not hold once", async () => {
    let loads = 0;
    const { store, invalidations } = makeStore(() => {
      loads++;
      return Promise.resolve({ kind: "missing" });
    });
    store.contents([tileA]);
    await invalidations(1);
    for (let i = 0; i < 3; i++) expect(store.contents([tileA])).toEqual({ ready: [], pending: [] });
    expect(loads).toBe(1);
  });

  it("remembers a zoom the source lacks, so the frame shows another level in its place", async () => {
    const coarse: Tile = { x: 2476, y: 1280, z: 12 };
    const { store, invalidations } = makeStore((tile) => Promise.resolve(tile.z === 14 ? { kind: "missing" } : { kind: "zoomMissing" }));
    store.contents([tileA, coarse]);
    await invalidations(2);
    // A tile the source lacks says nothing of its zoom.
    expect([...store.missingZooms]).toEqual([12]);
    // And the tile is not asked for again.
    expect(store.contents([coarse]).pending).toEqual([]);
  });

  it("answers a tile of another level only if it is loaded, and holds it for the frame that draws it", async () => {
    const { store, invalidations } = makeStore(tileLoad, { costLimitBytes: 1 });
    expect(store.heldContents(tileA)).toBeUndefined();
    // Nothing was loaded for the asking.
    expect(store.contents([tileB]).pending).toEqual([tileB]);

    store.contents([tileA, tileB]);
    await invalidations(2);
    store.contents([tileB]);
    expect(store.heldContents(tileA)?.tile).toEqual(tileA);
    store.evict();
    // Held past the budget for the frame.
    expect(store.residentTiles).toEqual(new Set(["14/9904/5121", "14/9905/5121"]));

    store.contents([tileB]);
    store.evict();
    // Released once no frame holds it.
    expect([...store.residentTiles]).toEqual(["14/9905/5121"]);
  });

  it("releases a tile left behind past the budget, never a wanted one", async () => {
    const { store, invalidations } = makeStore(tileLoad, { costLimitBytes: 1 });
    store.contents([tileA, tileB]);
    await invalidations(2);
    // Both are wanted, so both stay over the budget.
    const both = store.contents([tileA, tileB]).ready;
    expect(both.length).toBe(2);
    store.contents([tileB]);
    store.evict();
    expect([...store.residentTiles]).toEqual(["14/9905/5121"]);
    expect(both[0]!.destroyed).toBe(true);
    expect(both[1]!.destroyed).toBe(false);
    expect(store.contents([tileB]).ready.length).toBe(1);
  });

  it("releases what the last frame did not want on a memory warning", async () => {
    const { store, invalidations } = makeStore(tileLoad, { costLimitBytes: 1 << 30 });
    store.contents([tileA, tileB]);
    await invalidations(2);
    store.contents([tileA]);
    store.evict();
    // Inside the budget nothing goes.
    expect(store.residentTiles.size).toBe(2);
    store.handleMemoryWarning();
    expect([...store.residentTiles]).toEqual(["14/9904/5121"]);
  });

  it("asks for a failed tile again after a pause", async () => {
    let loads = 0;
    let clock = 1000;
    const { store, invalidations, scheduled } = makeStore(
      (tile) => {
        loads++;
        if (loads === 1) return Promise.reject(new VersionedTileLoadFailure("unavailable", "offline"));
        return Promise.resolve({ kind: "contents", contents: new FakeTile(tile) });
      },
      { now: () => clock },
    );
    store.contents([tileA]);
    await invalidations(1);
    const duringPause = store.contents([tileA]);
    expect(duringPause.ready).toEqual([]);
    // A tile waiting out its pause is not on its way.
    expect(duringPause.pending).toEqual([]);
    expect(loads).toBe(1);
    // The end of the pause asks for a frame.
    expect(scheduled.map((s) => s.seconds)).toEqual([VersionedTileStore.retryBaseDelay]);
    clock += VersionedTileStore.retryBaseDelay + 1;
    expect(store.contents([tileA]).pending).toEqual([tileA]);
    await invalidations(2);
    expect(store.contents([tileA]).ready.length).toBe(1);
    expect(loads).toBe(2);
  });

  it("lengthens the pause with every failure, up to the maximum", async () => {
    let clock = 0;
    const { store, invalidations, scheduled } = makeStore(() => Promise.reject(new VersionedTileLoadFailure("unavailable", "offline")), { now: () => clock });
    for (let attempt = 1; attempt <= 6; attempt++) {
      store.contents([tileA]);
      await invalidations(attempt);
      clock += VersionedTileStore.retryMaximumDelay + 1;
    }
    expect(scheduled.map((s) => s.seconds)).toEqual([5, 10, 20, 40, 60, 60]);
  });

  it("does not ask again for a tile that cannot be read, and reports it", async () => {
    let loads = 0;
    const { store, invalidations, warnings } = makeStore(() => {
      loads++;
      return Promise.reject(new VersionedTileLoadFailure("unreadable", "badMagic"));
    }, { notice: ({ z, x, y }, { kind, reason }) => `${z}/${x}/${y} ${kind}: ${reason}` });
    store.contents([tileA]);
    await invalidations(1);
    expect(store.contents([tileA])).toEqual({ ready: [], pending: [] });
    expect(loads).toBe(1);
    expect(warnings).toEqual(["14/9904/5121 unreadable: badMagic"]);
  });

  it("loads no more than the limit at once, in the order the frame names them", async () => {
    const started: Tile[] = [];
    const gates: (() => void)[] = [];
    const { store, invalidations } = makeStore((tile) => {
      started.push(tile);
      return new Promise((resolve) => gates.push(() => resolve({ kind: "missing" })));
    });
    const wanted = Array.from({ length: 6 }, (_, i) => ({ x: 9900 + i, y: 5121, z: 14 }));
    expect(store.contents(wanted).pending.length).toBe(6);
    // Asking again starts nothing more.
    expect(store.contents(wanted).pending.length).toBe(6);
    expect(started).toEqual(wanted.slice(0, VersionedTileStore.maximumConcurrentLoads));
    for (const open of gates.splice(0)) open();
    await invalidations(VersionedTileStore.maximumConcurrentLoads);
    // The two that waited start now.
    expect(store.contents(wanted).pending.length).toBe(2);
    for (const open of gates.splice(0)) open();
    await invalidations(6);
    expect(store.contents(wanted).pending.length).toBe(0);
    expect(started).toEqual(wanted);
  });

  it("destroys a tile that arrives after the store was destroyed", async () => {
    let open: (() => void) | undefined;
    const arrived = new FakeTile(tileA);
    const { store } = makeStore(() => new Promise((resolve) => (open = () => resolve({ kind: "contents", contents: arrived }))));
    store.contents([tileA]);
    store.destroy();
    open!();
    await Promise.resolve();
    await Promise.resolve();
    expect(arrived.destroyed).toBe(true);
  });

  it("comes back to a host that names its time no sooner (HTTP 429)", async () => {
    let loads = 0;
    let clock = 0;
    const { store, invalidations, scheduled } = makeStore(
      () => {
        loads++;
        return Promise.reject(new VersionedTileLoadFailure("unavailable", "HTTP 429", 90));
      },
      { now: () => clock },
    );
    store.contents([tileA]);
    await invalidations(1);
    expect(scheduled.map((s) => s.seconds)).toEqual([90]);
    clock = 89;
    store.contents([tileA]);
    expect(loads).toBe(1);
    clock = 90;
    store.contents([tileA]);
    expect(loads).toBe(2);
  });

  it("asks at once for what failed when the network is back", async () => {
    let loads = 0;
    const { store, invalidations } = makeStore(() => {
      loads++;
      return Promise.reject(new VersionedTileLoadFailure("unavailable", "offline"));
    });
    store.contents([tileA]);
    await invalidations(1);
    store.networkDidReturn();
    await invalidations(2);
    expect(store.contents([tileA]).pending).toEqual([tileA]);
    expect(loads).toBe(2);
  });

  it("runs as many loads at once as it is told", () => {
    let loads = 0;
    const { store } = makeStore(
      () => {
        loads++;
        return new Promise(() => undefined);
      },
      { concurrentLoads: 2 },
    );
    store.contents([tileA, tileB, { x: 9906, y: 5121, z: 14 }]);
    expect(loads).toBe(2);
  });

  it("draws the tiles of the store before it until its own are in", async () => {
    const first = makeStore(tileLoad);
    first.store.contents([tileA, tileB]);
    await first.invalidations(2);
    const old = first.store.contents([tileA, tileB]).ready;

    const { store, invalidations } = makeStore(tileLoad, { predecessor: first.store });
    first.store.destroy();
    expect(store.drawableTiles()).toEqual([tileA, tileB]);
    const taken = store.contents([tileA]);
    expect(taken.ready).toEqual([old[0]]);
    expect(taken.pending, "its own is still asked for").toEqual([tileA]);
    expect(old.map((t) => t.destroyed)).toEqual([false, false]);
    await invalidations(1);
    const own = store.contents([tileA]).ready;
    expect(own[0]).not.toBe(old[0]);
    expect(old.map((t) => t.destroyed), "every wanted tile is its own").toEqual([true, true]);
    expect(store.drawableTiles()).toEqual([tileA]);
  });

  it("tells an empty tile from one on its way", async () => {
    const { store, invalidations } = makeStore(() => Promise.resolve({ kind: "missing" }));
    store.contents([tileA]);
    expect(store.isKnownEmpty(tileA)).toBe(false);
    await invalidations(1);
    expect(store.isKnownEmpty(tileA)).toBe(true);
    expect(store.isKnownEmpty(tileB)).toBe(false);
  });
});
