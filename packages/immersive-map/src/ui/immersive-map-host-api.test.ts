// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  DEFAULT_KIT_MESH_BUDGET_BYTES,
  ENDURE_CLUSTER_OUTPUT_STRIDE,
  ENDURE_MAX_RASTER_LRU_TILES,
  ImmersiveMap,
  ImmersiveMapCameraController,
  ImmersiveMapCameraPosition,
  ImmersiveMapEndureController,
  KIT_FULL_DENSITY_ZOOM,
  KIT_MAX_DRAW_DISTANCE_METRES,
  KIT_MINIMUM_ZOOM,
  mapWasmUrls,
  preloadMapWasm,
} from "../index.ts";
import { ImmersiveMapCameraState } from "../camera/immersive-map-camera-state.ts";
import { RenderCamera } from "../camera/render-camera.ts";
import { RenderCameraPoseResolver } from "../camera/render-camera-pose-resolver.ts";
import { GeoScreenProjectionFrameConstants } from "../geo/geo-screen-projection-math.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { PresentationStateResolver } from "../presentation/presentation-state-resolver.ts";
import { daySettings } from "../testing/day-settings.ts";
import { makeFrameEvent } from "./immersive-map-view.ts";
import { projectCoordinateToCssPixels } from "./immersive-map.ts";

