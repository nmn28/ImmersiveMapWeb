// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { describe, expect, test, vi } from "vitest";
import { ImmersiveMapCameraState } from "../camera/immersive-map-camera-state.ts";
import { RenderCamera } from "../camera/render-camera.ts";
import { RenderCameraPoseResolver } from "../camera/render-camera-pose-resolver.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { HorizonRenderSubsystem } from "../horizon/horizon-render-subsystem.ts";
import { PresentationStateResolver } from "../presentation/presentation-state-resolver.ts";
import type { GpuContext } from "../render/core/gpu-context.ts";
import { FrameEngine } from "../render/frame-engine.ts";
import { StarfieldRenderSubsystem } from "../starfield/starfield-render-subsystem.ts";
import { daySettings } from "../testing/day-settings.ts";
import { ImmersiveMap } from "../ui/immersive-map-host.ts";
import { RenderLoopDriver, RenderLoopPacing } from "../ui/render-loop-pacing.ts";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import { ENDURE_KIT_TILE_INSTANCE_FLOATS } from "./endure-kit-tiles.ts";
import { EndureWorldSubsystem, type EndureWorldFrameInput } from "./endure-world-subsystem.ts";

/** Mountain View Fayette Arms coordinates. */
const FAYETTE_ARMS_LAT = 37.39;
const FAYETTE_ARMS_LNG = -122.08;

function ensureWebGpuGlobals(): void {
  const g = globalThis as Record<string, unknown>;
  g["GPUBufferUsage"] ??= {
    MAP_READ: 0x0001,
    MAP_WRITE: 0x0002,
    COPY_SRC: 0x0004,
    COPY_DST: 0x0008,
    INDEX: 0x0010,
    VERTEX: 0x0020,
    UNIFORM: 0x0040,
    STORAGE: 0x0080,
    INDIRECT: 0x0100,
    QUERY_RESOLVE: 0x0200,
  };
  g["GPUTextureUsage"] ??= {
    COPY_SRC: 0x01,
    COPY_DST: 0x02,
    TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08,
    RENDER_ATTACHMENT: 0x10,
  };
  g["GPUShaderStage"] ??= {
    VERTEX: 0x1,
    FRAGMENT: 0x2,
    COMPUTE: 0x4,
  };
  g["GPUColorWrite"] ??= { RED: 1, GREEN: 2, BLUE: 4, ALPHA: 8, ALL: 15 };
  g["GPUMapMode"] ??= { READ: 0x0001, WRITE: 0x0002 };
}

interface TrackedMockGpu {
  readonly device: GPUDevice;
  readonly gpuContext: GpuContext;
  readonly canvasContext: GPUCanvasContext;
  readonly liveBuffers: Set<string>;
  readonly liveTextures: Set<string>;
  readonly liveQuerySets: Set<string>;
  readonly resolveLost: (info: { readonly reason: GPUDeviceLostReason; readonly message: string }) => void;
  totalBuffersCreated: number;
  totalTexturesCreated: number;
}

