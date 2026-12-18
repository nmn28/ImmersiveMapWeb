// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { ArchiveFailure } from "../../tile/loading/archive-client.ts";
import type { ConditionalOutcome } from "../../tile/loading/tile-address-client.ts";
import { tileKey, type Tile } from "../../tile/tile.ts";
import { type AddressedTileCache, addressedTileBytes } from "./addressed-model-tiles.ts";

const tile = { x: 9904, y: 5121, z: 14 };

/** A host with a tile of `bytes` and `etag` (none: HTTP 204), and the ETags it was asked with. */
function makeHost() {
  const host = {
    tile: undefined as { bytes: Uint8Array<ArrayBuffer>; etag: string } | undefined,
    reachable: true,
    asked: [] as (string | undefined)[],
    async conditionalTileBytes(_tile: Tile, etag: string | undefined): Promise<ConditionalOutcome> {
      host.asked.push(etag);
      if (!host.reachable) throw new ArchiveFailure({ kind: "network", description: "unreachable" });
      if (host.tile === undefined) return { kind: "missing" };
      if (etag === host.tile.etag) return { kind: "notModified" };
      return { kind: "tile", bytes: host.tile.bytes, etag: host.tile.etag };
    },
  };
  return host;
}

/** A disk cache in memory. */
function makeCache(): AddressedTileCache & { entries: Map<string, { arena: ArrayBuffer; sourceETag: string | undefined }> } {
  const entries = new Map<string, { arena: ArrayBuffer; sourceETag: string | undefined }>();
  return {
    entries,
    get: async (t) => entries.get(tileKey(t)),
    put: async (t, entry) => void entries.set(tileKey(t), { arena: entry.arena, sourceETag: entry.sourceETag }),
    remove: async (t) => void entries.delete(tileKey(t)),
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("a model tile by its address", () => {
  test("is asked of its address, kept with its ETag, and not asked again in the session", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    const confirmed = new Set<string>();
    expect(await addressedTileBytes(host, cache, confirmed, tile)).toEqual({ bytes: new Uint8Array([1]), fromDisk: false });
    await flush();
    expect(cache.entries.get(tileKey(tile))?.sourceETag).toBe('"t1"');
    expect(await addressedTileBytes(host, cache, confirmed, tile)).toEqual({ bytes: new Uint8Array([1]), fromDisk: true });
    expect(host.asked).toEqual([undefined]);
  });

  test.each([13, 17])("of zoom %i is asked of no one", async (z) => {
    const host = makeHost();
    expect(await addressedTileBytes(host, makeCache(), new Set(), { x: 0, y: 0, z })).toBe("zoomMissing");
    expect(host.asked).toEqual([]);
  });

  test("answered 204 has no models", async () => {
    expect(await addressedTileBytes(makeHost(), makeCache(), new Set(), tile)).toBeUndefined();
  });

  test("kept, is asked in a later session with its ETag, and 304 serves the copy on disk", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await addressedTileBytes(host, cache, new Set(), tile);
    await flush();
    expect(await addressedTileBytes(host, cache, new Set(), tile)).toEqual({ bytes: new Uint8Array([1]), fromDisk: true });
    expect(host.asked).toEqual([undefined, '"t1"']);
  });

  test("baked again since it was kept comes anew, with its new ETag", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await addressedTileBytes(host, cache, new Set(), tile);
    await flush();
    host.tile = { bytes: new Uint8Array([2]), etag: '"t2"' };
    expect(await addressedTileBytes(host, cache, new Set(), tile)).toEqual({ bytes: new Uint8Array([2]), fromDisk: false });
    await flush();
    expect(cache.entries.get(tileKey(tile))?.sourceETag).toBe('"t2"');
  });

  test("emptied since it was kept is dropped", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await addressedTileBytes(host, cache, new Set(), tile);
    await flush();
    host.tile = undefined;
    expect(await addressedTileBytes(host, cache, new Set(), tile)).toBeUndefined();
    expect(cache.entries.size).toBe(0);
  });

  test("with no network serves the copy on disk, and one not on disk is a failure", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await addressedTileBytes(host, cache, new Set(), tile);
    await flush();
    host.reachable = false;
    expect(await addressedTileBytes(host, cache, new Set(), tile)).toEqual({ bytes: new Uint8Array([1]), fromDisk: true });
    await expect(addressedTileBytes(host, cache, new Set(), { ...tile, x: 9905 })).rejects.toBeInstanceOf(ArchiveFailure);
  });
});
