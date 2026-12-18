// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { daySettings, nightSettings } from "../testing/day-settings.ts";
import { buildingTileSource } from "./building-tiles-settings.ts";
import { ImmersiveMapSettings } from "./immersive-map-settings.ts";
import { planSettingsApplication } from "./settings-application-planner.ts";

const template = "https://tiles.example.com/{z}/{x}/{y}.mvt";
const source = (settings: ImmersiveMapSettings) => buildingTileSource(settings.data.buildingTiles);

describe("the building tiles' settings", () => {
  test("the style files name a source, in front of which no model stands by a bias", () => {
    for (const settings of [daySettings, nightSettings]) {
      expect(source(settings)).toMatchObject({ tileURLTemplate: expect.stringContaining("{z}/{x}/{y}") });
      expect(settings.data.scene.extrusion.buildingsMinimumZoom).toBe(13);
      expect(settings.data.modelArchive.minimumZoom).toBe(13);
    }
  });

  test("one source replaces the other, and null is none", () => {
    const archived = daySettings.buildingTiles({ archiveURL: "/b.pmtiles" }, { "X-Key": "1" });
    expect(source(archived)).toEqual({ archiveURL: "/b.pmtiles" });
    expect(archived.data.buildingTiles.requestHeaders).toEqual({ "X-Key": "1" });
    const addressed = archived.buildingTiles({ tileURLTemplate: template });
    expect(source(addressed)).toEqual({ tileURLTemplate: template });
    expect(addressed.data.buildingTiles.requestHeaders).toEqual({});
    expect(source(addressed.buildingTiles(null))).toBeNull();
  });

  test("the budgets hold whichever source is named", () => {
    const settings = daySettings.buildingTilesSettings({ memoryBudgetInBytes: 5, diskCacheSizeInBytes: 6 }).buildingTiles({ tileURLTemplate: template });
    expect(settings.data.buildingTiles).toMatchObject({ memoryBudgetInBytes: 5, diskCacheSizeInBytes: 6, tileURLTemplate: template });
  });

  test("another source applies to the open map", () => {
    const plan = planSettingsApplication(daySettings, daySettings.buildingTiles(null));
    expect([...plan.changedDomains]).toEqual(["buildingTiles"]);
    expect(plan.requiresRendererRecreation).toBe(false);
    expect([...plan.actions]).toEqual(["liveApply"]);
  });
});