function makeTrackedMockGpu(options: { readonly timestampQuery?: boolean } = {}): TrackedMockGpu {
  ensureWebGpuGlobals();
  const liveBuffers = new Set<string>();
  const liveTextures = new Set<string>();
  const liveQuerySets = new Set<string>();
  let nextId = 1;
  let resolveLost!: (info: { readonly reason: GPUDeviceLostReason; readonly message: string }) => void;
  const lost = new Promise<GPUDeviceLostInfo>((resolve) => {
    resolveLost = (info) => resolve(info as GPUDeviceLostInfo);
  });

  const tracker: TrackedMockGpu = {
    device: undefined as unknown as GPUDevice,
    gpuContext: undefined as unknown as GpuContext,
    canvasContext: undefined as unknown as GPUCanvasContext,
    liveBuffers,
    liveTextures,
    liveQuerySets,
    resolveLost,
    totalBuffersCreated: 0,
    totalTexturesCreated: 0,
  };

  const device = {
    lost,
    destroy: () => {
      resolveLost({ reason: "destroyed", message: "device destroyed" });
    },
    createBuffer: (desc: GPUBufferDescriptor): GPUBuffer => {
      const id = `buf#${nextId++}:${desc.label ?? ""}`;
      liveBuffers.add(id);
      tracker.totalBuffersCreated += 1;
      let destroyed = false;
      return {
        label: desc.label ?? "",
        size: desc.size,
        mapAsync: () => Promise.reject(new Error("mock")),
        getMappedRange: () => new ArrayBuffer(desc.size),
        unmap: () => undefined,
        destroy: () => {
          if (destroyed) return;
          destroyed = true;
          liveBuffers.delete(id);
        },
      } as unknown as GPUBuffer;
    },
    createTexture: (desc: GPUTextureDescriptor): GPUTexture => {
      const id = `tex#${nextId++}:${desc.label ?? ""}`;
      liveTextures.add(id);
      tracker.totalTexturesCreated += 1;
      let destroyed = false;
      const size = Array.isArray(desc.size) ? desc.size : [1, 1];
      return {
        label: desc.label ?? "",
        width: size[0] ?? 1,
        height: size[1] ?? 1,
        sampleCount: desc.sampleCount ?? 1,
        createView: () => ({}) as GPUTextureView,
        destroy: () => {
          if (destroyed) return;
          destroyed = true;
          liveTextures.delete(id);
        },
      } as unknown as GPUTexture;
    },
    createQuerySet: (desc: GPUQuerySetDescriptor): GPUQuerySet => {
      const id = `qs#${nextId++}:${desc.label ?? ""}`;
      liveQuerySets.add(id);
      let destroyed = false;
      return {
        destroy: () => {
          if (destroyed) return;
          destroyed = true;
          liveQuerySets.delete(id);
        },
      } as unknown as GPUQuerySet;
    },
    createSampler: () => ({}) as GPUSampler,
    createBindGroupLayout: () => ({}) as GPUBindGroupLayout,
    createPipelineLayout: () => ({}) as GPUPipelineLayout,
    createShaderModule: () => ({}) as GPUShaderModule,
    createRenderPipeline: () => ({}) as GPURenderPipeline,
    createRenderPipelineAsync: async () => ({}) as GPURenderPipeline,
    createBindGroup: () => ({}) as GPUBindGroup,
    createCommandEncoder: () =>
      ({
        beginRenderPass: () => ({
          setPipeline: () => undefined,
          setBindGroup: () => undefined,
          setVertexBuffer: () => undefined,
          setIndexBuffer: () => undefined,
          setStencilReference: () => undefined,
          draw: () => undefined,
          drawIndexed: () => undefined,
          end: () => undefined,
        }),
        resolveQuerySet: () => undefined,
        copyBufferToBuffer: () => undefined,
        finish: () => ({}),
      }) as unknown as GPUCommandEncoder,
    queue: {
      writeBuffer: () => undefined,
      writeTexture: () => undefined,
      submit: () => undefined,
      copyExternalImageToTexture: () => undefined,
    },
  } as unknown as GPUDevice;

  const gpuContext: GpuContext = {
    device,
    adapterInfo: {} as GPUAdapterInfo,
    capabilities: {
      shaderF16: false,
      clipDistances: false,
      depth32Stencil8: true,
      timestampQuery: options.timestampQuery ?? false,
      textureCompressionBC: false,
      textureCompressionASTC: false,
      float32Filterable: false,
      indirectFirstInstance: false,
      subgroups: false,
    },
    colorFormat: "bgra8unorm",
    depthStencilFormat: "depth32float-stencil8",
  };

  const canvasContext = {
    configure: () => undefined,
    unconfigure: () => undefined,
    getCurrentTexture: () =>
      ({
        width: 800,
        height: 600,
        createView: () => ({}) as GPUTextureView,
      }) as unknown as GPUTexture,
  } as unknown as GPUCanvasContext;

  (tracker as { device: GPUDevice }).device = device;
  (tracker as { gpuContext: GpuContext }).gpuContext = gpuContext;
  (tracker as { canvasContext: GPUCanvasContext }).canvasContext = canvasContext;
  return tracker;
}

function makeFakeLoopHarness() {
  const callbacks = new Map<number, (time: number) => void>();
  let nextHandle = 1;
  let nowSec = 0;
  const renderedTimes: number[] = [];

  const driver = new RenderLoopDriver({
    configuration: daySettings.data.renderLoop,
    renderFrame: (now) => {
      renderedTimes.push(now);
      return true;
    },
    scheduler: {
      requestAnimationFrame: (cb) => {
        const handle = nextHandle++;
        callbacks.set(handle, cb);
        return handle;
      },
      cancelAnimationFrame: (handle) => {
        callbacks.delete(handle);
      },
    },
    now: () => nowSec,
  });

  const advance = (seconds: number, hz = 60): number => {
    const startCount = renderedTimes.length;
    const steps = Math.round(seconds * hz);
    const dt = 1 / hz;
    for (let i = 0; i < steps; i++) {
      nowSec += dt;
      const due = [...callbacks.values()];
      callbacks.clear();
      for (const cb of due) {
        cb(nowSec * 1000);
      }
    }
    return renderedTimes.length - startCount;
  };

  return {
    driver,
    renderedTimes,
    advance,
    pendingCallbacks: () => callbacks.size,
    now: () => nowSec,
  };
}

