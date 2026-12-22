// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import type { ArchiveModelFootprint } from "../render/core/scene-model-frame-state.ts";
import {
  computeBuildingSpanBounds,
  computeVertexHorizontalRadiusXY,
  isEndureFoliageAssetId,
  isInstanceSuppressedByBuildingClearance,
  propBuildingClearanceRadiusMeters,
  tileCenterGeo,
} from "./endure-math.ts";
import type { EndureBuildingPickSpan, EndureInstanceInput } from "./endure-types.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function geoOffsetEastNorth(originLat: number, originLng: number, eastM: number, northM: number): { lat: number; lng: number } {
  const oLatRad = originLat * DEG2RAD;
  const [oNx, oNy] = ImmersiveMapProjection.worldMercator(oLatRad, originLng * DEG2RAD);
  const mPerNorm = 40_075_016.686 * Math.max(1e-6, Math.abs(Math.cos(oLatRad)));
  const nx = oNx + eastM / mPerNorm;
  const ny = oNy - northM / mPerNorm;
  const lat = ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG;
  const lng = (nx - 0.5) * 360;
  return { lat, lng };
}

describe("Endure foliage crown-radius building clearance", () => {
  const { lat: tileLat, lng: tileLng } = tileCenterGeo(15, 5269, 12708);
  const { lat: kitLat, lng: kitLng } = tileCenterGeo(15, 5268, 12708);

  const procSpan: EndureBuildingPickSpan = {
    osmId: 1001,
    seed: 1,
    minX: -10,
    minY: -10,
    minZ: 0,
    maxX: 10,
    maxY: 10,
    maxZ: 20,
  };
  const kitSpan: EndureBuildingPickSpan = {
    osmId: 2002,
    seed: 2,
    minX: -8,
    minY: -8,
    minZ: 0,
    maxX: 8,
    maxY: 8,
    maxZ: 16,
  };

  const arcMin = geoOffsetEastNorth(tileLat, tileLng, -5, 55);
  const arcMax = geoOffsetEastNorth(tileLat, tileLng, 5, 65);
  const [anx0, any1] = ImmersiveMapProjection.worldMercator(arcMin.lat * DEG2RAD, arcMin.lng * DEG2RAD);
  const [anx1, any0] = ImmersiveMapProjection.worldMercator(arcMax.lat * DEG2RAD, arcMax.lng * DEG2RAD);
  const archiveFp: ArchiveModelFootprint = {
    minX: Math.min(anx0, anx1),
    minY: Math.min(any0, any1),
    maxX: Math.max(anx0, anx1),
    maxY: Math.max(any0, any1),
    minZM: 0,
    maxZM: 40,
  };

  // Z-up mesh vertices with horizontal crown radius 4.0 m (`hypot(4, 0) = 4.0`).
  const treeVerts = new Float32Array([
    0, 0, 0, 0, 0, 1, 0, 0, 0,
    4, 0, 8, 0, 0, 1, 1, 0, 1,
    0, -4, 8, 0, 0, 1, 0, 1, 1,
  ]);
  const localR = computeVertexHorizontalRadiusXY(treeVerts, 9);

  const procSource = { bounds: computeBuildingSpanBounds(tileLat, tileLng, [procSpan]), spans: [procSpan] };
  const kitSource = { bounds: computeBuildingSpanBounds(kitLat, kitLng, [kitSpan]), spans: [kitSpan] };
  const bothSources = [procSource, kitSource];

  test("computes horizontal mesh radius & classifies foliage vs street furniture", () => {
    expect(localR).toBeCloseTo(4.0, 5);
    expect(isEndureFoliageAssetId("h4bp_tree_oak_m_flat")).toBe(true);
    expect(isEndureFoliageAssetId("tp_palm_tall")).toBe(true);
    expect(isEndureFoliageAssetId("bush_round")).toBe(true);
    expect(isEndureFoliageAssetId("shrub_01")).toBe(true);
    expect(isEndureFoliageAssetId("cactus_saguaro")).toBe(true);
    expect(isEndureFoliageAssetId("grass_tuft_01")).toBe(true);
    expect(isEndureFoliageAssetId("flower_bed_red")).toBe(true);
    expect(isEndureFoliageAssetId("wisl_53_table")).toBe(false);
    expect(isEndureFoliageAssetId("bench_wood_01")).toBe(false);
    expect(propBuildingClearanceRadiusMeters("h4bp_tree_oak_m_flat", localR, 1.0)).toBeCloseTo(4.0, 5);
    expect(propBuildingClearanceRadiusMeters("wisl_53_table", 1.2, 1.0)).toBe(0);
  });

  test("1. tree with trunk 2.0 m outside procedural building and crown_r = 4.0 m IS suppressed", () => {
    const pos = geoOffsetEastNorth(tileLat, tileLng, 12.0, 0.0);
    const inst: EndureInstanceInput = { lng: pos.lng, lat: pos.lat, scale: 1.0 };
    expect(isInstanceSuppressedByBuildingClearance("h4bp_tree_oak_m_flat", localR, inst, true, [], [procSource])).toBe(true);
  });

  test("2. tree with trunk 5.5 m outside procedural building and crown_r = 4.0 m IS kept", () => {
    const pos = geoOffsetEastNorth(tileLat, tileLng, 15.5, 0.0);
    const inst: EndureInstanceInput = { lng: pos.lng, lat: pos.lat, scale: 1.0 };
    expect(isInstanceSuppressedByBuildingClearance("h4bp_tree_oak_m_flat", localR, inst, true, [], [procSource])).toBe(false);
  });

  test("3. tree overlapping a kit building span by crown radius IS suppressed (cross-tile)", () => {
    const pos = geoOffsetEastNorth(kitLat, kitLng, 10.0, 0.0);
    const inst: EndureInstanceInput = { lng: pos.lng, lat: pos.lat, scale: 1.0 };
    expect(isInstanceSuppressedByBuildingClearance("h4bp_tree_oak_m_flat", localR, inst, true, [], [kitSource])).toBe(true);
  });

  test("4. tree overlapping an archive model / landmark footprint by crown radius IS suppressed", () => {
    const pos = geoOffsetEastNorth(tileLat, tileLng, 7.0, 60.0);
    const inst: EndureInstanceInput = { lng: pos.lng, lat: pos.lat, scale: 1.0 };
    expect(isInstanceSuppressedByBuildingClearance("h4bp_tree_oak_m_flat", localR, inst, true, [archiveFp], [])).toBe(true);
  });

  test("5. non-tile prop_* tree batch overlapping procedural building IS suppressed", () => {
    const pos = geoOffsetEastNorth(tileLat, tileLng, 12.0, 0.0);
    const inst: EndureInstanceInput = { lng: pos.lng, lat: pos.lat, scale: 1.0 };
    expect(isInstanceSuppressedByBuildingClearance("h4bp_tree_oak_m_flat", localR, inst, false, [], bothSources)).toBe(true);
  });

  test("6. cafe table (wisl_53_table, non-foliage) 0.7 m from building wall is NOT suppressed", () => {
    const pos = geoOffsetEastNorth(tileLat, tileLng, 10.7, 0.0);
    const inst: EndureInstanceInput = { lng: pos.lng, lat: pos.lat, scale: 1.0 };
    expect(isInstanceSuppressedByBuildingClearance("wisl_53_table", 1.2, inst, true, [archiveFp], bothSources)).toBe(false);
    expect(isInstanceSuppressedByBuildingClearance("wisl_53_table", 1.2, inst, false, [archiveFp], bothSources)).toBe(false);
  });

  test("7. landmark (landmark === true) is NEVER suppressed", () => {
    const inst: EndureInstanceInput = { lng: tileLng, lat: tileLat, scale: 1.0, landmark: true };
    expect(isInstanceSuppressedByBuildingClearance("h4bp_tree_oak_m_flat", localR, inst, true, [archiveFp], bothSources)).toBe(false);
  });
});
