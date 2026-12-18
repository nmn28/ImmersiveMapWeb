// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, test, vi } from "vitest";
import { ImmersiveMapTilesService } from "../../configuration/tiles-service.ts";
import { planSettingsApplication } from "../../configuration/settings-application-planner.ts";
import { daySettings } from "../../testing/day-settings.ts";
import { ArchiveFailure } from "../../tile/loading/archive-client.ts";
import { TileAddressClient, type ConditionalOutcome } from "../../tile/loading/tile-address-client.ts";
import { type VersionedTileCache, VersionedTileSource } from "../../tile/loading/versioned/versioned-tile-source.ts";
import { tileKey, type Tile } from "../../tile/tile.ts";
import {
  cacheNamespaceForURL,
  isAddressedTileURLTemplate,
  resolveModelTileSourceConfig,
} from "./addressed-model-tiles.ts";
import { modelTileDetailOfZoom } from "./model-tile-detail.ts";

const tile = { x: 9904, y: 5121, z: 14 };
const hasModelZoom = (zoom: number): boolean => modelTileDetailOfZoom(zoom) !== undefined;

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
function makeCache(): VersionedTileCache<null> & { entries: Map<string, { arena: ArrayBuffer; meta: null; sourceETag: string | undefined }> } {
  const entries = new Map<string, { arena: ArrayBuffer; meta: null; sourceETag: string | undefined }>();
  return {
    entries,
    get: async (t) => entries.get(tileKey(t)),
    put: async (t, entry) => void entries.set(tileKey(t), { arena: entry.arena, meta: null, sourceETag: entry.sourceETag }),
    remove: async (t) => void entries.delete(tileKey(t)),
  };
}

async function fetchModelTile(
  addresses: { conditionalTileBytes(tile: Tile, etag: string | undefined): Promise<ConditionalOutcome> },
  cache: VersionedTileCache<null>,
  t: Tile,
  existing?: VersionedTileSource<null>,
): Promise<{ bytes: Uint8Array; fromDisk: boolean } | "zoomMissing" | undefined> {
  const source = existing ?? new VersionedTileSource<null>({ addresses, hasZoom: hasModelZoom }, cache);
  const outcome = await source.tile(t);
  if (outcome.kind === "zoomMissing") return "zoomMissing";
  if (outcome.kind === "missing") return undefined;
  if (outcome.kind === "kept") return { bytes: new Uint8Array(outcome.entry.arena), fromDisk: true };
  await source.keep(t, { arena: outcome.bytes.slice().buffer, meta: null, sourceETag: outcome.sourceETag });
  return { bytes: outcome.bytes, fromDisk: false };
}