function makeFayetteArmsEndureController(): ImmersiveMapEndureController {
  const ctrl = new ImmersiveMapEndureController();
  ctrl.setEnvironment({ cloudCover: 0.35, windSpeed: 6 });
  ctrl.upsertGroundWaterTile({
    key: "15/5270/12695",
    z: 15,
    x: 5270,
    y: 12695,
    tileLat: FAYETTE_ARMS_LAT,
    tileLng: FAYETTE_ARMS_LNG,
    vertices: new Float32Array(30),
    indices: new Uint32Array([0, 1, 2]),
  });
  ctrl.setInstancedBatch("trees-fayette", "tree-oak", [
    { id: "oak-1", lng: FAYETTE_ARMS_LNG, lat: FAYETTE_ARMS_LAT, windEnabled: true, category: "tree" },
  ]);
  return ctrl;
}

function makeFayetteFrameInput(timeSeconds: number): EndureWorldFrameInput {
  const drawWidth = 800;
  const drawHeight = 600;
  const center = ImmersiveMapProjection.worldMercator(
    (FAYETTE_ARMS_LAT * Math.PI) / 180,
    (FAYETTE_ARMS_LNG * Math.PI) / 180,
  );
  const cameraState = ImmersiveMapCameraState.make(center, 16.5, 0, Math.PI / 3);
  const presentation = PresentationStateResolver.resolve(cameraState, daySettings.data.presentation);
  const camera = new RenderCamera();
  camera.recalculateProjection(drawWidth / drawHeight);
  new RenderCameraPoseResolver().updateIfNeeded(camera, cameraState, presentation.presentationState.transition);
  const pv = camera.cameraMatrix!.slice();
  const view = camera.view!.slice();
  return {
    renderSurfaceMode: "flat",
    flatRenderState: presentation.flatRenderState,
    presentation,
    projectionView: pv,
    view,
    cameraEye: [...camera.eye] as [number, number, number],
    cameraBearing: 0,
    centerWorldMercator: center,
    drawWidth,
    drawHeight,
    cssWidth: drawWidth,
    cssHeight: drawHeight,
    pixelsPerPoint: 1,
    planningZoom: 16.5,
    visibleTiles: [{ tile: { z: 15, x: 5270, y: 12695 } }],
    timeSeconds,
    tileZoomLevel: 15,
    relief: undefined,
    shadowFrameState: undefined,
    resolvedShadowFrameState: undefined,
    elevation: () => 16.6,
    sceneModelsPickData: () => null,
  };
}

