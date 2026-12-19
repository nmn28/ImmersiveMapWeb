// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { describe, expect, test, vi } from "vitest";
import { computeFitBoundsCameraPosition } from "../camera/fit-bounds.ts";
import { FrameCameraStateResolver } from "../camera/frame-camera-state-resolver.ts";
import { ImmersiveMapCameraPosition } from "../camera/immersive-map-camera-position.ts";
import { GeoProjectionBasis } from "../geo/geo-projection-basis.ts";
import { GeoScreenPlaceMath } from "../geo/geo-screen-place-math.ts";
import { GeoScreenProjectionFrameConstants, GeoScreenProjectionMath, makeScreenPointOutput } from "../geo/geo-screen-projection-math.ts";
import { LayerPickMath } from "../layers/selection/layer-pick-math.ts";
import { MapPresentationStateController } from "../presentation/map-presentation-state-controller.ts";
import { readStyleFile } from "../style-file/index.ts";
import { endureStyleBytes, type EndureStylePreset } from "../style-file/presets/endure.ts";
import { daySettings } from "../testing/day-settings.ts";
import { ImmersiveMapCameraController } from "../ui/camera/immersive-map-camera-controller.ts";
import { createImmersiveMapCameraRuntimes } from "../ui/camera/immersive-map-camera-runtimes.ts";
import { MapGestureController, type GestureSurface, type GestureTimers } from "../ui/gestures/map-gesture-controller.ts";
import { computeRasterZoomOpacity, projectGeoToDevicePixels, tileUvToGeo } from "./endure-2d-projection.ts";
import { clusterPoints, clusterPointsFlat } from "./endure-cluster.ts";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import { decodeMvtRouteTileSync, pickMvtRoutesFromFeatures, routeActivityColor } from "./endure-mvt-routes.ts";

// Helper to build minimal valid MVT protobuf bytes for routes_mvt tests.
function pushVarint(v: number, out: number[]): void {
  let n = BigInt.asUintN(64, BigInt(v));
  while (n >= 0x80n) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
}

function pushFieldBytes(field: number, payload: number[], out: number[]): void {
  pushVarint((field << 3) | 2, out);
  pushVarint(payload.length, out);
  for (const b of payload) out.push(b);
}

function zigzag(v: number): number {
  return ((v << 1) ^ (v >> 31)) >>> 0;
}

function encodeStringValue(str: string): number[] {
  const bytes = [...new TextEncoder().encode(str)];
  const out: number[] = [];
  pushFieldBytes(1, bytes, out);
  return out;
}

function encodeDoubleValue(v: number): number[] {
  const out: number[] = [];
  pushVarint((3 << 3) | 1, out);
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, v, true);
  out.push(...new Uint8Array(buf));
  return out;
}

function buildTestRoutesMvtTile(
  routes: readonly {
    id: string;
    activityType: string;
    username: string;
    displayName: string;
    distanceM: number;
    createdAt: string;
    points: readonly (readonly [number, number])[];
  }[],
): Uint8Array {
  const keys = ["id", "activity_type", "username", "display_name", "distance_m", "created_at"];
  const values: number[][] = [];
  const features: number[][] = [];

  for (const r of routes) {
    const baseVal = values.length;
    values.push(
      encodeStringValue(r.id),
      encodeStringValue(r.activityType),
      encodeStringValue(r.username),
      encodeStringValue(r.displayName),
      encodeDoubleValue(r.distanceM),
      encodeStringValue(r.createdAt),
    );

    const tags: number[] = [];
    for (let k = 0; k < keys.length; k++) {
      pushVarint(k, tags);
      pushVarint(baseVal + k, tags);
    }

    const geom: number[] = [];
    let cx = 0;
    let cy = 0;
    const p0 = r.points[0]!;
    pushVarint((1 << 3) | 1, geom); // MoveTo(1)
    pushVarint(zigzag(p0[0] - cx), geom);
    pushVarint(zigzag(p0[1] - cy), geom);
    cx = p0[0];
    cy = p0[1];

    pushVarint(((r.points.length - 1) << 3) | 2, geom); // LineTo(n-1)
    for (let i = 1; i < r.points.length; i++) {
      const p = r.points[i]!;
      pushVarint(zigzag(p[0] - cx), geom);
      pushVarint(zigzag(p[1] - cy), geom);
      cx = p[0];
      cy = p[1];
    }

    const feat: number[] = [];
    pushFieldBytes(2, tags, feat);
    pushVarint(3 << 3, feat);
    pushVarint(2, feat); // LineString
    pushFieldBytes(4, geom, feat);
    features.push(feat);
  }

  const layer: number[] = [];
  pushFieldBytes(1, [...new TextEncoder().encode("routes_mvt")], layer);
  for (const feat of features) pushFieldBytes(2, feat, layer);
  for (const key of keys) pushFieldBytes(3, [...new TextEncoder().encode(key)], layer);
  for (const val of values) pushFieldBytes(4, val, layer);

  const tile: number[] = [];
  pushFieldBytes(3, layer, tile);
  return new Uint8Array(tile);
}

