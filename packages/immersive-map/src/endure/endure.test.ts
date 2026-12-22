// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { planSettingsApplication } from "../configuration/settings-application-planner.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { ReplacedBuildings, SceneModelFrameState } from "../render/core/scene-model-frame-state.ts";
import { filterTreeInstancesWithEndureSuppression } from "../tile/drawers/tree-instance-ranges.ts";
import { ImmersiveMapSceneModel } from "../scene-models/immersive-map-scene-model.ts";
import { ImmersiveMapSceneModelsController } from "../scene-models/immersive-map-scene-models-controller.ts";
import { SceneModelPresentationStateStore } from "../scene-models/presentation/scene-model-presentation-state-store.ts";
import { daySettings } from "../testing/day-settings.ts";
import { RenderLoopDriver } from "../ui/render-loop-pacing.ts";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import {
  buildCloudDomeMesh,
  buildDrapedRouteMesh,
  buildEndureTreeSuppression,
  buildLightningBoltVertices,
  buildOverlayVolumesMesh,
  computeInstancedBatchBounds,
  computeVertexAabb,
  ENDURE_DEFAULT_CULL_DISTANCE_METERS,
  flatWorldToGeo,
  geoToFlatWorld,
  isEndureTreeAssetId,
  isLowGroundcoverAssetId,
  isTileAabbVisibleInClip,
  parseTilePropKey,
  partitionAndSortTileQuarters,
  propDensityShare,
  propThinnedCount,
  rayIntersectAabb,
  rayIntersectSphere,
  rayIntersectTriangle,
  reliefDatumZAndScale,
  reliefLiftWorldZ,
  reliefZFromMetres,
  resolveInstanceMaxDistance,
  TILE_PROP_FULL_DENSITY_ZOOM,
  TILE_PROP_FULL_DETAIL_ZOOM,
  TILE_PROP_MAXIMUM_PER_TILE,
  TILE_PROP_MINIMUM_ZOOM,
  TILE_PROP_NEAR_DETAIL_ZOOM,
  TILE_PROP_QUARTER_LOD0_MAX_DISTANCE_M,
  tileAabbCenterXyDistance,
  tileAabbWithinXyDistance,
  tileAabbXyDistance,
  tileCenterGeo,
  tilePropDensityShare,
  tilePropDetailLevel,
  tilePropQuarterDetailLevel,
  tilePropQuarterDrawnCount,
  treeInstancePriority,
  writeEndureInstanceRecord,
  writeTileModelUniform,
} from "./endure-math.ts";
import { kitTileAabbWithinDistance } from "./endure-kit-tiles.ts";
import {
  applyEndureEnvironmentToSettings,
  defaultEndureEnvironment,
  ENDURE_ENVIRONMENT_UNIFORM_BYTES,
  mergeEndureEnvironment,
  sunDirectionFromAngles,
  writeEndureEnvironmentUniform,
} from "./endure-uniform.ts";

describe("EndureEnvironmentUniform", () => {
  test("packs 160 bytes matching endure-common.wgsl layout", () => {
    expect(ENDURE_ENVIRONMENT_UNIFORM_BYTES).toBe(160);
    const buf = new Float32Array(ENDURE_ENVIRONMENT_UNIFORM_BYTES / 4);
    const env = mergeEndureEnvironment(defaultEndureEnvironment, {
      sunAzimuthDeg: 180,
      sunAltitudeDeg: 45,
      sunColor: [1, 0.8, 0.6],
      sunIntensity: 1.5,
      ambientColor: [0.2, 0.3, 0.4],
      ambientIntensity: 0.5,
      night: 0.25,
      dusk: 0.5,
      localHour: 19.5,
      fogColor: [0.5, 0.6, 0.7],
      fogNearMeters: 250,
      fogFarMeters: 2400,
      snowDepth: 0.4,
      wetness: 0.75,
      bloomStrength: 0.35,
      ssaoStrength: 0.6,
      lightningFlash: 0.2,
      avatarCutout: { screenX: 400, screenY: 300, ndcDepth: 0.5, radiusPx: 48 },
      iceCover: 0.8,
      riverIceCover: 0.4,
      seaIceCover: 0.1,
      iceThickness: 0.35,
      windSpeed: 10,
      windDirectionDeg: 90,
      swellHeight: 1.8,
      rainIntensity: 0.65,
      cloudCover: 0.7,
    });
    writeEndureEnvironmentUniform(buf, env, {
      timeSec: 42.5,
      highlightSeed: 1234,
      lightningFlashOverride: 0.9,
      cameraDistScale: 12.5,
      viewportAspect: 16 / 9,
    });

    const expectedSun = sunDirectionFromAngles(180, 45);
    expect(buf[0]).toBeCloseTo(expectedSun[0], 5);
    expect(buf[1]).toBeCloseTo(expectedSun[1], 5);
    expect(buf[2]).toBeCloseTo(expectedSun[2], 5);
    expect(buf[3]).toBeCloseTo(0.25, 5);
    expect(buf[4]).toBeCloseTo(1.5, 5);
    expect(buf[5]).toBeCloseTo(1.2, 5);
    expect(buf[6]).toBeCloseTo(0.9, 5);
    expect(buf[7]).toBeCloseTo(0.5, 5);
    expect(buf[8]).toBeCloseTo(0.1, 5);
    expect(buf[11]).toBeCloseTo(19.5, 5);
    expect(buf[15]).toBeCloseTo(250, 5);
    expect(buf[16]).toBeCloseTo(2400, 5);
    expect(buf[17]).toBeCloseTo(0.4, 5);
    expect(buf[18]).toBeCloseTo(0.75, 5);
    expect(buf[19]).toBeCloseTo(42.5, 5);
    expect(buf[20]).toBeCloseTo(0.35, 5);
    expect(buf[21]).toBeCloseTo(0.6, 5);
    expect(buf[22]).toBeCloseTo(0.9, 5);
    expect(buf[23]).toBeCloseTo(1234, 5);
    expect(buf[24]).toBeCloseTo(400, 5);
    expect(buf[27]).toBeCloseTo(48, 5);
    expect(buf[28]).toBeCloseTo(0.8, 5);
    expect(buf[32]).toBeCloseTo(10, 5);
    expect(buf[35]).toBeCloseTo(0.7, 5);
    expect(buf[36]).toBeCloseTo(10, 4);
    expect(buf[37]).toBeCloseTo(0, 4);
    expect(buf[38]).toBeCloseTo(12.5, 5);
    expect(buf[39]).toBeCloseTo(16 / 9, 5);
  });

  test("syncing Endure environment into ImmersiveMapSettings is strictly liveApply", () => {
    const env = mergeEndureEnvironment(defaultEndureEnvironment, {
      sunAzimuthDeg: 240,
      sunAltitudeDeg: 20,
      dusk: 0.8,
      night: 0.2,
      fogColor: [0.85, 0.55, 0.35],
    });
    const updated = applyEndureEnvironmentToSettings(daySettings, env);
    const plan = planSettingsApplication(daySettings, updated);
    expect(plan.requiresRendererRecreation).toBe(false);
    expect([...plan.actions]).toEqual(["liveApply"]);
  });
});