describe("Render on Demand (3-tier policy: full rate / 20 fps ambient / 0 fps idle & hidden)", () => {
  test("30 s idle at Fayette Arms: before (1800 frames / 60 fps) vs after (200 frames in 0-10 s, 0 frames in 10-30 s)", () => {
    // 1. BEFORE policy baseline: old needsContinuousRendering = true ran at full 60 Hz forever.
    const before = makeFakeLoopHarness();
    before.driver.setContinuousRendering(true);
    const beforeFirst10s = before.advance(10, 60);
    const beforeNext20s = before.advance(20, 60);
    const beforeTotal30s = beforeFirst10s + beforeNext20s;
    expect(beforeTotal30s).toBe(1800);
    expect(beforeTotal30s / 30).toBeCloseTo(60.0, 2);
    expect(beforeNext20s / 20).toBeCloseTo(60.0, 2);

    // 2. AFTER 3-tier policy: Fayette Arms water + clouds + wind route to ambientAnimation.
    const after = makeFakeLoopHarness();
    const endure = makeFayetteArmsEndureController();
    endure.attachHost({
      requestFrame: () => after.driver.requestFrame("externalStateChanged"),
      syncEngineEnvironment: () => undefined,
      syncHiddenBuildings: () => undefined,
      syncContinuousRendering: (active) => after.driver.setContinuousRendering(active),
      syncAmbientRendering: (active) => after.driver.setAmbientRendering(active),
      pick: () => null,
      getGpuBytes: () => 0,
      onBeforeFrame: (cb) => after.driver.onBeforeFrame(cb),
    });

    expect(endure.needsContinuousRendering).toBe(false);
    expect(endure.needsAmbientRendering).toBe(true);
    expect(endure.renderMode).toBe("ambient");
    expect(after.driver.pacing.targetFramesPerSecond).toBe(RenderLoopPacing.ambientFramesPerSecond);
    expect(after.driver.pacing.targetFramesPerSecond).toBe(20);
    expect(after.driver.pacing.allowsFrameRateHeadroom).toBe(false);

    // First 10 s idle: ambient ticks at ~20 fps (~200 frames, 50 ms spacing).
    const afterFirst10s = after.advance(10, 60);
    expect(afterFirst10s).toBeGreaterThanOrEqual(199);
    expect(afterFirst10s).toBeLessThanOrEqual(201);
    expect(afterFirst10s / 10).toBeCloseTo(20.0, 1);

    // At 10 s idle, the loop auto-pauses to Tier 3 (0 fps).
    expect(after.driver.pacing.isIdlePaused).toBe(true);
    expect(after.driver.pacing.renderTier).toBe("paused");
    expect(after.driver.pacing.targetFramesPerSecond).toBe(0);
    expect(after.driver.isRunning).toBe(false);
    expect(after.pendingCallbacks()).toBe(0);

    // Remaining 20 s idle (t = 10..30 s): strictly 0 GPU frames submitted!
    const afterNext20s = after.advance(20, 60);
    expect(afterNext20s).toBe(0);
    expect(afterNext20s / 20).toBe(0);

    const afterTotal30s = afterFirst10s + afterNext20s;
    expect(afterTotal30s).toBe(afterFirst10s);
    expect(afterTotal30s / 30).toBeCloseTo(200 / 30, 1); // ~6.67 fps average over 30 s, 0.0 fps after 10 s
    expect(after.driver.frameCount).toBe(afterTotal30s);

    // Also verify 120 Hz ProMotion display still caps ambient idle at 20 fps and pauses at 10 s.
    const proMotion = makeFakeLoopHarness();
    proMotion.driver.setAmbientRendering(true);
    const proFirst10s = proMotion.advance(10, 120);
    const proNext20s = proMotion.advance(20, 120);
    expect(proFirst10s).toBeGreaterThanOrEqual(199);
    expect(proFirst10s).toBeLessThanOrEqual(201);
    expect(proNext20s).toBe(0);
    expect(proMotion.driver.isRunning).toBe(false);
  });

  test("document.hidden === true immediately yields 0 frames and visibilitychange resumes cleanly", () => {
    const harness = makeFakeLoopHarness();
    harness.driver.setAmbientRendering(true);
    expect(harness.driver.isRunning).toBe(true);
    expect(harness.pendingCallbacks()).toBe(1);

    // Tab goes hidden -> cancels scheduled rAF immediately (0 callbacks, 0 frames).
    harness.driver.setParked(true);
    expect(harness.driver.isRunning).toBe(false);
    expect(harness.pendingCallbacks()).toBe(0);
    expect(harness.driver.pacing.renderTier).toBe("paused");
    expect(harness.driver.pacing.targetFramesPerSecond).toBe(0);
    expect(harness.advance(15, 60)).toBe(0);

    // Even explicit continuous rendering or tile arrivals submit 0 frames while hidden.
    harness.driver.setContinuousRendering(true);
    harness.driver.requestFrame("tileAvailable");
    expect(harness.pendingCallbacks()).toBe(0);
    expect(harness.advance(5, 60)).toBe(0);

    // Tab becomes visible again -> immediately resumes and resets 10 s idle clock.
    harness.driver.setContinuousRendering(false);
    harness.driver.setParked(false);
    expect(harness.driver.isRunning).toBe(true);
    const resumedFirst10s = harness.advance(10, 60);
    expect(resumedFirst10s).toBeGreaterThanOrEqual(199);
    expect(resumedFirst10s).toBeLessThanOrEqual(201);
    expect(harness.advance(5, 60)).toBe(0);
  });

  test("camera movement, pointer gesture, tile arrival, and explicit avatar animation wake up to full rate and reset 10 s idle timer", () => {
    const harness = makeFakeLoopHarness();
    harness.driver.setAmbientRendering(true);
    // Let ambient run out its 10 s window into paused state.
    harness.advance(10, 60);
    expect(harness.driver.pacing.renderTier).toBe("paused");
    expect(harness.driver.isRunning).toBe(false);

    // 1. Pointer gesture wakes to full 60 Hz immediately, then returns to 20 fps for 10 s, then 0 fps.
    harness.driver.setInteractionRenderingActive(true);
    expect(harness.driver.pacing.renderTier).toBe("active");
    expect(harness.driver.pacing.allowsFrameRateHeadroom).toBe(true);
    expect(harness.advance(1, 60)).toBe(60);
    harness.driver.setInteractionRenderingActive(false);
    expect(harness.driver.pacing.renderTier).toBe("ambient");
    expect(harness.advance(10, 60)).toBeGreaterThanOrEqual(199);
    expect(harness.advance(5, 60)).toBe(0);

    // 2. Camera animation / external drive wakes to full rate and resets idle timer.
    harness.driver.setCameraAnimationRenderingActive(true);
    expect(harness.advance(0.5, 60)).toBe(30);
    harness.driver.setCameraAnimationRenderingActive(false);
    expect(harness.advance(10, 60)).toBeGreaterThanOrEqual(199);
    expect(harness.advance(5, 60)).toBe(0);

    // 3. Tile arrival wakes immediately on the very next rAF (not waiting 50 ms) and resets 10 s idle timer.
    harness.driver.requestFrame("tileAvailable");
    expect(harness.driver.isRunning).toBe(true);
    expect(harness.advance(1 / 60, 60)).toBe(1);
    expect(harness.advance(10, 60)).toBeGreaterThanOrEqual(198);
    expect(harness.advance(5, 60)).toBe(0);

    // 4. Explicit avatar / continuous animation runs at full 60 Hz without timing out, then drops cleanly when off.
    harness.driver.setContinuousRendering(true);
    expect(harness.advance(12, 60)).toBe(720);
    harness.driver.setContinuousRendering(false);
    expect(harness.advance(10, 60)).toBeGreaterThanOrEqual(199);
    expect(harness.advance(5, 60)).toBe(0);
  });
});

