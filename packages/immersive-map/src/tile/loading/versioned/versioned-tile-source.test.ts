// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The Swift `VersionedTileSourceTests`: what a tile by its address, or out
// of an archive, is asked for and when its copy on disk still serves.

import { describe, expect, test } from "vitest";
import { type Tile, tileKey } from "../../tile.ts";
import { ArchiveFailure, type ArchiveOutcome } from "../archive-client.ts";
import type { PreparedTileEntry } from "../prepared-tile-cache.ts";
import type { ConditionalOutcome } from "../tile-address-client.ts";
import { type VersionedTileCache, versionedTileFailure, type VersionedTileOrigin, VersionedTileSource } from "./versioned-tile-source.ts";

// Two tiles of Moscow whose hosted files carry one ETag.
const tile: Tile = { x: 10707, y: 7005, z: 14 };
const twin: Tile = { x: 21415, y: 14010, z: 15 };

type Held = { bytes: Uint8Array<ArrayBuffer>; etag: string };

/** A host with a tile of `bytes` and `etag` at some addresses (HTTP 204 at the rest), and the ETags it was asked with. */
function makeHost(tiles: [Tile, Held][] = []) {
  const held = new Map(tiles.map(([t, h]) => [tileKey(t), h]));
  const host = {
    held,
    failure: undefined as ArchiveFailure | undefined,
    asked: [] as (string | undefined)[],
    async conditionalTileBytes(asked: Tile, etag: string | undefined): Promise<ConditionalOutcome> {
      host.asked.push(etag);
      if (host.failure !== undefined) throw host.failure;
      const there = held.get(tileKey(asked));
      if (there === undefined) return { kind: "missing" };
      return etag === there.etag ? { kind: "notModified" } : { kind: "tile", bytes: there.bytes, etag: there.etag };
    },
  };
  return host;
}

function makeCache(): VersionedTileCache<null> & { entries: Map<string, PreparedTileEntry<null>> } {
  const entries = new Map<string, PreparedTileEntry<null>>();
  return {
    entries,
    get: async (t, expected) => {
      const entry = entries.get(tileKey(t));
      return expected !== undefined && entry?.sourceETag !== expected ? undefined : entry;
    },
    put: async (t, entry) => void entries.set(tileKey(t), entry),
    remove: async (t) => void entries.delete(tileKey(t)),
  };
}

const held = (byte: number, etag = '"t1"'): Held => ({ bytes: new Uint8Array([byte]), etag });
const addressed = (host: ReturnType<typeof makeHost>): VersionedTileOrigin => ({ addresses: host, hasZoom: (zoom) => zoom >= 13 && zoom <= 15 });

/** A session: a source that keeps what it is answered, and says where the bytes came from. */
function session(origin: VersionedTileOrigin, cache: VersionedTileCache<null>) {
  const source = new VersionedTileSource<null>(origin, cache);
  return {
    source,
    async load(t: Tile): Promise<string> {
      const found = await source.tile(t);
      if (found.kind === "fresh") await source.keep(t, { arena: found.bytes.slice().buffer, meta: null, sourceETag: found.sourceETag });
      if (found.kind === "fresh") return `fresh ${found.bytes}`;
      return found.kind === "kept" ? `kept ${new Uint8Array(found.entry.arena)}` : found.kind;
    },
  };
}