function makeFlatProjection(
  latDeg: number,
  lngDeg: number,
  zoom: number,
  width = 1000,
  height = 800,
  bearing = 0,
  pitch = 0,
): GeoScreenProjectionFrameConstants {
  const resolver = new FrameCameraStateResolver(daySettings);
  resolver.setCameraPosition(ImmersiveMapCameraPosition.make(latDeg, lngDeg, zoom, bearing, pitch));
  const presController = new MapPresentationStateController(daySettings);
  const pres = presController.resolve(resolver.currentCameraState());
  const frame = resolver.makeFrameState(width, height, pres.presentationState.transition)!;
  return new GeoScreenProjectionFrameConstants(
    width,
    height,
    { matrix: frame.cameraMatrices.projectionView, eye: frame.cameraEye },
    pres,
  );
}

describe("WASM Spatial Clustering (clusterPoints)", () => {
  test("clusters nearby SF points at z10 and keeps far Oakland point separate", () => {
    const points = [
      { id: 101, lng: -122.4194, lat: 37.7749 },
      { id: 102, lng: -122.416, lat: 37.776 },
      { id: 103, lng: -122.418, lat: 37.7735 },
      { id: 201, lng: -122.2711, lat: 37.8044 },
    ];
    const items = clusterPoints(points, 10, 50, 14);
    expect(items).toHaveLength(2);

    const cluster = items[0]!;
    expect(cluster.isCluster).toBe(true);
    expect(cluster.count).toBe(3);
    expect(cluster.expansionZoom).toBeGreaterThan(10);
    expect(cluster.firstMemberId).toBe(101);
    expect(cluster.lng).toBeGreaterThan(-122.4194);
    expect(cluster.lng).toBeLessThan(-122.416);

    const far = items[1]!;
    expect(far.isCluster).toBe(false);
    expect(far.count).toBe(1);
    expect(far.id).toBe(201);
    expect(far.firstMemberId).toBe(201);
  });

  test("returns all unclustered above maxZoom and supports string IDs via map.endure.clusterPoints", () => {
    const controller = new ImmersiveMapEndureController();
    const points = [
      { id: "poi-a", lng: -122.4194, lat: 37.7749 },
      { id: "poi-b", lng: -122.4193, lat: 37.77495 },
    ];
    const clustered = controller.clusterPoints(points, 10, 50, 14);
    expect(clustered).toHaveLength(1);
    expect(clustered[0]!.isCluster).toBe(true);
    expect(clustered[0]!.firstMemberId).toBe("poi-a");

    const unclustered = controller.clusterPoints(points, 15, 50, 14);
    expect(unclustered).toHaveLength(2);
    expect(unclustered[0]!.isCluster).toBe(false);
    expect(unclustered[0]!.id).toBe("poi-a");
    expect(unclustered[1]!.id).toBe("poi-b");

    const flat = clusterPointsFlat([-122.4194, 37.7749, 1, -122.4193, 37.77495, 2], 10, 50, 14);
    expect(flat.length).toBe(7);
    expect(flat[3]).toBe(2);
    expect(flat[4]).toBe(1);
  });
});

describe("Endure Style Presets (endureStyleBytes)", () => {
  test("all 4 presets decode cleanly via readStyleFile and carry verified palette colors", () => {
    const presets: EndureStylePreset[] = ["light", "dark", "ancient-light", "ancient-dark"];
    for (const preset of presets) {
      const bytes = endureStyleBytes(preset);
      expect(bytes.byteLength).toBeGreaterThan(100);
      const styleFile = readStyleFile(bytes);
      const theme = styleFile.settings.data.mapStyle.theme;

      if (preset === "light") {
        expect(theme.layers.land[0]).toBeCloseTo(0xe2 / 255, 4);
        expect(theme.layers.water[2]).toBeCloseTo(0xea / 255, 4);
      } else if (preset === "dark") {
        expect(theme.layers.land[0]).toBeCloseTo(0x1a / 255, 4);
        expect(theme.layers.water[2]).toBeCloseTo(0x47 / 255, 4);
      } else if (preset === "ancient-light") {
        expect(theme.layers.land[0]).toBeCloseTo(0xef / 255, 4);
        expect(theme.layers.roads.motorway[3]).toBe(0);
        expect(theme.features.buildingExtrusion).toBe(false);
      } else {
        expect(theme.layers.land[0]).toBeCloseTo(0x12 / 255, 4);
        expect(theme.layers.boundary[3]).toBe(0);
        expect(theme.labels.poi.opacity).toBe(0);
      }
    }
  });
});