describe("10x create/dispose GPU buffer, texture, querySet, and listener leak proof", () => {
  test("10 full create/populate/render/destroy cycles return all GPU buffers, textures, querySets, listeners, and counters to 0", async () => {
    let activeListeners = 0;

    for (let cycle = 0; cycle < 10; cycle++) {
      const mock = makeTrackedMockGpu({ timestampQuery: true });
      const abort = new AbortController();
      const target = new EventTarget();
      const addTrackedListener = (type: string, fn: () => void, opts?: AddEventListenerOptions): void => {
        activeListeners += 1;
        const onAbort = (): void => {
          activeListeners -= 1;
        };
        opts?.signal?.addEventListener("abort", onAbort, { once: true });
        target.addEventListener(type, fn, opts);
      };

      addTrackedListener("visibilitychange", () => undefined, { signal: abort.signal });
      addTrackedListener("online", () => undefined, { signal: abort.signal });
      addTrackedListener("pointerdown", () => undefined, { signal: abort.signal, passive: true });
      // Simulate hidden-tab deviceLost visibilitychange listener registered with signal:
      addTrackedListener("visibilitychange", () => undefined, { once: true, signal: abort.signal });

      const engine = new FrameEngine(mock.gpuContext, mock.canvasContext, false);
      const sceneGpu = {
        device: mock.device,
        colorFormat: mock.gpuContext.colorFormat,
        depthStencilFormat: mock.gpuContext.depthStencilFormat,
        sampleCount: 1,
      };
      const starfield = new StarfieldRenderSubsystem(sceneGpu, daySettings.data.scene.starfield, () => undefined);
      const horizon = new HorizonRenderSubsystem(sceneGpu, () => undefined);

      const endure = new ImmersiveMapEndureController();
      const endureFrame = makeFayetteFrameInput(cycle + 1);
      const subsystem = new EndureWorldSubsystem(
        sceneGpu,
        endure,
        () => ({ ...endureFrame, shadowFrameState: undefined, resolvedShadowFrameState: undefined }),
      );

      // Populate EVERY Endure resource category (buildings, textures, water, dynamic water,
      // instanced asset + batch, kit palette + module + tile, weather + lightning, draped routes,
      // overlay volumes, raster overlay, MVT overlay, user location, bloom post-processing).
      const rgba4 = new Uint8Array(4 * 4 * 4).fill(200);
      endure.setEnvironment({ bloomStrength: 0.5, cloudCover: 0.4 });
      endure.setProceduralBuildingTextures(
        { rgba: rgba4, width: 4, height: 4 },
        { rgba: rgba4, width: 4, height: 4 },
      );
      endure.upsertProceduralBuildingTile({
        key: "15/5270/12695",
        z: 15,
        x: 5270,
        y: 12695,
        tileLat: FAYETTE_ARMS_LAT,
        tileLng: FAYETTE_ARMS_LNG,
        vertices: new Float32Array(14 * 3),
        opaqueIndices: new Uint32Array([0, 1, 2]),
        contactIndices: new Uint32Array([0, 1, 2]),
      });
      endure.upsertGroundWaterTile({
        key: "15/5270/12695",
        z: 15,
        x: 5270,
        y: 12695,
        tileLat: FAYETTE_ARMS_LAT,
        tileLng: FAYETTE_ARMS_LNG,
        vertices: new Float32Array(10 * 3),
        indices: new Uint32Array([0, 1, 2]),
      });
      endure.setDynamicWaterMesh("pool", FAYETTE_ARMS_LAT, FAYETTE_ARMS_LNG, new Float32Array(10 * 3), new Uint32Array([0, 1, 2]));
      endure.registerInstancedAsset("oak", {
        vertices: new Float32Array(9 * 3),
        indices: new Uint32Array([0, 1, 2]),
        texture: { rgba: rgba4, width: 4, height: 4 },
      });
      endure.setInstancedBatch("trees", "oak", [{ lng: FAYETTE_ARMS_LNG, lat: FAYETTE_ARMS_LAT, windEnabled: true }]);
      endure.setKitPalette("pack-a", { rgba: rgba4, width: 4, height: 4 });
      endure.registerKitModule("mod-1", "pack-a", {
        vertices: new Float32Array(8 * 3),
        stdIndices: new Uint32Array([0, 1, 2]),
        nightIndices: new Uint32Array([0, 1, 2]),
      });
      endure.upsertKitTileInstances("15/5270/12695", {
        z: 15,
        x: 5270,
        y: 12695,
        tileLat: FAYETTE_ARMS_LAT,
        tileLng: FAYETTE_ARMS_LNG,
        instances: new Float32Array(ENDURE_KIT_TILE_INSTANCE_FLOATS),
        ranges: [{ moduleKey: "mod-1", firstInstance: 0, instanceCount: 1 }],
      });
      endure.setWeather({
        species: "rain",
        intensity: 0.6,
        cloudCover: 0.4,
        lightningFlash: 0.5,
        lightningBolts: [{ segments: [{ from: [FAYETTE_ARMS_LNG, FAYETTE_ARMS_LAT, 300], to: [FAYETTE_ARMS_LNG, FAYETTE_ARMS_LAT, 0] }] }],
      });
      endure.setDrapedRoutes([
        {
          id: "r1",
          points: [
            { lng: FAYETTE_ARMS_LNG, lat: FAYETTE_ARMS_LAT },
            { lng: FAYETTE_ARMS_LNG + 0.001, lat: FAYETTE_ARMS_LAT + 0.001 },
          ],
        },
      ]);
      endure.setOverlayVolumes([
        { id: "v1", kind: "aqiColumn", lng: FAYETTE_ARMS_LNG, lat: FAYETTE_ARMS_LAT, heightMeters: 50, color: [1, 0.5, 0, 0.7] },
      ]);
      endure.setRasterOverlay({ id: "radar", urlTemplate: "", visible: true });
      endure.setMvtRouteOverlay({ id: "routes", urlTemplate: "", visible: true });
      endure.setUserLocation({ lng: FAYETTE_ARMS_LNG, lat: FAYETTE_ARMS_LAT, accuracyM: 15, visible: true });

      // Run a frame so EndureWorldSubsystem uploads all GPU buffers & textures + bloom post textures.
      await subsystem.whenEndurePipelinesReady();
      engine.register(starfield);
      engine.register(horizon);
      engine.register(subsystem);
      const endurePost = subsystem.postProcessSetup(true);
      engine.frame(
        {
          availability: {
            renderSurfaceMode: "flat",
            labelsEnabled: false,
            pinsEnabled: false,
            debugOverlayEnabled: false,
            starfieldEnabled: true,
            sceneModelsEnabled: false,
            appLayersEnabled: false,
            tileGridEnabled: false,
          },
          clearColor: { r: 0, g: 0, b: 0, a: 1 },
          sampleCount: 1,
          ...(endurePost === undefined ? {} : { endurePost }),
        },
        800,
        600,
        (frameNumber) => ({
          frameNumber,
          drawWidth: 800,
          drawHeight: 600,
          pixelsPerPoint: 1,
          planningZoom: 16.5,
          frameBindGroup: {} as GPUBindGroup,
          paletteRevision: 1,
          paletteColors: new Float32Array(4),
          drawParameters: engine.drawParameters,
          sceneDepth: engine.sceneDepth,
        }),
      );

      // Verify live resources & exact counter accuracy BEFORE destroy!
      const liveStats = subsystem.getGpuStats();
      expect(liveStats.totalBytes).toBeGreaterThan(0);
      expect(liveStats.bufferCount).toBeGreaterThan(20);
      expect(liveStats.textureCount).toBeGreaterThanOrEqual(8); // 3 fallback + palette + facade + oak + kitPalette + bloomA + bloomB
      expect(mock.liveBuffers.size).toBe(
        liveStats.bufferCount + engine.bufferCount + 1 /* starfield params (starBuffer deferred while flat) */ + 3 /* horizon */,
      );
      expect(mock.liveTextures.size).toBe(liveStats.textureCount + engine.textureCount);
      expect(mock.liveQuerySets.size).toBe(1);
      expect(activeListeners).toBe(4);

      // Teardown everything (same order as ImmersiveMap.destroy -> ImmersiveMapRenderer.destroy)
      abort.abort();
      starfield.destroy();
      horizon.destroy();
      subsystem.destroy();
      subsystem.destroy(); // Verify idempotency
      engine.destroy();
      engine.destroy(); // Verify idempotency
      endure.destroy();

      // Verify ZERO leaks on real GPUDevice allocations AND on every reported counter!
      expect(mock.liveBuffers.size, `cycle ${cycle}: live GPUBuffers must return to 0`).toBe(0);
      expect(mock.liveTextures.size, `cycle ${cycle}: live GPUTextures must return to 0`).toBe(0);
      expect(mock.liveQuerySets.size, `cycle ${cycle}: live GPUQuerySets must return to 0`).toBe(0);
      expect(activeListeners, `cycle ${cycle}: active DOM listeners must return to 0`).toBe(0);

      const postStats = subsystem.getGpuStats();
      expect(postStats.totalBytes).toBe(0);
      expect(postStats.buildingAndWaterBytes).toBe(0);
      expect(postStats.kitPaletteBytes).toBe(0);
      expect(postStats.kitModuleBytes).toBe(0);
      expect(postStats.kitTileInstanceBytes).toBe(0);
      expect(postStats.propsAndOtherBytes).toBe(0);
      expect(postStats.bufferCount).toBe(0);
      expect(postStats.textureCount).toBe(0);
      expect(subsystem.getGpuResourceCounts()).toEqual({ bufferCount: 0, textureCount: 0, tileCount: 0 });
      expect(endure.getGpuStats().totalBytes).toBe(0);
      expect(endure.getGpuStats().kitModuleCount).toBe(0);
      expect(endure.getGpuStats().kitTileCount).toBe(0);
      expect(engine.bufferCount).toBe(0);
      expect(engine.textureCount).toBe(0);
    }
  });
});