describe("Host API, camera.view, backendName, and preloadMapWasm", () => {
  test("camera.view exposes current MapView in radians", () => {
    const camera = new ImmersiveMapCameraController();
    expect(camera.view).toEqual({ center: [0, 0], zoom: 0, bearing: 0, pitch: 0 });

    const pos = ImmersiveMapCameraPosition.make(37.3861, -122.0839, 16, Math.PI / 4, Math.PI / 3);
    camera.jump(pos);
    expect(camera.view).toEqual({
      center: [-122.0839, 37.3861],
      zoom: 16,
      bearing: Math.PI / 4,
      pitch: Math.PI / 3,
    });
  });

  test("camera projection forwarding and ImmersiveMap host surface", () => {
    const camera = new ImmersiveMapCameraController();
    const owner = {};
    camera.attachRuntime(owner, () => undefined);
    camera.attachProjectionHost(owner, {
      project: ({ lng, lat, altitudeMeters }, alt) => ({ x: lng + 100, y: lat + 50 - (alt ?? altitudeMeters ?? 0) }),
      unproject: ({ x, y }) => ({ lng: x - 100, lat: y - 50 }),
    });
    expect(camera.project({ lng: -122, lat: 37 })).toEqual({ x: -22, y: 87 });
    expect(camera.project({ lng: -122, lat: 37 }, 2)).toEqual({ x: -22, y: 85 });
    expect(camera.project({ lng: -122, lat: 37, altitudeMeters: 3 })).toEqual({ x: -22, y: 84 });
    expect(camera.unproject({ x: -22, y: 87 })).toEqual({ lng: -122, lat: 37 });
    expect(typeof ImmersiveMap.prototype.projectCoordinate).toBe("function");
    expect(typeof ImmersiveMap.prototype.unprojectPoint).toBe("function");

    const endure = new ImmersiveMapEndureController();
    expect(endure.backendName).toBe("webgpu");

    const event = makeFrameEvent({
      frameNumber: 1,
      cpuStart: 0,
      cpuEnd: 2,
      gpuMilliseconds: 1,
      draws: 1,
      placement: { visibleTilesCount: 1, renderedTilesCount: 1, requestedTilesCount: 0 },
      transition: 1,
    });
    expect(event.backend).toBe("webgpu");
  });

  test("mapWasmUrls point to all 4 built WASM binaries and preloadMapWasm is idempotent", async () => {
    const urls = mapWasmUrls();
    for (const url of [urls.frame, urls.layer, urls.model, urls.worker]) {
      expect(existsSync(fileURLToPath(url))).toBe(true);
    }
    const first = preloadMapWasm();
    const second = preloadMapWasm();
    expect(second).toBe(first);
    await first;
  });

  test("public index re-exports Endure constants and kit configuration", () => {
    expect(ENDURE_CLUSTER_OUTPUT_STRIDE).toBeGreaterThan(0);
    expect(ENDURE_MAX_RASTER_LRU_TILES).toBe(96);
    expect(DEFAULT_KIT_MESH_BUDGET_BYTES).toBe(48 * 1024 * 1024);
    expect(KIT_MINIMUM_ZOOM).toBe(14.5);
    expect(KIT_FULL_DENSITY_ZOOM).toBe(16.5);
    expect(KIT_MAX_DRAW_DISTANCE_METRES).toBe(600);
  });

  test("projectCoordinate with altitudeMeters = 1 projects vertically above altitudeMeters = 0 at pitch 60 deg", () => {
    const drawWidth = 800;
    const drawHeight = 600;
    const lat = 37.3861;
    const lng = -122.0839;
    const center = ImmersiveMapProjection.worldMercator((lat * Math.PI) / 180, (lng * Math.PI) / 180);
    const cameraState = ImmersiveMapCameraState.make(center, 17, 0, Math.PI / 3); // pitch = 60 deg
    const presentation = PresentationStateResolver.resolve(cameraState, daySettings.data.presentation);
    const camera = new RenderCamera();
    camera.recalculateProjection(drawWidth / drawHeight);
    new RenderCameraPoseResolver().updateIfNeeded(camera, cameraState, presentation.presentationState.transition);
    const constants = new GeoScreenProjectionFrameConstants(
      drawWidth,
      drawHeight,
      { matrix: camera.cameraMatrix!.slice(), eye: camera.eye },
      presentation,
    );

    const pt0 = projectCoordinateToCssPixels({ lng, lat }, 0, constants, 1);
    const pt1 = projectCoordinateToCssPixels({ lng, lat }, 1, constants, 1);
    const pt1FromCoord = projectCoordinateToCssPixels({ lng, lat, altitudeMeters: 1 }, undefined, constants, 1);
    const ptMid = projectCoordinateToCssPixels({ lng, lat }, 0.975, constants, 1);

    expect(pt0).not.toBeNull();
    expect(pt1).not.toBeNull();
    expect(pt1FromCoord).not.toBeNull();
    expect(ptMid).not.toBeNull();
    // In top-left CSS pixel coordinates (+y down), 1m up projects vertically above feet (smaller y).
    expect(pt1!.y).toBeLessThan(pt0!.y);
    expect(ptMid!.y).toBeLessThan(pt0!.y);
    expect(ptMid!.y).toBeGreaterThan(pt1!.y);
    expect(Math.abs(pt1!.x - pt0!.x)).toBeLessThan(0.01);
    expect(pt1FromCoord!.x).toBeCloseTo(pt1!.x, 6);
    expect(pt1FromCoord!.y).toBeCloseTo(pt1!.y, 6);

    // Active ground relief lifts both feet (altitude 0) and altitude 1 above datum cleanly.
    const worldUnitsPerMetre = presentation.flatRenderState.renderMapSize / (ImmersiveMapProjection.earthCircumferenceMeters * Math.cos((lat * Math.PI) / 180));
    const relief = {
      isActive: true,
      datumMetres: 100,
      strength: 1,
      worldUnitsPerMetre,
      cameraTerrainZoom: 12,
      terrainZoom: () => 12,
      elevation: () => 105, // +5m above datum
    };
    const reliefPt0 = projectCoordinateToCssPixels({ lng, lat }, 0, constants, 1, relief, 17);
    const reliefPt1 = projectCoordinateToCssPixels({ lng, lat }, 1, constants, 1, relief, 17);
    const flatPt5 = projectCoordinateToCssPixels({ lng, lat }, 5, constants, 1);
    expect(reliefPt0).not.toBeNull();
    expect(reliefPt1).not.toBeNull();
    expect(reliefPt0!.y).toBeCloseTo(flatPt5!.y, 3);
    expect(reliefPt1!.y).toBeLessThan(reliefPt0!.y);
  });
});