describe("No Double Buildings", () => {
  test("ReplacedBuildings merges global appHiddenOsmIds across all zooms", () => {
    const base = new ReplacedBuildings({ 15: [10, 20] });
    const withApp = base.withGlobalHiddenIds(new Set<bigint | number>([99n, 100]));
    expect(withApp.isEmpty).toBe(false);
    expect([...withApp.ids(14)].sort((a, b) => a - b)).toEqual([99, 100]);
    expect([...withApp.ids(15)].sort((a, b) => a - b)).toEqual([10, 20, 99, 100]);
    expect(withApp.equals(base)).toBe(false);
    expect(withApp.equals(base.withGlobalHiddenIds(new Set([99, 100])))).toBe(true);
  });

  test("SceneModelFrameState strips proceduralCoveredTiles atomically per tile and per quarter", () => {
    const state = new SceneModelFrameState();
    state.proceduralCoveredTiles = new Set(["15/100/200", "15/101/200"]);
    // Exact z15 match -> hidden completely
    expect(state.uncoveredBuildingQuarters({ z: 15, x: 100, y: 200 }, 0b1111)).toBe(0);
    // z14 parent has NW (bit 0 -> 100,200) and NE (bit 1 -> 101,200) covered; SW (bit 2) and SE (bit 3) stay!
    expect(state.uncoveredBuildingQuarters({ z: 14, x: 50, y: 100 }, 0b1111)).toBe(0b1100);
    // z16 child under covered z15 ancestor -> hidden completely
    expect(state.uncoveredBuildingQuarters({ z: 16, x: 200, y: 400 }, 0b1111)).toBe(0);
    // Uncovered tile stays intact
    expect(state.uncoveredBuildingQuarters({ z: 14, x: 51, y: 100 }, 0b1111)).toBe(0b1111);

    // Multi-zoom descendant suppression (D-02): z15 tile 15/5269/12708 clears the matching
    // quarter of BOTH z14 parent 14/2634/6354 (bit 1 -> 0b1101) AND z13 grandparent 13/1317/3177 (bit 0 -> 0b1110).
    state.proceduralCoveredTiles = new Set(["15/5269/12708"]);
    expect(state.uncoveredBuildingQuarters({ z: 14, x: 2634, y: 6354 }, 0b1111)).toBe(0b1101);
    expect(state.uncoveredBuildingQuarters({ z: 13, x: 1317, y: 3177 }, 0b1111)).toBe(0b1110);
    // Sibling z13 tile unaffected
    expect(state.uncoveredBuildingQuarters({ z: 13, x: 1318, y: 3177 }, 0b1111)).toBe(0b1111);

    // Persistent across per-frame reset()
    state.proceduralCoveredTiles = new Set(["15/100/200", "15/101/200"]);
    state.appHiddenOsmIds = new Set([42n]);
    state.replacedBuildings = new ReplacedBuildings({ 14: [7], 15: [3, 7] });
    expect(state.modelArchiveReplacedOsmIds()).toEqual([3, 7]);
    state.reset();
    expect(state.proceduralCoveredTiles.size).toBe(2);
    expect(state.appHiddenOsmIds.size).toBe(1);
    expect(state.modelArchiveReplacedOsmIds()).toEqual([]);
  });

  test("evictProceduralBuildingTile clears proceduralCoveredTiles and synchronous pending GPU bytes", () => {
    const ctrl = new ImmersiveMapEndureController();
    let syncedCovered: readonly string[] = [];
    ctrl.attachHost({
      requestFrame: () => undefined,
      syncEngineEnvironment: () => undefined,
      syncHiddenBuildings: (_hidden, covered) => {
        syncedCovered = [...covered];
      },
      syncContinuousRendering: () => undefined,
      pick: () => null,
      getGpuBytes: () => 0,
      onBeforeFrame: () => () => undefined,
    });

    ctrl.upsertProceduralBuildingTile({
      key: "15/5269/12708",
      z: 15,
      x: 5269,
      y: 12708,
      tileLat: 37.4,
      tileLng: -122.1,
      vertices: new Float32Array(14 * 3),
      opaqueIndices: new Uint32Array([0, 1, 2]),
      contactIndices: new Uint32Array(0),
    });
    ctrl.setProceduralCoveredTiles(["15/5269/12708", "15/5270/12708"]);
    const beforeBytes = ctrl.getEffectiveBuildingAndWaterGpuBytes();
    expect(beforeBytes).toBeGreaterThan(0);

    ctrl.evictProceduralBuildingTile("15/5269/12708");
    expect(ctrl.proceduralCoveredTiles.has("15/5269/12708")).toBe(false);
    expect(ctrl.proceduralCoveredTiles.has("15/5270/12708")).toBe(true);
    expect(syncedCovered).toEqual(["15/5270/12708"]);
    expect(ctrl.getEffectiveBuildingAndWaterGpuBytes()).toBe(0);

    // unregisterInstancedAsset removes registered asset
    ctrl.registerInstancedAsset("prop:bench#0", {
      vertices: new Float32Array(9 * 3),
      indices: new Uint32Array([0, 1, 2]),
    });
    expect(ctrl.instancedAssets.has("prop:bench#0")).toBe(true);
    expect(ctrl.unregisterInstancedAsset("prop:bench#0")).toBe(true);
    expect(ctrl.instancedAssets.has("prop:bench#0")).toBe(false);
    expect(ctrl.unregisterInstancedAsset("prop:bench#0")).toBe(false);
  });
});