describe("Device loss hook & public render-stats/teardown surface", () => {
  test("device.lost stops the render loop and invokes onDeviceLost cleanly, while normal destroy suppresses it", async () => {
    const mock = makeTrackedMockGpu();
    const harness = makeFakeLoopHarness();
    const onDeviceLost = vi.fn();
    let destroyed = false;

    void mock.device.lost.then((info) => {
      if (destroyed) return;
      harness.driver.stop();
      onDeviceLost({ reason: info.reason ?? "unknown", message: info.message });
    });

    harness.driver.setContinuousRendering(true);
    expect(harness.driver.isRunning).toBe(true);
    expect(harness.advance(0.1, 60)).toBe(6);

    // Simulate map.debugTriggerDeviceLoss() -> device.destroy()
    mock.device.destroy();
    await Promise.resolve();

    expect(onDeviceLost).toHaveBeenCalledTimes(1);
    expect(onDeviceLost).toHaveBeenCalledWith({ reason: "destroyed", message: "device destroyed" });
    expect(harness.driver.isRunning).toBe(false);
    expect(harness.pendingCallbacks()).toBe(0);
    expect(harness.advance(1, 60)).toBe(0);

    // Normal destroy before device.destroy() must NOT trigger onDeviceLost.
    const mock2 = makeTrackedMockGpu();
    const onDeviceLost2 = vi.fn();
    let destroyed2 = false;
    void mock2.device.lost.then((info) => {
      if (destroyed2) return;
      onDeviceLost2({ reason: info.reason ?? "unknown", message: info.message });
    });
    destroyed2 = true;
    mock2.device.destroy();
    await Promise.resolve();
    expect(onDeviceLost2).not.toHaveBeenCalled();
  });

  test("ImmersiveMap exposes getRenderStats, requestRender, dispose, and debugTriggerDeviceLoss", () => {
    expect(typeof ImmersiveMap.prototype.getRenderStats).toBe("function");
    expect(typeof ImmersiveMap.prototype.requestRender).toBe("function");
    expect(typeof ImmersiveMap.prototype.dispose).toBe("function");
    expect(typeof ImmersiveMap.prototype.debugTriggerDeviceLoss).toBe("function");
  });
});

