// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, test, vi } from "vitest";
import { ArchiveFailure } from "./archive-client.ts";
import { TileAddressClient } from "./tile-address-client.ts";

const addresses = { template: "https://tiles.example.com/{z}/{x}/{y}.mvt", base: "https://app.example.com/map/", maximumZoom: 15 };

/** A host that answers every request the same, and what it was asked. */
function host(status: number, body: Uint8Array<ArrayBuffer> | null = null, headers: Record<string, string> = {}) {
  const asked: { url: string; headers: unknown }[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    asked.push({ url, headers: init.headers });
    return new Response(body, { status, headers });
  });
  return asked;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("TileAddressClient", () => {
  test("a tile is one request at its address", async () => {
    const asked = host(200, new Uint8Array([1, 2, 3]));
    const client = new TileAddressClient(addresses);
    expect(await client.tileBytes(14, 9904, 5121)).toEqual({ kind: "tile", bytes: new Uint8Array([1, 2, 3]), etag: undefined });
    expect(asked).toEqual([{ url: "https://tiles.example.com/14/9904/5121.mvt", headers: {} }]);
  });

  test("a zoom past the deepest is not asked for", async () => {
    const asked = host(200);
    expect(await new TileAddressClient(addresses).tileBytes(16, 0, 0)).toEqual({ kind: "outsideZoomRange" });
    expect(asked).toEqual([]);
  });

  test("a relative template is the page's, and the headers travel", async () => {
    const asked = host(200, new Uint8Array([1]));
    const client = new TileAddressClient({ ...addresses, template: "models/{z}/{x}/{y}.tile" }, { Authorization: "Bearer x" });
    await client.tileBytes(14, 1, 2);
    expect(asked).toEqual([{ url: "https://app.example.com/map/models/14/1/2.tile", headers: { Authorization: "Bearer x" } }]);
  });

  test("a tile comes with its ETag, and a copy asked with one is answered 304 as the host's", async () => {
    host(200, new Uint8Array([1]), { ETag: '"t1"' });
    const client = new TileAddressClient(addresses);
    expect(await client.conditionalTileBytes({ x: 1, y: 2, z: 3 }, undefined)).toEqual({ kind: "tile", bytes: new Uint8Array([1]), etag: '"t1"' });
    const asked = host(304);
    expect(await client.conditionalTileBytes({ x: 1, y: 2, z: 3 }, '"t1"')).toEqual({ kind: "notModified" });
    expect(asked).toEqual([{ url: "https://tiles.example.com/3/1/2.mvt", headers: { "If-None-Match": '"t1"' } }]);
  });

  test("a gzipped tile the host does not call one is inflated", async () => {
    const stream = new Blob([new Uint8Array([7, 8, 9])]).stream().pipeThrough(new CompressionStream("gzip"));
    host(200, new Uint8Array(await new Response(stream).arrayBuffer()));
    expect(await new TileAddressClient(addresses).tileBytes(0, 0, 0)).toMatchObject({ kind: "tile", bytes: new Uint8Array([7, 8, 9]) });
  });

  test.each([204, 404, 410])("HTTP %i is a tile the host does not have", async (status) => {
    host(status);
    expect(await new TileAddressClient(addresses).tileBytes(0, 0, 0)).toEqual({ kind: "missing" });
  });

  test("another status is a failure with the time to wait", async () => {
    host(503, null, { "Retry-After": "7" });
    const error = await new TileAddressClient(addresses).tileBytes(0, 0, 0).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveFailure);
    expect((error as ArchiveFailure).failure).toEqual({ kind: "http", statusCode: 503, body: "", retryAfter: 7 });
  });

  test("a signed CloudFront template preserves its query string on every tile request and conditional 304", async () => {
    const signedTemplate = "https://assets.endure.health/tiles/models/v7/{z}/{x}/{y}.tile?Policy=eyJabc~1&Signature=def_2~&Key-Pair-Id=K123";
    const client = new TileAddressClient({ template: signedTemplate, base: "https://app.endure.health/", maximumZoom: Infinity });
    const asked200 = host(200, new Uint8Array([1, 2]), { ETag: '"cf-1"' });
    expect(await client.conditionalTileBytes({ x: 9904, y: 5121, z: 14 }, undefined)).toEqual({
      kind: "tile",
      bytes: new Uint8Array([1, 2]),
      etag: '"cf-1"',
    });
    expect(asked200).toEqual([
      { url: "https://assets.endure.health/tiles/models/v7/14/9904/5121.tile?Policy=eyJabc~1&Signature=def_2~&Key-Pair-Id=K123", headers: {} },
    ]);
    const asked304 = host(304);
    expect(await client.conditionalTileBytes({ x: 9904, y: 5121, z: 14 }, '"cf-1"')).toEqual({ kind: "notModified" });
    expect(asked304).toEqual([
      {
        url: "https://assets.endure.health/tiles/models/v7/14/9904/5121.tile?Policy=eyJabc~1&Signature=def_2~&Key-Pair-Id=K123",
        headers: { "If-None-Match": '"cf-1"' },
      },
    ]);
  });

  test.each([403, 500])("HTTP %i fails loudly with ArchiveFailure", async (status) => {
    host(status, new TextEncoder().encode("error"));
    await expect(new TileAddressClient(addresses).conditionalTileBytes({ x: 1, y: 2, z: 14 }, undefined)).rejects.toMatchObject({
      failure: { kind: "http", statusCode: status },
    });
  });

  test("a request that does not arrive is a network failure", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("offline")));
    await expect(new TileAddressClient(addresses).tileBytes(0, 0, 0)).rejects.toMatchObject({ failure: { kind: "network" } });
  });
});