describe("Endure math, meshes, culling, and picking", () => {
  test("geoToFlatWorld and flatWorldToGeo round-trip accurately", () => {
    const pan: [number, number] = [0.123, -0.456];
    const mapSize = 1024;
    const { x, y } = geoToFlatWorld(-122.4194, 37.7749, pan, mapSize);
    const back = flatWorldToGeo(x, y, pan, mapSize);
    expect(back.lng).toBeCloseTo(-122.4194, 6);
    expect(back.lat).toBeCloseTo(37.7749, 6);
  });

  test("instance distance culling defaults and mirrored negative-scale flag", () => {
    expect(ENDURE_DEFAULT_CULL_DISTANCE_METERS.prop).toBe(450);
    expect(ENDURE_DEFAULT_CULL_DISTANCE_METERS.tree).toBe(600);
    expect(ENDURE_DEFAULT_CULL_DISTANCE_METERS.landmark).toBe(4500);
    expect(resolveInstanceMaxDistance({ lng: 0, lat: 0, category: "prop" })).toBe(450);
    expect(resolveInstanceMaxDistance({ lng: 0, lat: 0, category: "tree" })).toBe(600);
    expect(resolveInstanceMaxDistance({ lng: 0, lat: 0, landmark: true })).toBe(4500);

    const out = new Float32Array(20);
    writeEndureInstanceRecord(out, 0, 10, 20, 30, 0.5, {
      lng: 0,
      lat: 0,
      scale: [-1, 1, 1],
      nightLit: true,
      windEnabled: true,
      tint: [0.8, 0.9, 1.0],
    });
    expect(out[12]).toBeCloseTo(10, 5);
    expect(out[13]).toBeCloseTo(20, 5);
    expect(out[14]).toBeCloseTo(30, 5);
    // bit 0 (nightLit=1) | bit 2 (mirrored=4) | bit 4 (windEnabled=16) = 21
    expect(out[19]).toBe(21);
  });

  test("draped route, overlay volumes, cloud dome, lightning, and ray intersection math", () => {
    const project = (lng: number, lat: number, alt: number): readonly [number, number, number, number] => [lng * 100, lat * 100, alt, 1];
    const route = buildDrapedRouteMesh(
      {
        id: "r1",
        widthMeters: 6,
        points: [
          { lng: 0, lat: 0 },
          { lng: 1, lat: 0 },
          { lng: 1, lat: 1 },
        ],
      },
      project,
    );
    expect(route.vertices.length).toBe(3 * 2 * 9);
    expect(route.indices.length).toBe(2 * 6);

    const volumes = buildOverlayVolumesMesh(
      [
        { id: "fire", kind: "wildfireHotspot", lng: 0, lat: 0, radiusMeters: 25, heightMeters: 120, color: [1, 0.3, 0.1, 0.8] },
        {
          id: "perim",
          kind: "firePerimeter",
          ring: [
            [0, 0],
            [0.01, 0],
            [0.01, 0.01],
            [0, 0],
          ],
          heightMeters: 200,
          color: [1, 0.2, 0.05, 0.6],
        },
      ],
      project,
    );
    expect(volumes.vertices.length).toBeGreaterThan(0);
    expect(volumes.indices.length).toBeGreaterThan(0);

    const dome = buildCloudDomeMesh(8, 16);
    expect(dome.vertices.length).toBe(9 * 17 * 3);
    expect(dome.indices.length).toBe(8 * 16 * 6);

    const bolts = buildLightningBoltVertices([{ segments: [{ from: [0, 0, 500], to: [0, 0, 0], intensity: 1 }] }], [1, 0, 0], project);
    expect(bolts.length).toBe(6 * 4);

    const aabb = computeVertexAabb(new Float32Array([-2, -3, 0, 4, 5, 10]), 3);
    expect(aabb.minX).toBe(-2);
    expect(aabb.maxZ).toBe(10);
    expect(rayIntersectAabb(0, 0, 20, 0, 0, -1, -2, -3, 0, 4, 5, 10)).toBeCloseTo(10, 5);
    expect(rayIntersectSphere(0, 0, 10, 0, 0, -1, 0, 0, 0, 2)).toBeCloseTo(8, 5);
    expect(rayIntersectTriangle(0.25, 0.25, 5, 0, 0, -1, 0, 0, 0, 1, 0, 0, 0, 1, 0)).toBeCloseTo(5, 5);
  });
});