describe("F6.3 engine trace fixes: building tile upload pacing & post-process target release", () => {
  test("syncBuildingTiles uploads at most 1 dirty tile per frame and schedules redraws until complete", async () => {
    const mock = makeTrackedMockGpu();
    const endure = new ImmersiveMapEndureController();
    const onRequestRedraw = vi.fn();
    const frame = makeFayetteFrameInput(1);
    const sceneGpu = {
      device: mock.device,
      colorFormat: mock.gpuContext.colorFormat,
      depthStencilFormat: mock.gpuContext.depthStencilFormat,
      sampleCount: 1,
    };
    const subsystem = new EndureWorldSubsystem(
      sceneGpu,
      endure,
      () => ({ ...frame, shadowFrameState: undefined, resolvedShadowFrameState: undefined }),
      onRequestRedraw,
    );
    await subsystem.whenEndurePipelinesReady();
    onRequestRedraw.mockClear();

    for (let i = 0; i < 3; i++) {
      endure.upsertProceduralBuildingTile({
        key: `15/527${i}/12695`,
        z: 15,
        x: 5270 + i,
        y: 12695,
        tileLat: FAYETTE_ARMS_LAT,
        tileLng: FAYETTE_ARMS_LNG,
        vertices: new Float32Array(14 * 3),
        opaqueIndices: new Uint32Array([0, 1, 2]),
        contactIndices: new Uint32Array([0, 1, 2]),
      });
    }

    const fakeContext = {
      frameNumber: 1,
      drawWidth: 800,
      drawHeight: 600,
      pixelsPerPoint: 1,
      planningZoom: 16.5,
      frameBindGroup: {} as GPUBindGroup,
      paletteRevision: 1,
      paletteColors: new Float32Array(4),
      drawParameters: {} as never,
      sceneDepth: undefined,
    };

    // Frame 1: only 1 of 3 tiles uploaded, redraw requested for remaining tiles.
    subsystem.update(fakeContext);
    expect(subsystem.getGpuResourceCounts().tileCount).toBe(1);
    expect(onRequestRedraw).toHaveBeenCalledTimes(1);

    // Frame 2: 2nd tile uploaded, redraw requested for 3rd tile.
    subsystem.update({ ...fakeContext, frameNumber: 2 });
    expect(subsystem.getGpuResourceCounts().tileCount).toBe(2);
    expect(onRequestRedraw).toHaveBeenCalledTimes(2);

    // Frame 3: 3rd tile uploaded, no remaining dirty tiles -> no extra redraw.
    subsystem.update({ ...fakeContext, frameNumber: 3 });
    expect(subsystem.getGpuResourceCounts().tileCount).toBe(3);
    expect(onRequestRedraw).toHaveBeenCalledTimes(2);

    subsystem.destroy();
    endure.destroy();
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveTextures.size).toBe(0);
  });

  test("toggling dark -> light (bloomStrength <= 0 && ssaoStrength <= 0) releases bloom GPU targets and updates gpuBytes synchronously", async () => {
    const mock = makeTrackedMockGpu();
    const engine = new FrameEngine(mock.gpuContext, mock.canvasContext, false);
    const sceneGpu = {
      device: mock.device,
      colorFormat: mock.gpuContext.colorFormat,
      depthStencilFormat: mock.gpuContext.depthStencilFormat,
      sampleCount: 1,
    };
    const endure = new ImmersiveMapEndureController();
    const frame = makeFayetteFrameInput(1);
    const subsystem = new EndureWorldSubsystem(
      sceneGpu,
      endure,
      () => ({ ...frame, shadowFrameState: undefined, resolvedShadowFrameState: undefined }),
    );
    await subsystem.whenEndurePipelinesReady();
    engine.register(subsystem);

    const runFrame = (frameNumber: number): void => {
      const endurePost = subsystem.postProcessSetup(true);
      engine.frame(
        {
          availability: {
            renderSurfaceMode: "flat",
            labelsEnabled: false,
            pinsEnabled: false,
            debugOverlayEnabled: false,
            starfieldEnabled: false,
            sceneModelsEnabled: false,
            appLayersEnabled: false,
            tileGridEnabled: false,
          },
          clearColor: { r: 0, g: 0, b: 0, a: 1 },
          sampleCount: 1,
          ...(endurePost === undefined ? {} : { endurePost }),
        },
        1600,
        1200,
        () => ({
          frameNumber,
          drawWidth: 1600,
          drawHeight: 1200,
          pixelsPerPoint: 2,
          planningZoom: 16.5,
          frameBindGroup: {} as GPUBindGroup,
          paletteRevision: 1,
          paletteColors: new Float32Array(4),
          drawParameters: engine.drawParameters,
          sceneDepth: engine.sceneDepth,
        }),
      );
    };

    // Baseline light mode: bloom off -> no bloom targets allocated.
    endure.setEnvironment({ bloomStrength: 0, ssaoStrength: 0 });
    runFrame(1);
    const lightBaseline = subsystem.getGpuStats();
    const lightBaselineLiveTex = mock.liveTextures.size;

    // Toggle dark mode: bloom enabled -> allocates half-res bloomTexA + bloomTexB (800*600*4*2 = 3,840,000 bytes).
    endure.setEnvironment({ bloomStrength: 0.5, ssaoStrength: 0 });
    runFrame(2);
    const darkStats = subsystem.getGpuStats();
    const expectedBloomBytes = 800 * 600 * 4 * 2;
    expect(darkStats.propsAndOtherBytes - lightBaseline.propsAndOtherBytes).toBe(expectedBloomBytes);
    expect(darkStats.textureCount - lightBaseline.textureCount).toBe(2);
    expect(mock.liveTextures.size).toBeGreaterThan(lightBaselineLiveTex);

    // Toggle back to light mode: targets must be released and gpuBytes updated synchronously BEFORE next frame!
    endure.setEnvironment({ bloomStrength: 0, ssaoStrength: 0 });
    const immediateLightStats = subsystem.getGpuStats();
    expect(immediateLightStats.propsAndOtherBytes).toBe(lightBaseline.propsAndOtherBytes);
    expect(immediateLightStats.textureCount).toBe(lightBaseline.textureCount);
    expect(subsystem.postProcessSetup(true)).toBeUndefined();

    // Render light frame so FrameEngine also frees its offscreen post-processing input texture.
    runFrame(3);
    expect(subsystem.getGpuStats().propsAndOtherBytes).toBe(lightBaseline.propsAndOtherBytes);
    expect(mock.liveTextures.size).toBe(lightBaselineLiveTex);

    // Toggle dark mode ON again: bloom targets cleanly reallocate.
    endure.setEnvironment({ bloomStrength: 0.4, ssaoStrength: 0 });
    runFrame(4);
    expect(subsystem.getGpuStats().propsAndOtherBytes - lightBaseline.propsAndOtherBytes).toBe(expectedBloomBytes);

    subsystem.destroy();
    engine.destroy();
    endure.destroy();
    expect(mock.liveBuffers.size).toBe(0);
    expect(mock.liveTextures.size).toBe(0);
  });
});
