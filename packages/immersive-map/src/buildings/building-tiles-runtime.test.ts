// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, test, vi } from "vitest";
import { buildingTileWorkerSource, BuildingTilesRuntime, type BuildingTileWorkers } from "./building-tiles-runtime.ts";
import { daySettings } from "../testing/day-settings.ts";
import { makeFakeDevice } from "../testing/fake-gpu.ts";

const page = "https://example.com/app/";
const template = "https://tiles.example.com/buildings/{z}/{x}/{y}.mvt";
const settings = daySettings.buildingTiles({ tileURLTemplate: template });

describe("buildingTileWorkerSource", () => {
  test("names the source and the headers, never a header's value", () => {
    const identity = (token: string, field = "Authorization") => buildingTileWorkerSource(daySettings.buildingTiles({ tileURLTemplate: template }, { [field]: token }), page)!.identity;
    expect(identity("one")).toBe(identity("two"));
    expect(identity("one")).not.toBe(identity("one", "X-Key"));
    const keyed = buildingTileWorkerSource(daySettings.buildingTiles({ archiveURL: "data/b.pmtiles?key=secret" }), page)!;
    expect(keyed.source).toEqual({ archiveURL: "https://example.com/app/data/b.pmtiles?key=secret" });
    expect(keyed.identity).not.toContain("secret");
  });

  test("without a source, or with the disk off, says so", () => {
    expect(buildingTileWorkerSource(daySettings.buildingTiles(null), page)).toBeUndefined();
    expect(buildingTileWorkerSource(settings.tileSettings({ preparedTileCacheEnabled: false }), page)!.diskCacheSizeInBytes).toBe(0);
    expect(buildingTileWorkerSource(settings, page)!.diskCacheSizeInBytes).toBe(daySettings.data.buildingTiles.diskCacheSizeInBytes);
  });
});

describe("BuildingTilesRuntime", () => {
  const make = () => {
    const workers = { setBuildingSource: vi.fn(), loadBuilding: vi.fn(() => Promise.resolve({ kind: "missing" as const })) } satisfies BuildingTileWorkers;
    const requestFrame = vi.fn();
    return { workers, requestFrame, runtime: new BuildingTilesRuntime(makeFakeDevice().device, requestFrame, page) };
  };

  test("has a store for a source, and none without one", () => {
    const { runtime, workers, requestFrame } = make();
    runtime.connect(workers, settings);
    const { store } = runtime;
    expect(store).toBeDefined();
    runtime.applySettings(settings.buildingTilesSettings({ memoryBudgetInBytes: 1000 }));
    expect(runtime.store, "a budget trims the store").toBe(store);
    runtime.applySettings(settings.buildingTiles(null));
    expect(runtime.store).toBeUndefined();
    expect(workers.setBuildingSource).toHaveBeenLastCalledWith(undefined);
    expect(requestFrame).toHaveBeenCalledTimes(1);
  });

  test("other workers are told the source, and a tile is asked of them", async () => {
    const { runtime, workers, requestFrame } = make();
    runtime.connect(workers, settings);
    const other = { setBuildingSource: vi.fn(), loadBuilding: vi.fn(() => Promise.resolve({ kind: "missing" as const })) };
    runtime.connect(other, settings);
    const tile = { z: 14, x: 10707, y: 7005 };
    runtime.store!.contents([tile]);
    await vi.waitFor(() => expect(requestFrame).toHaveBeenCalled());
    expect(other.setBuildingSource).toHaveBeenCalledTimes(1);
    expect(other.loadBuilding).toHaveBeenCalledWith(tile);
    expect(workers.loadBuilding).not.toHaveBeenCalled();
    expect(runtime.store!.isKnownEmpty(tile)).toBe(true);
  });
});