describe("ImmersiveMapEndureController & RenderLoopDriver", () => {
  test("3-tier render policy routes weather/water to ambient (20 fps idle / 10 s pause) and explicit to continuous", () => {
    const ctrl = new ImmersiveMapEndureController();
    const continuousHistory: boolean[] = [];
    const ambientHistory: boolean[] = [];
    const replacedHistory: (readonly number[])[] = [];
    ctrl.onReplacedBuildingIdsChanged((ids) => replacedHistory.push([...ids]));

    ctrl.attachHost({
      requestFrame: () => undefined,
      syncEngineEnvironment: () => undefined,
      syncHiddenBuildings: () => undefined,
      syncContinuousRendering: (active) => continuousHistory.push(active),
      syncAmbientRendering: (active) => ambientHistory.push(active),
      pick: () => null,
      getGpuBytes: () => 4096,
      onBeforeFrame: () => () => undefined,
    });

    expect(ctrl.needsContinuousRendering).toBe(false);
    expect(ctrl.needsAmbientRendering).toBe(false);
    expect(ctrl.renderMode).toBe("paused");
    expect(ctrl.getGpuBytes()).toBe(4096);

    ctrl.setWeather({ species: "rain", intensity: 0.7 });
    expect(ctrl.needsContinuousRendering).toBe(false);
    expect(ctrl.needsAmbientRendering).toBe(true);
    expect(ctrl.renderMode).toBe("ambient");
    ctrl.setWeather({ species: "none", intensity: 0, cloudCover: 0 });
    expect(ctrl.needsAmbientRendering).toBe(false);
    expect(ctrl.renderMode).toBe("paused");

    ctrl.setDynamicWaterMesh("ocean", 37.7, -122.4, new Float32Array(30), new Uint32Array([0, 1, 2]));
    expect(ctrl.needsContinuousRendering).toBe(false);
    expect(ctrl.needsAmbientRendering).toBe(true);
    ctrl.setDynamicWaterMesh("ocean", 37.7, -122.4, new Float32Array(0), new Uint32Array(0));
    expect(ctrl.needsAmbientRendering).toBe(false);

    ctrl.setContinuousRendering(true);
    expect(ctrl.needsContinuousRendering).toBe(true);
    expect(ctrl.renderMode).toBe("continuous");
    ctrl.setContinuousRendering(false);
    expect(ctrl.needsContinuousRendering).toBe(false);
    expect(ctrl.renderMode).toBe("paused");
    expect(continuousHistory.at(-1)).toBe(false);
    expect(ambientHistory.at(-1)).toBe(false);

    ctrl.publishModelArchiveReplacedOsmIds([101, 202]);
    ctrl.publishModelArchiveReplacedOsmIds([101, 202]);
    expect(replacedHistory).toEqual([[101, 202]]);
    expect(ctrl.getModelArchiveReplacedOsmIds()).toEqual([101, 202]);
  });

  test("RenderLoopDriver onBeforeFrame and setContinuousRendering run and stop cleanly", () => {
    const callbacks: ((t: number) => void)[] = [];
    const ticks: [number, number][] = [];
    let now = 0;
    const driver = new RenderLoopDriver({
      configuration: daySettings.data.renderLoop,
      renderFrame: () => true,
      scheduler: {
        requestAnimationFrame: (cb) => callbacks.push(cb),
        cancelAnimationFrame: () => undefined,
      },
      now: () => now,
    });
    const unsub = driver.onBeforeFrame((dt, t) => ticks.push([dt, t]));
    driver.setContinuousRendering(true);
    for (let i = 0; i < 3; i++) {
      now += 1 / 60;
      const due = callbacks.splice(0);
      for (const cb of due) cb(now * 1000);
    }
    expect(ticks.length).toBe(3);
    expect(ticks[0]![0]).toBe(0);
    expect(ticks[1]![0]).toBeCloseTo(1 / 60, 5);
    driver.setContinuousRendering(false);
    now += 1 / 60;
    for (const cb of callbacks.splice(0)) cb(now * 1000);
    expect(driver.isRunning).toBe(false);
    unsub();
  });
});

describe("SceneModelsController pitch/roll/bearing & setPose", () => {
  test("supports arbitrary bearingDegrees, pitchDegrees, rollDegrees and instant setPose snap", () => {
    const ctrl = new ImmersiveMapSceneModelsController();
    ctrl.add(
      ImmersiveMapSceneModel.make({
        id: 7,
        source: "bike.glb",
        coordinate: { latitude: 37.77, longitude: -122.41 },
        bearingDegrees: 45,
        pitchDegrees: 12,
        rollDegrees: -18,
      }),
    );
    expect(ctrl.model(7)?.headingDegrees).toBe(45);
    expect(ctrl.model(7)?.pitchDegrees).toBe(12);
    expect(ctrl.model(7)?.rollDegrees).toBe(-18);

    const store = new SceneModelPresentationStateStore();
    store.apply(ctrl.consumeSnapshot()!, 0);

    ctrl.setPose(7, {
      coordinate: { latitude: 37.78, longitude: -122.42 },
      altitudeMeters: 5,
      bearingDegrees: 90,
      pitchDegrees: -15,
      rollDegrees: 25,
    });
    const snap = ctrl.consumeSnapshot()!;
    store.apply(snap, 1);
    const presented = store.presentedEntries(1)[0]!;
    expect(presented.coordinate.latitude).toBeCloseTo(37.78, 6);
    expect(presented.coordinate.longitude).toBeCloseTo(-122.42, 6);
    expect(presented.altitudeMeters).toBe(5);
    expect(store.hasActiveAnimations).toBe(false);
  });
});