describe("WASM MVT Route Decoding & Hit-Testing", () => {
  test("decodes routes_mvt protobuf in layer-wasm, filters activity_type, and deduplicates hits", () => {
    const z = 12;
    const x = 655;
    const y = 1583;
    const pbf = buildTestRoutesMvtTile([
      {
        id: "route-run-1",
        activityType: "run",
        username: "nick",
        displayName: "Nick N.",
        distanceM: 10250.5,
        createdAt: "2026-06-01T10:00:00Z",
        points: [
          [1024, 2048],
          [3072, 2048],
        ],
      },
      {
        id: "route-bike-2",
        activityType: "bike",
        username: "sam",
        displayName: "Sam B.",
        distanceM: 42000,
        createdAt: "2026-06-02T14:00:00Z",
        points: [
          [1024, 2100],
          [3072, 2100],
        ],
      },
    ]);

    const features = decodeMvtRouteTileSync(pbf, "routes_mvt", z, x, y);
    expect(features).toHaveLength(2);
    expect(features[0]!.hit).toEqual({
      id: "route-run-1",
      activityType: "run",
      username: "nick",
      displayName: "Nick N.",
      distanceM: 10250.5,
      createdAt: "2026-06-01T10:00:00Z",
    });
    expect(features[0]!.lines).toHaveLength(1);
    expect(features[0]!.lines[0]!.length).toBe(4);
    expect(routeActivityColor("run")[0]).toBeGreaterThan(0.9);
    expect(routeActivityColor("bike")[2]).toBeGreaterThan(0.9);

    // Project center of tile (u=0.5, v=0.5) and hit-test directly on route-run-1
    const [centerLng, centerLat] = tileUvToGeo(z, x, y, 0.5, 0.5);
    const proj = makeFlatProjection(centerLat, centerLng, 12, 800, 600);
    const [hitX, hitY] = projectGeoToDevicePixels(centerLng, centerLat, proj)!;

    const overlays = new Map([
      ["martin", { config: { visible: true, filterActivityTypes: [] as readonly string[] } }],
    ]);
    // Feed the same tile twice under two visible keys to prove deduplication by route ID
    const tiles = new Map([
      ["k1", { features }],
      ["k2", { features }],
    ]);
    const hits = pickMvtRoutesFromFeatures(
      [
        { overlayId: "martin", cacheKey: "k1" },
        { overlayId: "martin", cacheKey: "k2" },
      ],
      overlays,
      tiles,
      hitX,
      hitY,
      22,
      proj,
    );
    expect(hits.map((h) => h.id)).toEqual(["route-run-1", "route-bike-2"]);

    // Filter to bike only
    overlays.set("martin", { config: { visible: true, filterActivityTypes: ["bike"] } });
    const filtered = pickMvtRoutesFromFeatures([{ overlayId: "martin", cacheKey: "k1" }], overlays, tiles, hitX, hitY, 22, proj);
    expect(filtered.map((h) => h.id)).toEqual(["route-bike-2"]);
  });
});

