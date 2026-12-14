// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { VisibleTile } from "../../tile/placement/place-tile.ts";
import { type Tile, tileKey } from "../../tile/tile.ts";
import { modelTileDetailOfZoom, modelTileDetailZoom } from "./model-tile-detail.ts";
import {
  LANDMARK_MINIMUM_ZOOM,
  LANDMARK_VIEW_DISTANCE_METERS,
  landmarkHorizonTiles,
  type ModelTileDetailZooms,
  modelTileDetailAtZoom,
  modelTileZoomOfDetail,
  planModelTiles,
} from "./model-tile-planner.ts";
import { planSettingsApplication } from "../../configuration/settings-application-planner.ts";
import { daySettings } from "../../testing/day-settings.ts";

/**
 * Swift `ModelTilePlannerTests`: which level of detail a frame shows, and
 * which model tiles it draws while the tiles of that level are on their way.
 */

/** A zoom 14 tile, its four zoom 15 tiles and the zoom 16 tiles of the first of them. */
const coarse: Tile = { x: 9904, y: 5120, z: 14 };
const middle: Tile[] = [0, 1, 2, 3].map((i) => ({ x: 19808 + (i % 2), y: 10240 + Math.floor(i / 2), z: 15 }));
const fine: Tile[] = [0, 1, 2, 3].map((i) => ({ x: 39616 + (i % 2), y: 20480 + Math.floor(i / 2), z: 16 }));

const wanted = (tiles: readonly Tile[], worldWrap = 0): VisibleTile[] => tiles.map((tile) => ({ tile, worldWrap }));
const keys = (tiles: readonly Tile[]) => new Set(tiles.map(tileKey));

function plan(wantedTiles: readonly Tile[], sets: { ready?: readonly Tile[]; pending?: readonly Tile[]; loaded?: readonly Tile[]; shown?: readonly Tile[] } = {}) {
  const ready = keys(sets.ready ?? []);
  const pending = keys(sets.pending ?? []);
  const loaded = keys(sets.loaded ?? []);
  return planModelTiles(
    wanted(wantedTiles),
    (tile) => (ready.has(tileKey(tile)) ? "ready" : pending.has(tileKey(tile)) ? "pending" : "absent"),
    (tile) => loaded.has(tileKey(tile)),
    wanted(sets.shown ?? []),
  );
}

const zooms = (options: Partial<ModelTileDetailZooms>): ModelTileDetailZooms => ({ minimumZoom: 12, mediumDetailZoom: 14, highDetailZoom: 15.5, detailSwitchMargin: 0.15, ...options });

describe("the levels of detail", () => {
  it("are the tiles of zooms 14, 15 and 16", () => {
    expect([modelTileDetailZoom("low"), modelTileDetailZoom("medium"), modelTileDetailZoom("high")]).toEqual([14, 15, 16]);
    expect(modelTileDetailOfZoom(15)).toBe("medium");
    expect(modelTileDetailOfZoom(13)).toBeUndefined();
  });

  it("are the camera zoom's", () => {
    const settings = daySettings.data.modelArchive;
    expect(modelTileDetailAtZoom(14.5, undefined, settings)).toBe("low");
    expect(modelTileDetailAtZoom(15, undefined, settings)).toBe("medium");
    expect(modelTileDetailAtZoom(15.9, undefined, settings)).toBe("medium");
    expect(modelTileDetailAtZoom(16, undefined, settings)).toBe("high");
    expect(modelTileDetailAtZoom(19, undefined, settings)).toBe("high");
  });

  /** Below the models' zoom the level is the one that zoom shows, so its tiles are the ones loaded when the camera arrives. */
  it("below the minimum zoom are the one it shows", () => {
    expect(modelTileDetailAtZoom(12, undefined, zooms({ minimumZoom: 14.5, mediumDetailZoom: 14, highDetailZoom: 16 }))).toBe("medium");
  });

  /** A camera resting on a level's zoom keeps the level it has. */
  it("return only past the margin", () => {
    const settings = zooms({ detailSwitchMargin: 0.2 });
    // Up at the zoom.
    expect(modelTileDetailAtZoom(14, "low", settings)).toBe("medium");
    expect(modelTileDetailAtZoom(13.9, "medium", settings)).toBe("medium");
    expect(modelTileDetailAtZoom(13.79, "medium", settings)).toBe("low");
    expect(modelTileDetailAtZoom(15.4, "high", settings)).toBe("high");
    // Two levels at once.
    expect(modelTileDetailAtZoom(13, "high", settings)).toBe("low");
    expect(modelTileDetailAtZoom(16, "low", settings)).toBe("high");
  });

  /** An archive baked without a level shows the nearest it has. */
  it("missing from the archive are the nearest it holds", () => {
    expect(modelTileZoomOfDetail("low", new Set())).toBe(14);
    expect(modelTileZoomOfDetail("medium", new Set())).toBe(15);
    expect(modelTileZoomOfDetail("high", new Set())).toBe(16);
    // An archive of zoom 16 alone.
    expect(modelTileZoomOfDetail("low", new Set([14, 15]))).toBe(16);
    // A finer one before a coarser.
    expect(modelTileZoomOfDetail("medium", new Set([15]))).toBe(16);
    expect(modelTileZoomOfDetail("high", new Set([16]))).toBe(15);
    expect(modelTileZoomOfDetail("high", new Set([15, 16]))).toBe(14);
    expect(modelTileZoomOfDetail("medium", new Set([14, 15, 16]))).toBeUndefined();
  });
});