describe("a versioned tile by its address", () => {
  test("is kept with its ETag, and not asked again in the session", async () => {
    const host = makeHost([[tile, held(1)]]);
    const cache = makeCache();
    const { load } = session(addressed(host), cache);
    expect(await load(tile)).toBe("fresh 1");
    expect(cache.entries.get(tileKey(tile))?.sourceETag).toBe('"t1"');
    expect(await load(tile)).toBe("kept 1");
    expect(host.asked).toEqual([undefined]);
  });

  test("is asked once in a later session, and 304 serves the copy on disk", async () => {
    const host = makeHost([[tile, held(1)]]);
    const cache = makeCache();
    await session(addressed(host), cache).load(tile);
    const later = session(addressed(host), cache);
    expect([await later.load(tile), await later.load(tile)]).toEqual(["kept 1", "kept 1"]);
    expect(host.asked).toEqual([undefined, '"t1"']);
  });

  test("changed since it was kept comes anew", async () => {
    const host = makeHost([[tile, held(1)]]);
    const cache = makeCache();
    await session(addressed(host), cache).load(tile);
    host.held.set(tileKey(tile), held(2, '"t2"'));
    expect(await session(addressed(host), cache).load(tile)).toBe("fresh 2");
    expect(cache.entries.get(tileKey(tile))?.sourceETag).toBe('"t2"');
  });

  test("sharing its ETag with another is still itself", async () => {
    const host = makeHost([[tile, held(1)], [twin, held(2)]]);
    const cache = makeCache();
    const first = session(addressed(host), cache);
    expect([await first.load(tile), await first.load(twin)]).toEqual(["fresh 1", "fresh 2"]);
    expect(host.asked, "the one's ETag is not sent for the other").toEqual([undefined, undefined]);
    const later = session(addressed(host), cache);
    expect([await later.load(tile), await later.load(twin)]).toEqual(["kept 1", "kept 2"]);
  });

  test("answered 204 is empty, and its copy on disk is dropped", async () => {
    const host = makeHost([[tile, held(1)]]);
    const cache = makeCache();
    await session(addressed(host), cache).load(tile);
    host.held.clear();
    expect(await session(addressed(host), cache).load(tile)).toBe("missing");
    expect(cache.entries.size).toBe(0);
  });

  test("of a zoom the source has none at is asked of no one", async () => {
    const host = makeHost();
    expect(await session(addressed(host), makeCache()).load({ x: 0, y: 0, z: 12 })).toBe("zoomMissing");
    expect(host.asked).toEqual([]);
  });

  test("with no network is its copy on disk, asked again once there is an answer", async () => {
    const host = makeHost([[tile, held(1)]]);
    const cache = makeCache();
    await session(addressed(host), cache).load(tile);
    host.failure = new ArchiveFailure({ kind: "network", description: "unreachable" });
    const offline = session(addressed(host), cache);
    expect(await offline.load(tile)).toBe("kept 1");
    await expect(offline.load(twin), "not on disk").rejects.toBeInstanceOf(ArchiveFailure);
    host.failure = undefined;
    host.held.set(tileKey(tile), held(2, '"t2"'));
    expect(await offline.load(tile)).toBe("fresh 2");
  });

  test("discarded is asked for whole again", async () => {
    const host = makeHost([[tile, held(1)]]);
    const { source, load } = session(addressed(host), makeCache());
    await load(tile);
    await source.discard(tile);
    expect(await load(tile)).toBe("fresh 1");
    expect(host.asked).toEqual([undefined, undefined]);
  });
});

describe("a versioned tile of an archive", () => {
  test("is read again from another upload, and off the disk without an answer", async () => {
    let etag: string | undefined = '"a1"';
    let reads = 0;
    const archive = {
      archiveETag: () => (etag === undefined ? Promise.reject(new Error("offline")) : Promise.resolve(etag)),
      tileBytes: async (z: number): Promise<ArchiveOutcome> => {
        if (z > 15) return { kind: "outsideZoomRange" };
        reads++;
        return { kind: "tile", bytes: new Uint8Array([reads]), etag };
      },
    };
    const cache = makeCache();
    const { load } = session({ archive }, cache);
    expect([await load(tile), await load(tile)]).toEqual(["fresh 1", "kept 1"]);
    etag = '"a2"';
    expect(await load(tile)).toBe("fresh 2");
    etag = undefined;
    expect(await load(tile)).toBe("kept 2");
    expect(await load({ x: 0, y: 0, z: 16 })).toBe("zoomMissing");
  });
});

test("a failure says why, and how long the host asked to be left alone", () => {
  const http = new ArchiveFailure({ kind: "http", statusCode: 429, body: "", retryAfter: 30 });
  expect(versionedTileFailure(http)).toEqual({ reason: "HTTP 429", retryAfter: 30 });
  expect(versionedTileFailure(new ArchiveFailure({ kind: "archiveUnreadable", reason: "header" }))).toEqual({ reason: "archive unreadable: header", retryAfter: undefined });
});