describe("Raster Overlay Opacity & Endure Controller 2D State", () => {
  test("computes zoom-interpolated raster opacity and tracks continuous rendering for pulsing user location", async () => {
    expect(computeRasterZoomOpacity(0.8, 10, 0, 0)).toBeCloseTo(0.8, 6);
    expect(computeRasterZoomOpacity(0.8, 8, 8, 12)).toBeCloseTo(0.8, 6);
    expect(computeRasterZoomOpacity(0.8, 10, 8, 12)).toBeCloseTo(0.4, 6);
    expect(computeRasterZoomOpacity(0.8, 12, 8, 12)).toBeCloseTo(0.0, 6);

    const controller = new ImmersiveMapEndureController();
    const setPresetSpy = vi.fn(async () => undefined);
    const syncContSpy = vi.fn();
    controller.attachHost({
      requestFrame: () => undefined,
      syncEngineEnvironment: () => undefined,
      syncHiddenBuildings: () => undefined,
      syncContinuousRendering: syncContSpy,
      pick: () => null,
      pickMvtRoutes: () => [],
      setStylePreset: setPresetSpy,
      getGpuBytes: () => 0,
      onBeforeFrame: () => () => undefined,
    });

    controller.setRasterOverlay({ id: "radar", urlTemplate: "https://example.com/{z}/{x}/{y}.png", opacity: 0.7 });
    expect(controller.rasterOverlays.has("radar")).toBe(true);
    expect(controller.removeRasterOverlay("radar")).toBe(true);
    expect(controller.rasterOverlays.size).toBe(0);

    controller.setMvtRouteOverlay({ id: "routes", urlTemplate: "https://example.com/{z}/{x}/{y}.pbf" });
    expect(controller.mvtRouteOverlays.get("routes")?.refreshRevision).toBe(0);
    expect(controller.refreshMvtRouteOverlay("routes")).toBe(true);
    expect(controller.mvtRouteOverlays.get("routes")?.refreshRevision).toBe(1);
    expect(controller.removeMvtRouteOverlay("routes")).toBe(true);

    expect(controller.needsContinuousRendering).toBe(false);
    expect(controller.needsAmbientRendering).toBe(false);
    controller.setUserLocation({ lng: -122.42, lat: 37.77, accuracyM: 25, headingDeg: 90, visible: true });
    expect(controller.needsContinuousRendering).toBe(false);
    expect(controller.needsAmbientRendering).toBe(true);
    controller.setUserLocation({ lng: -122.42, lat: 37.77, accuracyM: 0, visible: true });
    expect(controller.needsAmbientRendering).toBe(false);

    await controller.setStylePreset("ancient-dark");
    expect(setPresetSpy).toHaveBeenCalledWith("ancient-dark");
  });
});

describe("Camera fitBounds, project & unproject", () => {
  test("fits bounds with drawer-aware asymmetric padding and respects maxZoom", () => {
    const bounds = { south: 37.74, west: -122.46, north: 37.8, east: -122.38 };
    const viewport: [number, number] = [1200, 800];
    const globeRadiusScale = daySettings.presentation.globeRadiusScale;

    // Asymmetric left drawer (360px) + 40px right padding -> visible box center is at x = 360 + 400 = 760
    const padding = { top: 40, left: 360, bottom: 40, right: 40 };
    const pos = computeFitBoundsCameraPosition(bounds, viewport, globeRadiusScale, { padding, maxZoom: 15 });
    expect(pos).not.toBeNull();
    expect(pos!.zoom).toBeLessThanOrEqual(15);

    // Verify bounds center projects directly to the center of the padded interior (x = 760, y = 400)!
    const proj = makeFlatProjection(pos!.latitudeDegrees, pos!.longitudeDegrees, pos!.zoom, 1200, 800);
    const boundsCenterLng = (bounds.west + bounds.east) * 0.5;
    const boundsCenterLat = (bounds.south + bounds.north) * 0.5;
    const projected = projectGeoToDevicePixels(boundsCenterLng, boundsCenterLat, proj)!;
    expect(projected[0]).toBeCloseTo(760, 0);
    expect(projected[1]).toBeCloseTo(400, 0);

    // Antimeridian bounds center on 180 / -180
    const anti = ImmersiveMapCameraPosition.fitting(
      { south: -10, west: 170, north: 10, east: -170 },
      viewport,
      globeRadiusScale,
    );
    expect(anti).not.toBeNull();
    expect(Math.abs(anti!.longitudeDegrees)).toBeCloseTo(180, 3);
  });

  test("camera.fitBounds drives cameraRuntime and project/unproject roundtrip cleanly", () => {
    const controller = new ImmersiveMapCameraController();
    const runtimes = createImmersiveMapCameraRuntimes({
      settings: daySettings,
      cameraController: controller,
      render: {
        requestFrame: () => undefined,
        noteExternalCameraDrive: () => undefined,
        setCameraAnimationRenderingActive: () => undefined,
        setInteractionRenderingActive: () => undefined,
      },
      viewportSize: () => [1000, 800],
    });

    const completed = vi.fn();
    controller.fitBounds({ south: 37.75, west: -122.45, north: 37.79, east: -122.4 }, { duration: 0, padding: 40 }, completed);
    expect(completed).toHaveBeenCalledWith(true);
    const pos = runtimes.cameraRuntime.currentCameraPosition()!;
    expect(pos.latitudeDegrees).toBeCloseTo(37.77, 1);
    expect(pos.longitudeDegrees).toBeCloseTo(-122.425, 1);

    // Verify GeoScreenProjectionMath + GeoScreenPlaceMath roundtrip (the exact bridge wired into map.camera.project/unproject)
    const proj = makeFlatProjection(pos.latitudeDegrees, pos.longitudeDegrees, pos.zoom, 1000, 800);
    controller.attachProjectionHost(runtimes.cameraRuntime, {
      project: (coord) => {
        const out = makeScreenPointOutput();
        GeoScreenProjectionMath.project(GeoProjectionBasis.fromCoordinate({ latitude: coord.lat, longitude: coord.lng }), proj, out);
        if (out.visible === 0) return null;
        return { x: out.positionX, y: 800 - out.positionY };
      },
      unproject: (pt) => {
        const placed = GeoScreenPlaceMath.place([pt.x, 800 - pt.y], proj);
        if (placed === undefined) return null;
        const c = LayerPickMath.coordinateOfWorld(placed.world);
        return { lng: c.longitude, lat: c.latitude };
      },
    });

    const screen = controller.project({ lng: -122.425, lat: 37.77 })!;
    expect(screen.x).toBeCloseTo(500, 0);
    expect(screen.y).toBeCloseTo(400, 0);
    const geo = controller.unproject(screen)!;
    expect(geo.lng).toBeCloseTo(-122.425, 4);
    expect(geo.lat).toBeCloseTo(37.77, 4);
  });
});