describe("Endure 3D night shaders, sRGB prop upload, and relief datum grounding", () => {
  test("Bug 1: endure-kit-tiles.wgsl implements per-window 2.5m x 3.2m grid matching endure-buildings.wgsl", () => {
    const kitTilesWgsl = readFileSync(new URL("./endure-kit-tiles.wgsl", import.meta.url), "utf8");
    const buildingsWgsl = readFileSync(new URL("./endure-buildings.wgsl", import.meta.url), "utf8");

    expect(kitTilesWgsl).toContain("facadeHash21(windowCell + vec2f(in.instSeed * 100.0, 0.0)) < litShare");
    expect(kitTilesWgsl).toContain("vec2f(floor(horiz / 2.5), floor(max(in.localPos.z, 0.0) / 3.2))");
    expect(kitTilesWgsl).toContain("smoothstep(22.0, 26.0, h)");
    expect(kitTilesWgsl).toContain("srgb_to_linear(vec3f(0.08, 0.10, 0.15))");
    expect(kitTilesWgsl).toContain("mix(vec3f(1.0, 0.77, 0.42), vec3f(0.81, 0.89, 1.0)");
    expect(buildingsWgsl).toContain("smoothstep(22.0, 26.0, h)");
    expect(buildingsWgsl).toContain("srgb_to_linear(vec3f(0.08, 0.10, 0.15))");
  });

  test("Bug 2: syncInstancedAssets uploads rgba8unorm-srgb and endure-kits.wgsl has moonlit nightFill + linear_to_srgb", () => {
    const kitsWgsl = readFileSync(new URL("./endure-kits.wgsl", import.meta.url), "utf8");
    const subsystemTs = readFileSync(new URL("./endure-world-subsystem.ts", import.meta.url), "utf8");

    expect(kitsWgsl).toContain("srgb_to_linear(vec3f(0.55, 0.62, 0.74))");
    expect(kitsWgsl).toContain("let nightLight = max(direct + ambient, nightFill * 0.85) + flash;");
    expect(kitsWgsl).toContain("return vec4f(linear_to_srgb(color), tex.a);");
    expect(subsystemTs).toContain("this.acquireSharedInstancedTexture(`endure kit tex ${id}`, mesh.texture)");
    expect(subsystemTs).toContain("this.uploadSrgbMipmappedTexture(label,");
    expect(subsystemTs).not.toContain("uploadTexture(this.device");
  });

  test("Bug 3: uniform tile_u local scaling + world-Z EndureReliefLifts ground Mountain View at 0.000 m delta without stretching heights", () => {
    const u = 0.0000125; // representative worldUnitsPerMetre at z16 Mountain View
    const mvRelief = {
      isActive: true,
      datumMetres: 16.6,
      strength: 1.0,
      worldUnitsPerMetre: u,
    };

    // Ground-relative local metres: tile model scales uniformly by tile_u with originZ = 0.
    const { originZ, zScale } = reliefDatumZAndScale(mvRelief, u);
    expect(originZ).toBe(0);
    expect(zScale).toBe(u);
    const tileUbo = new Float32Array(20);
    writeTileModelUniform(tileUbo, 10, 20, originZ, u, 10, 20, originZ, u, zScale);
    expect(tileUbo[10]).toBe(Math.fround(u));
    expect(tileUbo[14]).toBe(0);

    // Building base at local z=0 lifted by 16.6 m lands at worldZ = 0.0 (exact match to GroundReliefFrame).
    const buildingLiftZ = reliefLiftWorldZ(mvRelief, 16.6);
    const groundReliefZ = (16.6 - mvRelief.datumMetres) * mvRelief.strength * mvRelief.worldUnitsPerMetre;
    expect(Math.abs(buildingLiftZ - groundReliefZ) / u).toBeLessThan(1e-9);

    // Building on a 56.6 m hill with 2x relief exaggeration: base matches GroundReliefFrame AND 20m roof height is NOT stretched!
    const exagRelief = { ...mvRelief, strength: 2.0 };
    const exag = reliefDatumZAndScale(exagRelief, u);
    expect(exag.originZ).toBe(0);
    expect(exag.zScale).toBe(u);
    const hillLiftZ = reliefLiftWorldZ(exagRelief, 56.6);
    const hillGroundZ = (56.6 - exagRelief.datumMetres) * exagRelief.strength * exagRelief.worldUnitsPerMetre;
    expect(Math.abs(hillLiftZ - hillGroundZ) / u).toBeLessThan(1e-9);
    const roofHeightMeters = (20 * exag.zScale) / u;
    expect(roofHeightMeters).toBeCloseTo(20, 9);

    // Absolute-elevation prop with altitudeMeters = 16.6 m lands at worldZ = 0.0.
    const propWorldZ = reliefZFromMetres(mvRelief, 16.6, u);
    expect(Math.abs(propWorldZ - groundReliefZ) / u).toBeLessThan(1e-9);

    // Kit tile AABB distance check uses lifted originZ + uniform local scale so elevated tiles near camera are not culled.
    expect(
      kitTileAabbWithinDistance(0, 0, hillLiftZ, u, [-50, -50, 0], [50, 50, 24], 0, 0, hillGroundZ, 1 / u, 600, u),
    ).toBe(true);

    // Inactive relief yields 0 lift and uniform local scale.
    const flat = reliefDatumZAndScale({ ...mvRelief, isActive: false }, u);
    expect(flat.originZ).toBe(0);
    expect(flat.zScale).toBe(u);
    expect(reliefLiftWorldZ({ ...mvRelief, isActive: false }, 56.6)).toBe(0);
    expect(reliefZFromMetres(undefined, 12, u)).toBeCloseTo(12 * u, 12);
  });

  test("propDensityShare / propThinnedCount / computeInstancedBatchBounds & Playground=48 shader parity", () => {
    // Small scatter (<= 160m): z15.2..16.8 -> 0.30..1.0
    expect(propDensityShare(120, 15.19)).toBe(0);
    expect(propDensityShare(120, 15.2)).toBeCloseTo(0.30, 5);
    expect(propDensityShare(160, 16.0)).toBeCloseTo(0.65, 5);
    expect(propDensityShare(160, 16.8)).toBeCloseTo(1.0, 5);

    // Medium props (160..=320m): z14.5..16.2 -> 0.35..1.0
    expect(propDensityShare(240, 14.49)).toBe(0);
    expect(propDensityShare(240, 14.5)).toBeCloseTo(0.35, 5);
    expect(propDensityShare(320, 16.2)).toBeCloseTo(1.0, 5);

    // Trees / large props (320..=700m): z13.5..15.5 -> 0.40..1.0
    expect(propDensityShare(600, 13.49)).toBe(0);
    expect(propDensityShare(600, 13.5)).toBeCloseTo(0.40, 5);
    expect(propDensityShare(600, 14.5)).toBeCloseTo(0.70, 5);
    expect(propDensityShare(700, 15.5)).toBeCloseTo(1.0, 5);

    // Landmarks (> 700m): never thinned
    expect(propDensityShare(4500, 8.0)).toBe(1.0);
    expect(propDensityShare(701, 10.0)).toBe(1.0);

    // Priority prefix slicing
    expect(propThinnedCount(100, 0)).toBe(0);
    expect(propThinnedCount(100, 0.30)).toBe(30);
    expect(propThinnedCount(10, 0.35)).toBe(4);
    expect(propThinnedCount(1, 0.30)).toBe(1);
    expect(propThinnedCount(100, 1.0)).toBe(100);

    const bounds = computeInstancedBatchBounds(
      [
        { lng: -122.084, lat: 37.386, maxDistanceMeters: 140 },
        { lng: -122.083, lat: 37.387, maxDistanceMeters: 140 },
      ],
      4,
    );
    expect(bounds.maxDrawDistanceMeters).toBe(140);
    expect(bounds.centerLng).toBeCloseTo(-122.0835, 6);
    expect(bounds.centerLat).toBeCloseTo(37.3865, 6);
    expect(bounds.boundingRadiusMeters).toBeGreaterThan(60);
    expect(bounds.boundingRadiusMeters).toBeLessThan(150);

    // Verify Playground = 48 matte night balance in endure-water.wgsl
    const waterWgsl = readFileSync(new URL("./endure-water.wgsl", import.meta.url), "utf8");
    expect(waterWgsl).toContain("in.materialId == 48u");
    expect(waterWgsl).toContain("vec3f(0.22, 0.19, 0.16)");
  });

  test("Step 2B upstream tree quarter runs, smooth 2^(z-fullDensityZoom) share, detail 0/1 & maximumPerTile=4000", () => {
    expect(TILE_PROP_MINIMUM_ZOOM).toBe(14.0);
    expect(TILE_PROP_FULL_DENSITY_ZOOM).toBe(18.4);
    expect(TILE_PROP_NEAR_DETAIL_ZOOM).toBe(16.5);
    expect(TILE_PROP_MAXIMUM_PER_TILE).toBe(4000);

    expect(tilePropDensityShare(250, 13.99)).toBe(0);
    const share159 = tilePropDensityShare(250, 15.9);
    const share161 = tilePropDensityShare(250, 16.1);
    const share164 = tilePropDensityShare(250, 16.4);
    const share174 = tilePropDensityShare(250, 17.4);
    const share184 = tilePropDensityShare(250, 18.4);
    expect(share159).toBeCloseTo(Math.pow(2, 15.9 - 18.4), 5);
    expect(share161).toBeCloseTo(Math.pow(2, 16.1 - 18.4), 5);
    expect(share164).toBeCloseTo(0.25, 5);
    expect(share174).toBeCloseTo(0.5, 5);
    expect(share184).toBe(1.0);
    expect(share161).toBeGreaterThan(share159);
    expect(share161 - share159).toBeLessThan(0.12);

    expect(tilePropDetailLevel(16.49)).toBe(1);
    expect(tilePropDetailLevel(16.5)).toBe(0);
    expect(tilePropQuarterDrawnCount(100, share164)).toBe(25);
    expect(tilePropQuarterDrawnCount(100, share174)).toBe(50);
    expect(tilePropQuarterDrawnCount(100, 0.001)).toBe(1);
    expect(tilePropQuarterDrawnCount(0, 1.0)).toBe(0);

    expect(parseTilePropKey("tile_props:15/5268/12708:oak")).toEqual({ z: 15, x: 5268, y: 12708 });
    expect(parseTilePropKey("london_trees")).toBeNull();

    const tile = { z: 15, x: 5268, y: 12708 };
    const { lat, lng } = tileCenterGeo(tile.z, tile.x, tile.y);
    const raw = Array.from({ length: 4400 }, (_, i) => ({
      lng: lng + ((i & 1) === 0 ? -0.0004 : 0.0004) + Math.floor(i / 4) * 1e-7,
      lat: lat + ((i & 2) === 0 ? 0.0004 : -0.0004) + Math.floor(i / 4) * 1e-7,
      maxDistanceMeters: 250,
    }));
    const { quarters, quarterStarts } = partitionAndSortTileQuarters(tile, raw, TILE_PROP_MAXIMUM_PER_TILE);
    expect(quarterStarts[4]).toBe(4000);
    for (let q = 0; q < 4; q++) {
      expect(quarters[q]!.length).toBe(1000);
      for (let j = 1; j < quarters[q]!.length; j++) {
        const a = treeInstancePriority(quarters[q]![j - 1]!.lng, quarters[q]![j - 1]!.lat);
        const b = treeInstancePriority(quarters[q]![j]!.lng, quarters[q]![j]!.lat);
        expect(a[0]).toBeLessThanOrEqual(b[0]);
      }
    }
  });

  test("Step 2B tight 8-corner AABB quarter culling rejects off-screen and accepts on-screen quarters", () => {
    // Orthographic clip matrix mapping [-100, 100] x [-100, 100] x [0, 100] -> NDC [-1, 1] x [-1, 1] x [0, 1].
    const pvTile = new Float64Array([
      0.01, 0, 0, 0,
      0, 0.01, 0, 0,
      0, 0, 0.01, 0,
      0, 0, 0, 1,
    ]);
    expect(isTileAabbVisibleInClip(pvTile, -20, -20, 0, 40, 40, 15, 0)).toBe(true);
    expect(tileAabbWithinXyDistance(0, 0, -20, -20, 40, 40, 600)).toBe(true);

    // Off-screen to the right (x in [150, 350] => clip x > w).
    expect(isTileAabbVisibleInClip(pvTile, 150, -20, 0, 350, 40, 15, 0)).toBe(false);

    // Distant beyond 600 m XY distance.
    expect(tileAabbWithinXyDistance(0, 0, 700, -20, 900, 40, 600)).toBe(false);
    expect(tileAabbWithinXyDistance(200, 0, 700, -20, 900, 40, 600)).toBe(true);
  });

  test("G2 per-quarter distance-aware LOD selects d0 vs d1 by zoom and quarter-center XY distance", () => {
    expect(TILE_PROP_FULL_DETAIL_ZOOM).toBe(17.5);
    expect(TILE_PROP_QUARTER_LOD0_MAX_DISTANCE_M).toBe(180.0);

    // z < 16.5 -> always d1
    expect(tilePropQuarterDetailLevel(14.0, 0)).toBe(1);
    expect(tilePropQuarterDetailLevel(16.49, 10)).toBe(1);
    expect(tilePropQuarterDetailLevel(16.49, 400)).toBe(1);

    // 16.5 <= z < 17.5 -> d0 for <= 180 m center distance, d1 for > 180 m
    expect(tilePropQuarterDetailLevel(16.5, 0)).toBe(0);
    expect(tilePropQuarterDetailLevel(17.0, 120)).toBe(0);
    expect(tilePropQuarterDetailLevel(17.0, 180.0)).toBe(0);
    expect(tilePropQuarterDetailLevel(17.0, 180.01)).toBe(1);
    expect(tilePropQuarterDetailLevel(17.49, 250)).toBe(1);

    // z >= 17.5 -> always d0 out to full draw distance
    expect(tilePropQuarterDetailLevel(17.5, 0)).toBe(0);
    expect(tilePropQuarterDetailLevel(17.5, 500)).toBe(0);
    expect(tilePropQuarterDetailLevel(18.5, 600)).toBe(0);

    expect(tileAabbXyDistance(0, 0, -10, -10, 10, 10)).toBe(0);
    expect(tileAabbXyDistance(0, 0, 180, 0, 220, 40)).toBeCloseTo(180, 6);
    expect(tileAabbXyDistance(0, 0, 150, 0, 220, 40)).toBeCloseTo(150, 6);
    expect(tileAabbXyDistance(0, 0, 0, 0, 486, 486)).toBe(0);
    const centerDist = tileAabbCenterXyDistance(0, 0, 0, 0, 486, 486);
    expect(centerDist).toBeCloseTo(Math.hypot(243, 243), 6);
    expect(tilePropQuarterDetailLevel(17.0, centerDist)).toBe(1);

    // Fix C1 low-groundcover shadow skip filter.
    expect(isLowGroundcoverAssetId("bush_01")).toBe(true);
    expect(isLowGroundcoverAssetId("h4bp_bush_m_flat")).toBe(true);
    expect(isLowGroundcoverAssetId("itc1_Bush_01")).toBe(true);
    expect(isLowGroundcoverAssetId("h4bp_grass_s_flat")).toBe(true);
    expect(isLowGroundcoverAssetId("h4bp_flowers_01")).toBe(true);
    expect(isLowGroundcoverAssetId("tree_oak")).toBe(false);
    expect(isLowGroundcoverAssetId("h4bp_tree_oak_m_flat")).toBe(false);
    expect(isLowGroundcoverAssetId("tp_tree_pine_l")).toBe(false);
    expect(isLowGroundcoverAssetId("bench_park")).toBe(false);
    expect(isLowGroundcoverAssetId("lamp_street")).toBe(false);
    expect(isLowGroundcoverAssetId("table_picnic")).toBe(false);
  });

  test("G3 selective upstream-tree suppression handles uncovered, sparse (8 m), and CHM-covered (>= 30) z15 tiles", () => {
    expect(isEndureTreeAssetId("tree_oak")).toBe(true);
    expect(isEndureTreeAssetId("h4bp_tree_oak_m_flat")).toBe(true);
    expect(isEndureTreeAssetId("tp_tree_pine_l")).toBe(true);
    expect(isEndureTreeAssetId("h4bp_bush_boxwood")).toBe(false);
    expect(isEndureTreeAssetId("grass_tuft_a")).toBe(false);
    expect(isEndureTreeAssetId("flower_bed")).toBe(false);
    expect(isEndureTreeAssetId("bench_park")).toBe(false);
    expect(isEndureTreeAssetId("table_picnic")).toBe(false);
    expect(isEndureTreeAssetId("chair_cafe")).toBe(false);
    expect(isEndureTreeAssetId("umbrella_patio")).toBe(false);
    expect(isEndureTreeAssetId("playground_slide")).toBe(false);

    const tilePointGeo = (z: number, x: number, y: number, tx: number, ty: number) => {
      const n = 2 ** z;
      const nx = (x + tx / 4096) / n;
      const ny = (y + 1 - ty / 4096) / n;
      return {
        lng: (ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * 180) / Math.PI,
        lat: (ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * 180) / Math.PI,
      };
    };

    const pSparse1 = tilePointGeo(15, 5268, 12708, 2048, 2048);
    const pSparse2 = tilePointGeo(15, 5268, 12708, 3000, 3000);
    const chmBatch = Array.from({ length: 35 }, (_, i) => tilePointGeo(15, 5269, 12708, 500 + i * 80, 1500));

    // Verify controller updates suppression only for tree batches (NOT benches/bushes)
    const ctrl = new ImmersiveMapEndureController();
    const state = new SceneModelFrameState();
    ctrl.attachHost({
      requestFrame: () => {},
      syncEngineEnvironment: () => {},
      syncHiddenBuildings: () => {},
      syncEndureTreeSuppression: (covered, sparse) => state.setEndureTreeSuppression(covered, sparse),
      syncContinuousRendering: () => {},
      pick: () => null,
      getGpuBytes: () => 0,
      onBeforeFrame: () => () => {},
    });
    const v0 = ctrl.endureTreeSuppressionVersion;
    ctrl.setInstancedBatch("tile_props:15/5267/12710:bench_park", "bench_park", [tilePointGeo(15, 5267, 12710, 2048, 2048)]);
    expect(ctrl.endureTreeSuppressionVersion).toBe(v0);

    ctrl.setInstancedBatch("tile_props:15/5268/12708:h4bp_tree_oak", "h4bp_tree_oak", [pSparse1, pSparse2]);
    ctrl.setInstancedBatch("tile_props:15/5269/12708:tp_tree_pine", "tp_tree_pine", chmBatch);
    expect(ctrl.endureTreeCoveredZ15Tiles.has("15/5269/12708")).toBe(true);
    expect(ctrl.endureTreeCoveredZ15Tiles.has("15/5268/12708")).toBe(false);
    expect(ctrl.endureTreeSparseFootprints.length).toBe(2);
    expect(state.isEndureTreeTileCovered(15, 5269, 12708)).toBe(true);
    expect(state.isEndureTreeTileCovered(16, 5269 * 2, 12708 * 2)).toBe(true);
    expect(state.isEndureTreeTileCovered(14, 2634, 6354)).toBe(false);

    // Pack 3 upstream trees: 0 m, ~3.8 m (< 8 m), ~107 m (> 8 m).
    const buf = new ArrayBuffer(3 * 16);
    const dv = new DataView(buf);
    const trees = [
      [2048, 2048, 1],
      [2064, 2048, 2],
      [2500, 2048, 3],
    ] as const;
    trees.forEach(([tx, ty, tag], idx) => {
      dv.setFloat32(idx * 16, tx, true);
      dv.setFloat32(idx * 16 + 4, ty, true);
      dv.setFloat32(idx * 16 + 8, 15, true);
      dv.setUint32(idx * 16 + 12, tag, true);
    });
    const rawBytes = new Uint8Array(buf);
    const qstarts = [0, 0, 1, 1, 3];
    const { coveredZ15Tiles, sparseFootprints } = buildEndureTreeSuppression([[pSparse1, pSparse2], chmBatch]);

    // Case 1: Uncovered tile (Rancho San Antonio, 0 Endure trees) -> 0 upstream trees suppressed!
    expect(
      filterTreeInstancesWithEndureSuppression(15, 5267, 12710, rawBytes, 3, qstarts, [], coveredZ15Tiles, sparseFootprints),
    ).toBeNull();

    // Case 2: Sparse tile (2 Endure trees) -> only colliding trees within 8 m suppressed!
    const sparseFiltered = filterTreeInstancesWithEndureSuppression(
      15, 5268, 12708, rawBytes, 3, qstarts, [], coveredZ15Tiles, sparseFootprints,
    );
    expect(sparseFiltered).not.toBeNull();
    expect(sparseFiltered!.count).toBe(1);
    expect(new DataView(sparseFiltered!.bytes.buffer, sparseFiltered!.bytes.byteOffset).getUint32(12, true)).toBe(3);
    // Untouched at z14!
    expect(
      filterTreeInstancesWithEndureSuppression(14, 2634, 6354, rawBytes, 3, qstarts, [], coveredZ15Tiles, sparseFootprints),
    ).toBeNull();

    // Case 3: CHM-covered z15 tile (SA, >= 30 Endure trees) -> suppressed at z >= 15, untouched at z14!
    const chmZ15 = filterTreeInstancesWithEndureSuppression(
      15, 5269, 12708, rawBytes, 3, qstarts, [], coveredZ15Tiles, sparseFootprints,
    );
    expect(chmZ15).not.toBeNull();
    expect(chmZ15!.count).toBe(0);
    const chmZ16 = filterTreeInstancesWithEndureSuppression(
      16, 5269 * 2, 12708 * 2, rawBytes, 3, qstarts, [], coveredZ15Tiles, sparseFootprints,
    );
    expect(chmZ16).not.toBeNull();
    expect(chmZ16!.count).toBe(0);
    expect(
      filterTreeInstancesWithEndureSuppression(14, 2634, 6354, rawBytes, 3, qstarts, [], coveredZ15Tiles, sparseFootprints),
    ).toBeNull();
  });
});