describe("a model tile by its address", () => {
  test("is asked of its address, kept with its ETag, and not asked again in the session", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    const source = new VersionedTileSource<null>({ addresses: host, hasZoom: hasModelZoom }, cache);
    expect(await fetchModelTile(host, cache, tile, source)).toEqual({ bytes: new Uint8Array([1]), fromDisk: false });
    expect(cache.entries.get(tileKey(tile))?.sourceETag).toBe('"t1"');
    expect(await fetchModelTile(host, cache, tile, source)).toEqual({ bytes: new Uint8Array([1]), fromDisk: true });
    expect(host.asked).toEqual([undefined]);
  });

  test.each([13, 17])("of zoom %i is asked of no one", async (z) => {
    const host = makeHost();
    expect(await fetchModelTile(host, makeCache(), { x: 0, y: 0, z })).toBe("zoomMissing");
    expect(host.asked).toEqual([]);
  });

  test("answered 204 has no models", async () => {
    expect(await fetchModelTile(makeHost(), makeCache(), tile)).toBeUndefined();
  });

  test("kept, is asked in a later session with its ETag, and 304 serves the copy on disk", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await fetchModelTile(host, cache, tile);
    expect(await fetchModelTile(host, cache, tile)).toEqual({ bytes: new Uint8Array([1]), fromDisk: true });
    expect(host.asked).toEqual([undefined, '"t1"']);
  });

  test("baked again since it was kept comes anew, with its new ETag", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await fetchModelTile(host, cache, tile);
    host.tile = { bytes: new Uint8Array([2]), etag: '"t2"' };
    expect(await fetchModelTile(host, cache, tile)).toEqual({ bytes: new Uint8Array([2]), fromDisk: false });
    expect(cache.entries.get(tileKey(tile))?.sourceETag).toBe('"t2"');
  });

  test("emptied since it was kept is dropped", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await fetchModelTile(host, cache, tile);
    host.tile = undefined;
    expect(await fetchModelTile(host, cache, tile)).toBeUndefined();
    expect(cache.entries.size).toBe(0);
  });

  test("with no network serves the copy on disk, and one not on disk is a failure", async () => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await fetchModelTile(host, cache, tile);
    host.reachable = false;
    expect(await fetchModelTile(host, cache, tile)).toEqual({ bytes: new Uint8Array([1]), fromDisk: true });
    await expect(fetchModelTile(host, cache, { ...tile, x: 9905 })).rejects.toBeInstanceOf(ArchiveFailure);
  });

  test.each([403, 500])("HTTP %i fails loudly whether uncached or cached (no silent fallback)", async (statusCode) => {
    const host = makeHost();
    host.tile = { bytes: new Uint8Array([1]), etag: '"t1"' };
    const cache = makeCache();
    await fetchModelTile(host, cache, tile);

    const failingHost = {
      async conditionalTileBytes(): Promise<ConditionalOutcome> {
        throw new ArchiveFailure({ kind: "http", statusCode, body: "denied", retryAfter: undefined });
      },
    };
    await expect(fetchModelTile(failingHost, cache, { ...tile, x: 9905 })).rejects.toMatchObject({
      failure: { kind: "http", statusCode },
    });
    await expect(fetchModelTile(failingHost, cache, tile)).rejects.toMatchObject({
      failure: { kind: "http", statusCode },
    });
  });
});

