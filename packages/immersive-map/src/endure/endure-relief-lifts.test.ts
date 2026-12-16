// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { daySettings } from "../testing/day-settings.ts";
import { makePlaceTile, type ResidentTile } from "../tile/placement/place-tile.ts";
import { GroundReliefUniform } from "../tile/relief/frame/ground-relief-uniform.ts";
import { halves } from "../tile/relief/store/half-float.ts";
import { loadUntil, makeTestRelief } from "../tile/relief/testing/ground-relief-fakes.ts";
import { type Tile, tileParentAt } from "../tile/tile.ts";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import { reliefLiftWorldZ, writeTileModelUniform } from "./endure-math.ts";
import {
  EndureBuildingReliefLifts,
  EndurePropGroundCache,
  parseSlippyTileKey,
  resolveEndureDisplacement,
  resolveEndureGroundRelief,
  sampleEndureGroundMetresAtGeo,
  tileFromGeo,
  tileSizeMetres,
} from "./endure-relief-lifts.ts";
import type { EndureInstanceInput } from "./endure-types.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

/** Mountain View Fayette Park / The Dean coordinates. */
const FAYETTE_PARK_LAT = 37.3900;
const FAYETTE_PARK_LNG = -122.0800;

/**
 * Generates a realistic 64x64 Mountain View elevation tile (gentle foothill gradient
 * ~15 m to ~26 m across Fayette Park / The Dean, with subtle local relief undulation).
 */
function mountainViewTerrainGrid(size = 64): number[] {
  const metres = new Array<number>(size * size);
  for (let row = 0; row < size; row++) {
    const v = row / (size - 1);
    for (let col = 0; col < size; col++) {
      const u = col / (size - 1);
      // Gentle slope toward Santa Cruz Mountains (SW higher, NE toward Bay lower)
      const baseSlope = 16.6 + (1 - u) * 4.2 + v * 3.8;
      const undulation = 0.65 * Math.sin(u * Math.PI * 3.0) * Math.cos(v * Math.PI * 2.5);
      metres[row * size + col] = baseSlope + undulation;
    }
  }
  return metres;
}

/** Converts tile-local ground-relative `(eastM, northM)` inside slippy tile `tile` to `(lngDeg, latDeg)`. */
function tileLocalMetresToGeo(tile: Tile, eastM: number, northM: number): { readonly lng: number; readonly lat: number } {
  const sizeM = tileSizeMetres(tile);
  const count = 2 ** tile.z;
  const u = Math.min(Math.max(eastM / sizeM, 0), 1);
  const v = Math.min(Math.max(1 - northM / sizeM, 0), 1);
  const nx = (tile.x + u) / count;
  const ny = (tile.y + v) / count;
  const lng = ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * RAD2DEG;
  const lat = ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG;
  return { lng, lat };
}