describe("planModelTiles", () => {
  it("draws the loaded tiles, and the pending ones wait", () => {
    const result = plan(fine, { ready: [fine[0]!, fine[1]!], pending: [fine[2]!] });
    expect(result.drawn).toEqual(wanted([fine[0]!, fine[1]!]));
    // An empty tile holds nothing back.
    expect(result.waiting).toEqual(keys([fine[2]!]));
  });

  /** Zooming in: the coarser tile on screen stays over all the wanted tiles under it, the loaded ones too, so no model draws twice, and no building waits, since its model is drawn. */
  it("keeps a coarser tile until every tile under it is in", () => {
    const waiting = plan(fine, { ready: [fine[0]!], pending: [fine[1]!], loaded: [coarse] });
    expect(waiting.drawn).toEqual(wanted([coarse]));
    expect(waiting.waiting.size).toBe(0);

    // All in: the swap is one frame.
    const arrived = plan(fine, { ready: [fine[0]!, fine[1]!], loaded: [coarse] });
    expect(arrived.drawn).toEqual(wanted([fine[0]!, fine[1]!]));
  });

  /** The nearest loaded level stands in, and only over its own ground. */
  it("lets the nearest coarser tile stand in over its own ground", () => {
    const other: Tile = { x: 39618, y: 20480, z: 16 };
    const result = plan([...fine, other], { ready: [fine[0]!, other], pending: [fine[1]!], loaded: [middle[0]!] });
    // The loaded tile under another zoom 15 tile draws as itself.
    expect(result.drawn).toEqual(wanted([middle[0]!, other]));
  });

  /** Zooming in from the middle level: its tiles on screen stand in for the full ones, not the lightest tile over them, loaded as it is. */
  it("lets the level on screen stand in before a coarser one", () => {
    const result = plan(fine, { pending: fine, loaded: [coarse, middle[0]!], shown: [middle[0]!] });
    expect(result.drawn).toEqual(wanted([middle[0]!]));
    expect(result.waiting.size).toBe(0);
  });

  /** Zooming out from the full level: its tiles on screen stand in for the middle one, not the lightest tile over them. */
  it("lets the finer tiles on screen stand in before a coarser one", () => {
    const result = plan([middle[0]!], { pending: [middle[0]!], loaded: [coarse, ...fine], shown: fine });
    expect(new Set(result.drawn.map((t) => tileKey(t.tile)))).toEqual(keys(fine));
  });

  /** The coarser tile on screen stays while the tiles under it load. */
  it("keeps a coarser tile on screen", () => {
    const result = plan(fine, { pending: fine, loaded: [coarse, middle[0]!], shown: [coarse] });
    expect(result.drawn).toEqual(wanted([coarse]));
  });

  /** Zooming out: the finer tiles on screen stay inside a wanted tile still on its way. */
  it("lets the finer tiles stand in for a tile on its way", () => {
    const result = plan([coarse], { pending: [coarse], loaded: [middle[1]!, fine[0]!, fine[3]!] });
    expect(new Set(result.drawn.map((t) => tileKey(t.tile)))).toEqual(keys([middle[1]!, fine[0]!, fine[3]!]));
    expect(result.waiting.size).toBe(0);

    const arrived = plan([coarse], { ready: [coarse], loaded: [middle[1]!, fine[0]!] });
    expect(arrived.drawn).toEqual(wanted([coarse]));
  });

  it("does not draw a finer tile under a loaded one", () => {
    const result = plan([coarse], { pending: [coarse], loaded: [middle[0]!, fine[0]!] });
    expect(result.drawn).toEqual(wanted([middle[0]!]));
  });

  /** A stand-in draws in the copy of the world its wanted tile is in. */
  it("keeps a stand-in in the copy of the world", () => {
    const result = planModelTiles(wanted([fine[0]!], 1), () => "pending", (tile) => tileKey(tile) === tileKey(coarse));
    expect(result.drawn).toEqual(wanted([coarse], 1));
  });
});

describe("landmarkHorizonTiles and settings.landmarkArchive", () => {
  it("plans z14 horizon tiles out to >=4.5 km and dedups against near-field tiles", () => {
    expect(LANDMARK_MINIMUM_ZOOM).toBe(12);
    expect(LANDMARK_VIEW_DISTANCE_METERS).toBeGreaterThanOrEqual(4500);

    // Mountain View center (~37.386, -122.084) -> z14 tile (2634, 6354)
    const all = landmarkHorizonTiles(37.386, -122.084, 0, []);
    expect(all.length).toBeGreaterThan(15);
    expect(all.every((t) => t.tile.z === 14)).toBe(true);
    expect(all.some((t) => t.tile.x === 2634 && t.tile.y === 6354)).toBe(true);

    // Passing a z15 near-field child inside z14/2634/6354 deduplicates z14/2634/6354 out of horizon!
    const nearChild: VisibleTile = { tile: { z: 15, x: 5268, y: 12708 }, worldWrap: 0 };
    const deduped = landmarkHorizonTiles(37.386, -122.084, 0, [nearChild]);
    expect(deduped.some((t) => t.tile.x === 2634 && t.tile.y === 6354)).toBe(false);
    expect(deduped.length).toBe(all.length - 1);
  });

  it("settings.landmarkArchive applies live without recreating the renderer", () => {
    const withLandmarks = daySettings.landmarkArchive("https://cdn.example.com/landmarks.pmtiles", { Authorization: "Bearer x" });
    expect(withLandmarks.data.landmarkArchive).toEqual({
      archiveURL: "https://cdn.example.com/landmarks.pmtiles",
      requestHeaders: { Authorization: "Bearer x" },
    });
    const planResult = planSettingsApplication(daySettings, withLandmarks);
    expect(planResult.changedDomains.has("modelArchive")).toBe(true);
    expect(planResult.requiresRendererRecreation).toBe(false);
  });
});
