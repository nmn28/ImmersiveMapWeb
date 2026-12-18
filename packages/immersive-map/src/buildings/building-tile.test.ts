// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The building tile from its bytes to what a frame draws and reads of it:
// the worker's parse, the disk's copy, and the models' buildings left out.

import { beforeAll, describe, expect, test } from "vitest";
import type { VersionedTileOutcome } from "../tile/loading/versioned/versioned-tile-source.ts";
import { ArchiveFailure } from "../tile/loading/archive-client.ts";
import type { PreparedTileEntry } from "../tile/loading/prepared-tile-cache.ts";
import type { Tile } from "../tile/tile.ts";
import { buildingMvt, makeTestParser, prepareBuildings, type TestBuilding } from "../testing/building-tiles.ts";
import { makeFakeDevice } from "../testing/fake-gpu.ts";
import type { TileParser } from "../wasm/worker_wasm/worker_wasm.js";
import { BuildingRoofCoverage } from "./building-coverage.ts";
import { BuildingTile } from "./building-tile.ts";
import { BuildingTileLoader, buildingTileNamespace, type KeptBuildingTileMeta } from "./building-tile-loader.ts";

let parser: TileParser;
beforeAll(async () => {
  parser = await makeTestParser();
});

const tower: TestBuilding = { id: 41, at: [600, 600], side: 400, height: 90, model: "tower" };
const house: TestBuilding = { id: 42, at: [2600, 2600], side: 300, height: 12 };
const tiles: Tile[] = [
  { z: 13, x: 5353, y: 3502 },
  { z: 14, x: 10707, y: 7005 },
  { z: 15, x: 21415, y: 14010 },
];

describe("BuildingTile", () => {
  test.each(tiles)("of zoom $z leaves out the building its model stands in for, and nothing else", (tile) => {
    const made = BuildingTile.make(makeFakeDevice().device, tile, prepareBuildings(parser, tile, [tower, house]))!;
    const whole = made.geometry.indexCount;
    expect(made.isFlat).toBe(false);
    expect(made.contents.withoutModels(["another", "Tower"]), "an id is taken letter for letter").toBeUndefined();
    const layout = made.contents.withoutModels(["tower"])!;
    expect(layout.indexCount).toBeGreaterThan(0);
    expect(layout.indexCount).toBeLessThan(whole);
    made.destroy();
    const alone = BuildingTile.make(makeFakeDevice().device, tile, prepareBuildings(parser, tile, [tower]))!;
    expect(layout.indexCount + alone.geometry.indexCount, "the house is whole").toBe(whole);
    expect(alone.contents.withoutModels(["tower"])!.indexCount).toBe(0);
    alone.destroy();
  });

  test("roofs stand a label on the building it names, as far as it has risen", () => {
    const tile = tiles[2]!;
    const made = BuildingTile.make(makeFakeDevice().device, tile, prepareBuildings(parser, tile, [tower, house]))!;
    const roofs = new BuildingRoofCoverage();
    const at = (id: bigint) => roofs.roofOfLabel(id, tile.z, tile.x, tile.y, 800 / 4096, 800 / 4096);
    const { z, x, y } = tile;
    roofs.add(z, x, y, 15, made.id, made.contents, 1);
    const full = at(41n);
    expect(full).toBeGreaterThan(0);
    expect(at(42n), "the lower house has its own roof").toBeLessThan(full);
    expect(at(43n), "no building of that name draws").toBe(0);
    roofs.clear();
    expect(roofs.isEmpty).toBe(true);
    roofs.add(z, x, y, 15, made.id, made.contents, 0.5);
    expect(at(41n)).toBeCloseTo(full / 2, 3);
    made.destroy();
    roofs.free();
  });

  test("whose spans do not fit its arena is none", () => {
    const tile = tiles[2]!;
    const prepared = prepareBuildings(parser, tile, [house]);
    expect(BuildingTile.make(makeFakeDevice().device, tile, { ...prepared, arena: prepared.arena.slice(0, 64) })).toBeUndefined();
  });
});

/** A versioned source that answers `answers` in turn. */
function makeOrigin(...answers: (VersionedTileOutcome<KeptBuildingTileMeta> | Error)[]) {
  const origin = {
    kept: [] as PreparedTileEntry<KeptBuildingTileMeta>[],
    discarded: 0,
    tile: async () => {
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    keep: async (_tile: Tile, entry: PreparedTileEntry<KeptBuildingTileMeta>) => void origin.kept.push(entry),
    discard: async () => void origin.discarded++,
  };
  return origin;
}

describe("BuildingTileLoader", () => {
  const tile = tiles[1]!;
  const fresh = (buildings: TestBuilding[]): VersionedTileOutcome<KeptBuildingTileMeta> => ({ kind: "fresh", bytes: buildingMvt(buildings), sourceETag: '"t1"' });
  const loader = (origin: ReturnType<typeof makeOrigin>) => new BuildingTileLoader(origin, parser, parser.buildingFormatVersion);

  test("keeps a tile prepared, and reads it back as it was", async () => {
    const origin = makeOrigin(fresh([tower, house]));
    const loaded = await loader(origin).load(tile);
    expect(loaded.kind).toBe("tile");
    expect(origin.kept[0]!.sourceETag).toBe('"t1"');
    const later = makeOrigin({ kind: "kept", entry: origin.kept[0]! });
    expect(await loader(later).load(tile)).toEqual(loaded);
    expect([later.kept.length, later.discarded]).toEqual([0, 0]);
  });

  test("asks the source again for a copy it cannot read", async () => {
    const whole = makeOrigin(fresh([house]));
    await loader(whole).load(tile);
    const entry = whole.kept[0]!;
    for (const bad of [{ ...entry, arena: entry.arena.slice(0, 100) }, { ...entry, meta: { ...entry.meta, meta: { ...entry.meta.meta, formatVersion: -1 } } }]) {
      const origin = makeOrigin({ kind: "kept", entry: bad }, fresh([house]));
      expect((await loader(origin).load(tile)).kind).toBe("tile");
      expect([origin.discarded, origin.kept.length]).toEqual([1, 1]);
    }
  });

  test("tells an empty tile, one that cannot be read and one that did not come apart", async () => {
    expect(await loader(makeOrigin({ kind: "missing" })).load(tile)).toEqual({ kind: "missing" });
    expect(await loader(makeOrigin(fresh([]))).load(tile)).toEqual({ kind: "missing" });
    expect(await loader(makeOrigin({ kind: "fresh", bytes: new Uint8Array([0x1a, 0xff, 1]), sourceETag: undefined })).load(tile)).toMatchObject({ kind: "failed", failure: "unreadable" });
    const busy = new ArchiveFailure({ kind: "http", statusCode: 429, body: "", retryAfter: 30 });
    expect(await loader(makeOrigin(busy)).load(tile)).toEqual({ kind: "failed", failure: "unavailable", reason: "HTTP 429", retryAfter: 30 });
  });

  test("another format or another style is another place on disk", () => {
    const places = [buildingTileNamespace("a", 1, 1), buildingTileNamespace("a", 2, 1), buildingTileNamespace("a", 1, 2), buildingTileNamespace("b", 1, 1)];
    expect(new Set(places).size).toBe(4);
  });
});