describe("EndureReliefLifts WGSL contracts, cache semantics, and Mountain View near+far grounding proof", () => {
  test("synced WGSL shaders expose exact relief bindings across buildings, kit-tiles, water, and model-tiles", () => {
    const buildingsWgsl = readFileSync(new URL("./endure-buildings.wgsl", import.meta.url), "utf8");
    const kitTilesWgsl = readFileSync(new URL("./endure-kit-tiles.wgsl", import.meta.url), "utf8");
    const waterWgsl = readFileSync(new URL("./endure-water.wgsl", import.meta.url), "utf8");
    const modelTileWgsl = readFileSync(new URL("../scene-models/shaders/model-tile.wgsl", import.meta.url), "utf8");

    // Procedural buildings + contact shadows + shadow caster
    expect(buildingsWgsl).toContain("@group(2) @binding(0) var<storage, read> buildingLifts: array<vec2f>;");
    expect(buildingsWgsl).toContain("@group(2) @binding(1) var<uniform> reliefLift: EndureReliefLiftUniform;");
    expect(buildingsWgsl).toContain("@group(2) @binding(2) var reliefHeights: texture_2d<f32>;");
    expect(buildingsWgsl).toContain("@group(2) @binding(3) var reliefSampler: sampler;");
    expect(buildingsWgsl).toContain("fn vs_shadow(@location(0) pos: vec3f, @location(4) seed_facade: vec4f)");

    // Pack-building kit tiles
    expect(kitTilesWgsl).toContain("@group(3) @binding(0) var<uniform> kitRelief: EndureKitReliefUniform;");
    expect(kitTilesWgsl).toContain("@group(3) @binding(1) var kitReliefHeights: texture_2d<f32>;");
    expect(kitTilesWgsl).toContain("@group(3) @binding(2) var kitReliefSampler: sampler;");
    expect(kitTilesWgsl).toContain("let liftWorldZ = kitReliefWorldLiftZ(instRow0.w, instRow1.w);");

    // Water tiles
    expect(waterWgsl).toContain("@group(2) @binding(0) var<uniform> waterRelief: EndureWaterReliefUniform;");
    expect(waterWgsl).toContain("@group(2) @binding(1) var waterReliefHeights: texture_2d<f32>;");
    expect(waterWgsl).toContain("@group(2) @binding(2) var waterReliefSampler: sampler;");
    expect(waterWgsl).toContain("worldPos4.z += liftWorldZ + clearanceM * tile.originMetres.z;");

    // Model-tile landmarks (112B ModelTileDraw with groundZ, modelSeed, tileOriginAndScale)
    expect(modelTileWgsl).toContain("groundZ: f32,");
    expect(modelTileWgsl).toContain("modelSeed: u32,");
    expect(modelTileWgsl).toContain("tileOriginAndScale: vec4f,");
    expect(modelTileWgsl).toContain("out.lightingParams = vec4f(draw.nightFactor, draw.landmarkUplight, draw.isLandmark, draw.groundZ);");
  });

  test("EndureBuildingReliefLifts caches by (terrain.id, revision, count) and handles flat vs sloped footprints", async () => {
    const tile15 = tileFromGeo(FAYETTE_PARK_LNG, FAYETTE_PARK_LAT, 15);
    const disp12 = tileParentAt(tile15, 12)!;
    const settings = { ...daySettings.tiles.groundRelief, isEnabled: true, exaggeration: 1.5, appearZoom: 5, collapseZoom: 22 };
    // Steep 20m/tile east-west slope across the z12 tile
    const steepGrid = Array.from({ length: 16 * 16 }, (_, idx) => {
      const col = idx % 16;
      return 10 + col * 12; // 10 m .. 190 m across z12 -> ~22 m across z15
    });
    const testRelief = makeTestRelief(settings, () => ({ metres: steepGrid }));
    expect(await loadUntil(testRelief, [disp12], () => testRelief.store.terrain(disp12) !== undefined)).toBe(true);

    const [cx, cy] = ImmersiveMapProjection.worldMercator(FAYETTE_PARK_LAT * DEG2RAD, FAYETTE_PARK_LNG * DEG2RAD);
    testRelief.state.setFrame(16.0, [cx, cy], undefined, true);
    testRelief.state.setWorldScale([cx, cy], 1024);
    testRelief.state.setActive(true);
    testRelief.state.setDatum(40);
    const frame = testRelief.state.frame;
    const ground = frame.relief(tile15, disp12)!;
    expect(ground).toBeDefined();

    // Building 0: wide footprint spanning > 0.5 m slope -> upper = maxCorner, base = minCorner - 1.0
    // Building 1: narrow footprint spanning < 0.5 m -> upper = centroid, base = minCorner - 0.15
    const anchors = new Float32Array([
      400, 400, 320, 380, 480, 420,
      500, 500, 499, 499, 501, 501,
    ]);
    const cacheKey = { id: "tile-15" };
    const lifts = new EndureBuildingReliefLifts<typeof cacheKey>();
    const first = lifts.getOrCompute(cacheKey, tile15, anchors, ground);
    const second = lifts.getOrCompute(cacheKey, tile15, anchors, ground);
    expect(second).toBe(first); // exact cached reference hit!
    expect(first.count).toBe(2);

    const sizeM = tileSizeMetres(tile15);
    const sample = (e: number, n: number) => ground.metresAtTileUV(e / sizeM, 1 - n / sizeM);
    const b0Corners = [sample(320, 380), sample(480, 380), sample(320, 420), sample(480, 420)];
    expect(Math.max(...b0Corners) - Math.min(...b0Corners)).toBeGreaterThan(0.5);
    expect(first.pairs[0]).toBeCloseTo(Math.max(...b0Corners), 4);
    expect(first.pairs[1]).toBeCloseTo(Math.min(...b0Corners) - 1.0, 4);

    const b1Corners = [sample(499, 499), sample(501, 499), sample(499, 501), sample(501, 501)];
    expect(Math.max(...b1Corners) - Math.min(...b1Corners)).toBeLessThanOrEqual(0.5);
    expect(first.pairs[2]).toBeCloseTo(sample(500, 500), 4);
    expect(first.pairs[3]).toBeCloseTo(Math.min(...b1Corners) - 0.15, 4);

    // Simulate an edge weld bumping terrain.revision -> cache invalidates and recomputes!
    ground.terrain.writeTexels(halves([99]), 0, 0, 1, 1);
    const afterWeld = lifts.getOrCompute(cacheKey, tile15, anchors, ground);
    expect(afterWeld).not.toBe(first);
    expect(afterWeld.revision).toBe(first.revision + 1);

    // Slippy key parsing & default controller debugGroundContactError
    expect(parseSlippyTileKey("15/5269/12699")).toEqual({ z: 15, x: 5269, y: 12699 });
    expect(parseSlippyTileKey("water:15/5269/12699")).toEqual({ z: 15, x: 5269, y: 12699 });
    expect(parseSlippyTileKey("ocean")).toBeNull();
    const ctrl = new ImmersiveMapEndureController();
    expect(ctrl.debugGroundContactError().maxErrorMeters).toBe(0);
  });

  test("Mountain View Fayette Park / The Dean (37.3900, -122.0800): 20 buildings + 10 relativeToGround props grounded at BOTH near (z16.0) and far (z14.5) cameras with 0.000000 m error", async () => {
    const tile15 = tileFromGeo(FAYETTE_PARK_LNG, FAYETTE_PARK_LAT, 15);
    const tile14 = tileParentAt(tile15, 14)!;
    const disp12 = tileParentAt(tile15, 12)!;

    const settings = {
      ...daySettings.tiles.groundRelief,
      isEnabled: true,
      exaggeration: 1.5, // non-unit exaggeration proves heights are never stretched while lifts match exact drawn ground!
      appearZoom: 5,
      collapseZoom: 22,
      displacementMaximumZoom: 12,
    };
    const mvGrid = mountainViewTerrainGrid(64);
    const testRelief = makeTestRelief(settings, () => ({ metres: mvGrid }));
    expect(await loadUntil(testRelief, [disp12], () => testRelief.store.terrain(disp12) !== undefined)).toBe(true);

    // Build 20 procedural buildings around Fayette Park / The Dean inside tile15 (ground-relative local metres).
    const buildingCount = 20;
    const buildingAnchors = new Float32Array(buildingCount * 6);
    const buildingHeightsM: number[] = [];
    for (let i = 0; i < buildingCount; i++) {
      const col = i % 5;
      const row = Math.floor(i / 5);
      // Spread across Fayette Park / The Dean neighborhood in tile15 (120 m .. 840 m)
      const cx = 140 + col * 165;
      const cy = 150 + row * 185;
      const halfW = 10 + (i % 3) * 4;
      const halfD = 9 + (i % 4) * 3;
      const b = i * 6;
      buildingAnchors[b + 0] = cx;
      buildingAnchors[b + 1] = cy;
      buildingAnchors[b + 2] = cx - halfW;
      buildingAnchors[b + 3] = cy - halfD;
      buildingAnchors[b + 4] = cx + halfW;
      buildingAnchors[b + 5] = cy + halfD;
      buildingHeightsM.push(12 + (i % 6) * 3.5);
    }

    // Build 10 relativeToGround instanced props (trees, streetlamps, benches) around Fayette Park / The Dean.
    const props: EndureInstanceInput[] = [];
    for (let i = 0; i < 10; i++) {
      const eastM = 180 + (i % 5) * 150;
      const northM = 220 + Math.floor(i / 5) * 320;
      const geo = tileLocalMetresToGeo(tile15, eastM, northM);
      props.push({
        id: `mv_prop_${i}`,
        lng: geo.lng,
        lat: geo.lat,
        altitudeMeters: 0,
        relativeToGround: true,
        clampSeaLevel: true,
        category: i < 5 ? "tree" : "prop",
      });
    }

    const [centerX, centerY] = ImmersiveMapProjection.worldMercator(FAYETTE_PARK_LAT * DEG2RAD, FAYETTE_PARK_LNG * DEG2RAD);
    const buildingLiftsCache = new EndureBuildingReliefLifts<{ readonly tileKey: string }>();
    const propGroundCache = new EndurePropGroundCache();
    const bldgKey = { tileKey: `${tile15.z}/${tile15.x}/${tile15.y}` };

    const cameras = [
      {
        label: "NEAR (z16.0)",
        zoom: 16.0,
        renderMapSize: 256 * 2 ** 16.0,
        tileZoomLevel: 15,
        groundPlacements: [makePlaceTile<ResidentTile>({ tile: tile15 }, { tile: tile15, worldWrap: 0 }, { terrain: disp12, displacement: disp12 })],
      },
      {
        label: "FAR  (z14.5)",
        zoom: 14.5,
        renderMapSize: 256 * 2 ** 14.5,
        tileZoomLevel: 14,
        // At far camera z14.5, ground draws z14 ancestor tile with the SAME displacement tile disp12!
        groundPlacements: [makePlaceTile<ResidentTile>({ tile: tile14 }, { tile: tile14, worldWrap: 0 }, { terrain: disp12, displacement: disp12 })],
      },
    ] as const;

    const lines: string[] = [];
    lines.push("Mountain View Fayette Park / The Dean (37.3900, -122.0800) Grounding Proof:");

    for (const cam of cameras) {
      testRelief.state.setFrame(cam.zoom, [centerX, centerY], undefined, true);
      testRelief.state.setWorldScale([centerX, centerY], cam.renderMapSize);
      testRelief.state.setActive(true);
      const datumM = testRelief.state.frame.elevation([centerX, centerY], 12) ?? 16.6;
      testRelief.state.setDatum(datumM);
      const relief = testRelief.state.frame;

      const resolvedDisp = resolveEndureDisplacement(tile15, cam.groundPlacements, relief, cam.tileZoomLevel);
      expect(resolvedDisp).toEqual(disp12);

      const tileGround = resolveEndureGroundRelief(tile15, cam.groundPlacements, relief, cam.tileZoomLevel)!;
      expect(tileGround).toBeDefined();

      const lifts = buildingLiftsCache.getOrCompute(bldgKey, tile15, buildingAnchors, tileGround);
      const tileU = ImmersiveMapProjection.worldUnitsPerMeter(FAYETTE_PARK_LAT * DEG2RAD, cam.renderMapSize);
      const tileUbo = new Float32Array(20);
      writeTileModelUniform(tileUbo, 0, 0, 0, tileU, 0, 0, 0, tileU, tileU);
      const worldPerMetre = relief.strength * relief.worldUnitsPerMetre;
      expect(worldPerMetre).toBeCloseTo(
        relief.strength * GroundReliefUniform.worldUnitsPerMetre(centerY, cam.renderMapSize),
        12,
      );

      lines.push(`\n=== ${cam.label} (groundTile=z${cam.tileZoomLevel}, disp=z${disp12.z}/${disp12.x}/${disp12.y}, datum=${datumM.toFixed(3)}m, strength=${relief.strength}) ===`);
      lines.push("Type     | ID           | objectBaseZ (world) | drawnGroundZ (world) | |err| (m)");
      lines.push("---------|--------------|---------------------|----------------------|----------");

      let maxBldgErrM = 0;
      for (let i = 0; i < buildingCount; i++) {
        const b = i * 6;
        const cx = buildingAnchors[b + 0]!;
        const cy = buildingAnchors[b + 1]!;
        const minE = buildingAnchors[b + 2]!;
        const minN = buildingAnchors[b + 3]!;
        const maxE = buildingAnchors[b + 4]!;
        const maxN = buildingAnchors[b + 5]!;
        const upperLiftM = lifts.pairs[i * 2]!;
        const baseLiftM = lifts.pairs[i * 2 + 1]!;

        // GPU vertex shader worldZ for ground-relative base (pos.z = 0) before skirt, plus roof height verification:
        const objectBaseZ = tileUbo[14]! + reliefLiftWorldZ(relief, upperLiftM);
        const roofWorldZ = tileUbo[14]! + buildingHeightsM[i]! * tileUbo[10]! + reliefLiftWorldZ(relief, upperLiftM);
        expect((roofWorldZ - objectBaseZ) / tileU).toBeCloseTo(buildingHeightsM[i]!, 3);

        // Drawn ground Z from the active visible ground placement's displacement terrain at the exact same geo coordinate:
        const sampleDrawnAtLocal = (e: number, n: number) => {
          const geo = tileLocalMetresToGeo(tile15, e, n);
          return sampleEndureGroundMetresAtGeo(geo.lng, geo.lat, cam.groundPlacements, relief, cam.tileZoomLevel)!;
        };
        const cM = sampleDrawnAtLocal(cx, cy);
        const corners = [
          sampleDrawnAtLocal(minE, minN),
          sampleDrawnAtLocal(maxE, minN),
          sampleDrawnAtLocal(minE, maxN),
          sampleDrawnAtLocal(maxE, maxN),
        ];
        const minC = Math.min(...corners);
        const maxC = Math.max(...corners);
        const expectedGroundM = maxC - minC > 0.5 ? maxC : cM;
        const drawnGroundZ = reliefLiftWorldZ(relief, expectedGroundM);
        // Base skirt always extends below lowest footprint corner so no building floats on a slope.
        expect(baseLiftM).toBeLessThanOrEqual(minC);

        const errM = Math.abs(objectBaseZ - drawnGroundZ) / worldPerMetre;
        if (errM > maxBldgErrM) maxBldgErrM = errM;
        lines.push(
          `building | bldg_${String(i).padStart(2, "0")}      | ${objectBaseZ.toExponential(6).padStart(19)} | ${drawnGroundZ.toExponential(6).padStart(20)} | ${errM.toFixed(6)}`,
        );
      }

      let maxPropErrM = 0;
      for (let i = 0; i < props.length; i++) {
        const inst = props[i]!;
        const sampledM = propGroundCache.sample(inst, inst.lng, inst.lat, cam.groundPlacements, relief, cam.tileZoomLevel)!;
        expect(sampledM).toBeDefined();
        const clampedM = inst.clampSeaLevel ? Math.max(0, sampledM) : sampledM;
        const objectBaseZ = reliefLiftWorldZ(relief, clampedM) + (inst.altitudeMeters ?? 0) * tileU;

        // Ground placement's exact drawn ground Z at the prop's (lng, lat):
        const groundM = sampleEndureGroundMetresAtGeo(inst.lng, inst.lat, cam.groundPlacements, relief, cam.tileZoomLevel)!;
        const drawnGroundZ = reliefLiftWorldZ(relief, Math.max(0, groundM));

        const errM = Math.abs(objectBaseZ - drawnGroundZ) / worldPerMetre;
        if (errM > maxPropErrM) maxPropErrM = errM;
        lines.push(
          `prop     | ${String(inst.id).padEnd(12)} | ${objectBaseZ.toExponential(6).padStart(19)} | ${drawnGroundZ.toExponential(6).padStart(20)} | ${errM.toFixed(6)}`,
        );
      }

      const maxOverallErrM = Math.max(maxBldgErrM, maxPropErrM);
      lines.push(
        `SUMMARY ${cam.label}: maxBuildingErr=${maxBldgErrM.toFixed(6)} m, maxPropErr=${maxPropErrM.toFixed(6)} m, maxOverallErr=${maxOverallErrM.toFixed(6)} m`,
      );

      expect(maxBldgErrM).toBeLessThanOrEqual(0.05);
      expect(maxPropErrM).toBeLessThanOrEqual(0.05);
      expect(maxOverallErrM).toBeLessThan(1e-6);
    }

    console.log(lines.join("\n"));
  });
});