describe("addressed model & landmark tile URL templates (signed CloudFront + ETag cache)", () => {
  const base = "https://app.endure.health/map/";
  const modelsSignedV1 = "https://assets.endure.health/tiles/models/v7/{z}/{x}/{y}.tile?Policy=eyJ1&Signature=sig_old~1&Key-Pair-Id=K111";
  const modelsSignedV2 = "https://assets.endure.health/tiles/models/v7/{z}/{x}/{y}.tile?Policy=eyJ2&Signature=sig_new~2&Key-Pair-Id=K222";
  const landmarksSignedV1 = "https://assets.endure.health/tiles/landmarks/v7/{z}/{x}/{y}.tile?Policy=eyJ1&Signature=sig_old~1&Key-Pair-Id=K111";
  const landmarksSignedV2 = "https://assets.endure.health/tiles/landmarks/v7/{z}/{x}/{y}.tile?Policy=eyJ2&Signature=sig_new~2&Key-Pair-Id=K222";

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("detects {z}/{x}/{y} templates and preserves .pmtiles archives", () => {
    expect(isAddressedTileURLTemplate(modelsSignedV1)).toBe(true);
    expect(isAddressedTileURLTemplate(landmarksSignedV1)).toBe(true);
    expect(isAddressedTileURLTemplate("tiles/models/{z}/{x}/{y}.tile")).toBe(true);
    expect(isAddressedTileURLTemplate("https://assets.endure.health/tiles/models.pmtiles")).toBe(false);
    expect(isAddressedTileURLTemplate("https://assets.endure.health/tiles/models.pmtiles?Policy=eyJ&Signature=abc")).toBe(false);
    expect(isAddressedTileURLTemplate("https://assets.endure.health/tiles/{z}/{x}.tile")).toBe(false);
  });

  test("resolves custom addressed templates for models and landmarks while preserving signed query strings and stripping query from cacheNamespace", () => {
    const models1 = resolveModelTileSourceConfig(modelsSignedV1, base);
    const models2 = resolveModelTileSourceConfig(modelsSignedV2, base);
    const landmarks1 = resolveModelTileSourceConfig(landmarksSignedV1, base);
    const landmarks2 = resolveModelTileSourceConfig(landmarksSignedV2, base);

    expect(models1.tileAddresses).toEqual({ template: modelsSignedV1, base, maximumZoom: Infinity });
    expect(models2.tileAddresses).toEqual({ template: modelsSignedV2, base, maximumZoom: Infinity });
    expect(landmarks1.tileAddresses).toEqual({ template: landmarksSignedV1, base, maximumZoom: Infinity });
    expect(landmarks2.tileAddresses).toEqual({ template: landmarksSignedV2, base, maximumZoom: Infinity });

    // Cache namespaces strip rotating signatures so ETag cache survives signature refreshes.
    expect(models1.cacheNamespace).toBe(models2.cacheNamespace);
    expect(models1.cacheNamespace).not.toContain("Policy=");
    expect(models1.cacheNamespace).not.toContain("Signature=");
    expect(landmarks1.cacheNamespace).toBe(landmarks2.cacheNamespace);
    expect(landmarks1.cacheNamespace).not.toContain("Policy=");
    // Models and landmarks stay in separate namespaces.
    expect(models1.cacheNamespace).not.toBe(landmarks1.cacheNamespace);
  });

  test("preserves hosted sentinel and .pmtiles archive mode", () => {
    const hosted = resolveModelTileSourceConfig(ImmersiveMapTilesService.modelArchiveURL, base);
    expect(hosted.tileAddresses).toEqual({ template: ImmersiveMapTilesService.modelTileURLTemplate, base, maximumZoom: Infinity });
    expect(hosted.cacheNamespace).toBe(ImmersiveMapTilesService.modelArchiveURL);

    const pmtiles = resolveModelTileSourceConfig("https://assets.endure.health/tiles/models.pmtiles?Policy=eyJ1&Signature=abc", base);
    expect(pmtiles.tileAddresses).toBeUndefined();
    expect(pmtiles.archiveURL).toBe("https://assets.endure.health/tiles/models.pmtiles?Policy=eyJ1&Signature=abc");
    expect(pmtiles.cacheNamespace).toBe("https://assets.endure.health/tiles/models.pmtiles");
  });

  test("end-to-end signed CloudFront 200+ETag -> rotated signature 304 hit -> 204 empty -> 403/500 loud failure", async () => {
    // Namespaced in-memory store mirroring PreparedTileDiskCache keyed by `${namespace}|${tileKey(t)}`.
    const db = new Map<string, { arena: ArrayBuffer; meta: null; sourceETag: string | undefined }>();
    const cacheFor = (namespace: string): VersionedTileCache<null> => ({
      get: async (t) => db.get(`${namespace}|${tileKey(t)}`),
      put: async (t, entry) => void db.set(`${namespace}|${tileKey(t)}`, { arena: entry.arena, meta: null, sourceETag: entry.sourceETag }),
      remove: async (t) => void db.delete(`${namespace}|${tileKey(t)}`),
    });

    const requests: { url: string; ifNoneMatch: string | undefined }[] = [];
    let responder: (url: string, ifNoneMatch: string | undefined) => Response = () =>
      new Response(new Uint8Array([9, 8, 7]), { status: 200, headers: { ETag: '"v7-tile-1"' } });
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      const ifNoneMatch = headers["If-None-Match"];
      requests.push({ url, ifNoneMatch });
      return responder(url, ifNoneMatch);
    });

    // Session 1 with signed URL V1 -> 200 + ETag.
    const cfg1 = resolveModelTileSourceConfig(modelsSignedV1, base);
    const client1 = new TileAddressClient(cfg1.tileAddresses!);
    const first = await fetchModelTile(client1, cacheFor(cfg1.cacheNamespace), tile);
    expect(first).toEqual({ bytes: new Uint8Array([9, 8, 7]), fromDisk: false });
    expect(requests[0]).toEqual({
      url: "https://assets.endure.health/tiles/models/v7/14/9904/5121.tile?Policy=eyJ1&Signature=sig_old~1&Key-Pair-Id=K111",
      ifNoneMatch: undefined,
    });

    // Session 2 after CloudFront signature rotation -> query-stripped cache key hits, sends If-None-Match on V2 signed URL, 304 serves disk copy!
    responder = (_url, ifNoneMatch) => (ifNoneMatch === '"v7-tile-1"' ? new Response(null, { status: 304 }) : new Response(null, { status: 500 }));
    const cfg2 = resolveModelTileSourceConfig(modelsSignedV2, base);
    expect(cfg2.cacheNamespace).toBe(cacheNamespaceForURL(modelsSignedV1, base));
    const client2 = new TileAddressClient(cfg2.tileAddresses!);
    const second = await fetchModelTile(client2, cacheFor(cfg2.cacheNamespace), tile);
    expect(second).toEqual({ bytes: new Uint8Array([9, 8, 7]), fromDisk: true });
    expect(requests[1]).toEqual({
      url: "https://assets.endure.health/tiles/models/v7/14/9904/5121.tile?Policy=eyJ2&Signature=sig_new~2&Key-Pair-Id=K222",
      ifNoneMatch: '"v7-tile-1"',
    });

    // HTTP 204 -> empty tile (no models), does not throw.
    responder = () => new Response(null, { status: 204 });
    expect(await fetchModelTile(client2, cacheFor(cfg2.cacheNamespace), { ...tile, x: 9906 })).toBeUndefined();

    // HTTP 403 (expired signature) -> fails loudly with ArchiveFailure(403).
    responder = () => new Response("AccessDenied", { status: 403 });
    await expect(fetchModelTile(client2, cacheFor(cfg2.cacheNamespace), { ...tile, x: 9907 })).rejects.toMatchObject({
      failure: { kind: "http", statusCode: 403 },
    });

    // HTTP 500 -> fails loudly with ArchiveFailure(500).
    responder = () => new Response("Internal Error", { status: 500 });
    await expect(fetchModelTile(client2, cacheFor(cfg2.cacheNamespace), { ...tile, x: 9908 })).rejects.toMatchObject({
      failure: { kind: "http", statusCode: 500 },
    });

    // Landmark horizon template (z14) works identically with signed query strings and 200+ETag -> 304.
    const lmkCfg1 = resolveModelTileSourceConfig(landmarksSignedV1, base);
    const lmkCfg2 = resolveModelTileSourceConfig(landmarksSignedV2, base);
    responder = () => new Response(new Uint8Array([4, 5, 6]), { status: 200, headers: { ETag: '"lmk-1"' } });
    const lmkFirst = await fetchModelTile(new TileAddressClient(lmkCfg1.tileAddresses!), cacheFor(lmkCfg1.cacheNamespace), tile);
    expect(lmkFirst).toEqual({ bytes: new Uint8Array([4, 5, 6]), fromDisk: false });
    responder = (_url, ifNoneMatch) => (ifNoneMatch === '"lmk-1"' ? new Response(null, { status: 304 }) : new Response(null, { status: 500 }));
    const lmkSecond = await fetchModelTile(new TileAddressClient(lmkCfg2.tileAddresses!), cacheFor(lmkCfg2.cacheNamespace), tile);
    expect(lmkSecond).toEqual({ bytes: new Uint8Array([4, 5, 6]), fromDisk: true });
    expect(requests[requests.length - 1]).toEqual({
      url: "https://assets.endure.health/tiles/landmarks/v7/14/9904/5121.tile?Policy=eyJ2&Signature=sig_new~2&Key-Pair-Id=K222",
      ifNoneMatch: '"lmk-1"',
    });
  });

  test("ImmersiveMapSettings.modelArchive and .landmarkArchive accept signed addressed templates and apply live", () => {
    const updated = daySettings.modelArchive(modelsSignedV1).landmarkArchive(landmarksSignedV1);
    expect(updated.data.modelArchive.archiveURL).toBe(modelsSignedV1);
    expect(updated.data.landmarkArchive?.archiveURL).toBe(landmarksSignedV1);
    const plan = planSettingsApplication(daySettings, updated);
    expect(plan.requiresRendererRecreation).toBe(false);
    expect([...plan.actions]).toEqual(["liveApply"]);
    expect(plan.changedDomains.has("modelArchive")).toBe(true);
  });
});
