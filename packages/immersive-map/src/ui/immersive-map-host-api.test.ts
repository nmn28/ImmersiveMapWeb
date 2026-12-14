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
import { makeFrameEvent } from "./immersive-map-view.ts";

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
      project: ({ lng, lat }) => ({ x: lng + 100, y: lat + 50 }),
      unproject: ({ x, y }) => ({ lng: x - 100, lat: y - 50 }),
    });
    expect(camera.project({ lng: -122, lat: 37 })).toEqual({ x: -22, y: 87 });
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
});