describe("MapGestureController Long Press (onLongPress)", () => {
  function makeMockSurface(): GestureSurface & { dispatch: (type: string, init: Record<string, unknown>) => void } {
    const listeners = new Map<string, Set<(e: Event) => void>>();
    return {
      style: { touchAction: "" },
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
      addEventListener(type, listener) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      dispatch(type, init) {
        const event = { preventDefault: () => undefined, ...init } as unknown as Event;
        for (const fn of listeners.get(type) ?? []) fn(event);
      },
    };
  }

  test("fires onLongPress after 500ms touch hold and suppresses tap on release", () => {
    const surface = makeMockSurface();
    const runtimes = createImmersiveMapCameraRuntimes({
      settings: daySettings,
      render: {
        requestFrame: () => undefined,
        noteExternalCameraDrive: () => undefined,
        setCameraAnimationRenderingActive: () => undefined,
        setInteractionRenderingActive: () => undefined,
      },
      viewportSize: () => [800, 600],
    });
    let currentTime = 10;
    const scheduled = new Map<number, { cb: () => void; ms: number }>();
    let nextTimerId = 1;
    const timers: GestureTimers = {
      setTimeout(cb, ms) {
        const id = nextTimerId++;
        scheduled.set(id, { cb, ms });
        return id;
      },
      clearTimeout(handle) {
        scheduled.delete(handle as number);
      },
    };

    const onTap = vi.fn();
    const onLongPress = vi.fn();
    const gestures = new MapGestureController({
      surface,
      host: runtimes,
      onTap,
      hasLongPressListeners: () => true,
      onLongPress,
      now: () => currentTime,
      timers,
    });

    // Touch down at (200, 150)
    surface.dispatch("pointerdown", { pointerId: 1, pointerType: "touch", button: 0, clientX: 200, clientY: 150, altKey: false });
    expect(scheduled.size).toBe(1);
    const [timerEntry] = [...scheduled.values()];
    expect(timerEntry!.ms).toBe(500);

    // 500ms elapses -> long press fires while finger still down
    currentTime += 0.5;
    timerEntry!.cb();
    expect(onLongPress).toHaveBeenCalledTimes(1);
    expect(onLongPress).toHaveBeenCalledWith([200, 150]);

    // Release should NOT fire onTap
    currentTime += 0.1;
    surface.dispatch("pointerup", { pointerId: 1, pointerType: "touch", button: 0, clientX: 200, clientY: 150, altKey: false });
    expect(onTap).not.toHaveBeenCalled();

    // Right-click secondary press also fires onLongPress when unclaimed
    surface.dispatch("pointerdown", { pointerId: 2, pointerType: "mouse", button: 2, clientX: 320, clientY: 240, altKey: false });
    currentTime += 0.05;
    surface.dispatch("pointerup", { pointerId: 2, pointerType: "mouse", button: 2, clientX: 320, clientY: 240, altKey: false });
    expect(onLongPress).toHaveBeenCalledTimes(2);
    expect(onLongPress).toHaveBeenLastCalledWith([320, 240]);

    gestures.detach();
  });
});
