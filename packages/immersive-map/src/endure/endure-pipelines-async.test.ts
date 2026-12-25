// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { describe, expect, test, vi } from "vitest";
import { ImmersiveMapCameraState } from "../camera/immersive-map-camera-state.ts";
import { RenderCamera } from "../camera/render-camera.ts";
import { RenderCameraPoseResolver } from "../camera/render-camera-pose-resolver.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { PresentationStateResolver } from "../presentation/presentation-state-resolver.ts";
import type { FrameContext } from "../render/frame-engine.ts";
import type { ShadowFrameState } from "../shadows/shadow-frame-state.ts";
import { daySettings } from "../testing/day-settings.ts";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import { ENDURE_KIT_TILE_INSTANCE_FLOATS } from "./endure-kit-tiles.ts";
import { EndureWorldSubsystem, type EndureWorldFrameInput } from "./endure-world-subsystem.ts";

const FAYETTE_LAT = 37.39;
const FAYETTE_LNG = -122.08;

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
}

interface DeferredPipeline {
  readonly label: string;
  readonly resolve: () => void;
  readonly reject: (err: Error) => void;
}

interface AsyncPipelineMockGpu {
  readonly device: GPUDevice;
  readonly syncCreateCalls: string[];
  readonly asyncCreateLabels: string[];
  readonly pending: DeferredPipeline[];
  readonly submittedMipEncoders: string[];
  resolveAllPending(): void;
  rejectAllPending(message: string): void;
}

function makeDeferredPipelineMockGpu(options: { readonly autoResolve?: boolean } = {}): AsyncPipelineMockGpu {
  ensureWebGpuGlobals();
  const syncCreateCalls: string[] = [];
  const asyncCreateLabels: string[] = [];
  const pending: DeferredPipeline[] = [];
  const submittedMipEncoders: string[] = [];

  const device = {
    createBuffer: (desc: GPUBufferDescriptor): GPUBuffer =>
      ({
        label: desc.label ?? "",
        size: desc.size,
        getMappedRange: () => new ArrayBuffer(Math.max(4, desc.size)),
        unmap: () => undefined,
        destroy: () => undefined,
      }) as unknown as GPUBuffer,
    createTexture: (desc: GPUTextureDescriptor): GPUTexture => {
      const size = Array.isArray(desc.size) ? desc.size : [1, 1];
      return {
        label: desc.label ?? "",
        width: size[0] ?? 1,
        height: size[1] ?? 1,
        createView: () => ({}) as GPUTextureView,
        destroy: () => undefined,
      } as unknown as GPUTexture;
    },
    createSampler: (desc?: GPUSamplerDescriptor) => ({ label: desc?.label ?? "" }) as unknown as GPUSampler,
    createBindGroupLayout: (desc: GPUBindGroupLayoutDescriptor) => ({ label: desc.label ?? "" }) as unknown as GPUBindGroupLayout,
    createPipelineLayout: (desc: GPUPipelineLayoutDescriptor) => ({ label: desc.label ?? "" }) as unknown as GPUPipelineLayout,
    createShaderModule: (desc: GPUShaderModuleDescriptor) => ({ label: desc.label ?? "" }) as unknown as GPUShaderModule,
    createBindGroup: (desc: GPUBindGroupDescriptor) => ({ label: desc.label ?? "" }) as unknown as GPUBindGroup,
    createRenderPipeline: (desc: GPURenderPipelineDescriptor): GPURenderPipeline => {
      syncCreateCalls.push(desc.label ?? "<unnamed>");
      return { label: desc.label ?? "" } as unknown as GPURenderPipeline;
    },
    createRenderPipelineAsync: (desc: GPURenderPipelineDescriptor): Promise<GPURenderPipeline> => {
      const label = desc.label ?? "<unnamed>";
      asyncCreateLabels.push(label);
      const pipeline = { label } as unknown as GPURenderPipeline;
      if (options.autoResolve) {
        return Promise.resolve(pipeline);
      }
      return new Promise<GPURenderPipeline>((resolve, reject) => {
        pending.push({
          label,
          resolve: () => resolve(pipeline),
          reject,
        });
      });
    },
    createCommandEncoder: (desc?: GPUObjectDescriptorBase) =>
      ({
        label: desc?.label ?? "",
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
        finish: () => ({ label: desc?.label ?? "" }) as unknown as GPUCommandBuffer,
      }) as unknown as GPUCommandEncoder,
    queue: {
      writeBuffer: () => undefined,
      writeTexture: () => undefined,
      copyExternalImageToTexture: () => undefined,
      submit: (buffers: readonly GPUCommandBuffer[]) => {
        for (const buf of buffers) {
          const label = (buf as unknown as { label?: string }).label ?? "";
          if (label.endsWith(" mips")) submittedMipEncoders.push(label);
        }
      },
    },
  } as unknown as GPUDevice;

  return {
    device,
    syncCreateCalls,
    asyncCreateLabels,
    pending,
    submittedMipEncoders,
    resolveAllPending() {
      const batch = pending.splice(0, pending.length);
      for (const item of batch) item.resolve();
    },
    rejectAllPending(message: string) {
      const batch = pending.splice(0, pending.length);
      for (const item of batch) item.reject(new Error(message));
    },
  };
}

function makeRecordingPass() {
  const pipelines: string[] = [];
  let drawCalls = 0;
  const pass = {
    setPipeline: (p: { label?: string }) => {
      pipelines.push(p?.label ?? "<unnamed>");
    },
    setBindGroup: () => undefined,
    setVertexBuffer: () => undefined,
    setIndexBuffer: () => undefined,
    setStencilReference: () => undefined,
    draw: () => {
      drawCalls += 1;
    },
    drawIndexed: () => {
      drawCalls += 1;
    },
  } as unknown as GPURenderPassEncoder;
  return {
    pass,
    get pipelines() {
      return pipelines;
    },
    get drawCalls() {
      return drawCalls;
    },
  };
}

function makeFrameInput(timeSeconds = 1): EndureWorldFrameInput {
  const drawWidth = 800;
  const drawHeight = 600;
  const center = ImmersiveMapProjection.worldMercator(
    (FAYETTE_LAT * Math.PI) / 180,
    (FAYETTE_LNG * Math.PI) / 180,
  );
  const cameraState = ImmersiveMapCameraState.make(center, 16.5, 0, Math.PI / 3);
  const presentation = PresentationStateResolver.resolve(cameraState, daySettings.data.presentation);
  const camera = new RenderCamera();
  camera.recalculateProjection(drawWidth / drawHeight);
  new RenderCameraPoseResolver().updateIfNeeded(camera, cameraState, presentation.presentationState.transition);
  const pv = camera.cameraMatrix!.slice();
  const view = camera.view!.slice();
  const identity = new Float64Array(16);
  identity[0] = identity[5] = identity[10] = identity[15] = 1;
  const shadowFrameState: ShadowFrameState = {
    lightProjectionView: identity,
    farLightProjectionView: identity,
    lightDirection: [0, 0, -1],
    shadowStrength: 0.5,
    farShadowFade: 0,
    casterPasses: [],
  } as unknown as ShadowFrameState;
  return {
    renderSurfaceMode: "flat",
    presentation,
    flatRenderState: presentation.flatRenderState,
    view,
    projectionView: pv,
    cameraEye: [...camera.eye] as [number, number, number],
    centerWorldMercator: center,
    planningZoom: 16.5,
    tileZoomLevel: 15,
    cameraBearing: 0,
    cssWidth: drawWidth,
    cssHeight: drawHeight,
    drawWidth,
    drawHeight,
    pixelsPerPoint: 1,
    timeSeconds,
    visibleTiles: [{ tile: { z: 15, x: 5270, y: 12695 }, worldWrap: 0 }],
    groundPlacements: [],
    relief: undefined,
    elevation: () => undefined,
    sceneModelsPickData: () => null,
    shadowFrameState,
    resolvedShadowFrameState: { lightProjectionView: identity, farLightProjectionView: identity } as EndureWorldFrameInput["resolvedShadowFrameState"],
  };
}

function makeFakeFrameContext(): FrameContext {
  return {
    frameNumber: 1,
    drawWidth: 800,
    drawHeight: 600,
    pixelsPerPoint: 1,
    planningZoom: 16.5,
    frameBindGroup: {} as GPUBindGroup,
    paletteRevision: 1,
    paletteColors: new Float32Array(4),
    drawParameters: {} as FrameContext["drawParameters"],
    sceneDepth: {} as GPUTextureView,
  };
}

function populateAllEndureFeatures(endure: ImmersiveMapEndureController): void {
  const rgba4 = new Uint8Array(4 * 4 * 4).fill(200);
  endure.setEnvironment({ bloomStrength: 0.5, ssaoStrength: 0.3, cloudCover: 0.4 });
  endure.setProceduralBuildingTextures(
    { rgba: rgba4, width: 4, height: 4 },
    { rgba: rgba4, width: 4, height: 4 },
  );
  endure.upsertProceduralBuildingTile({
    key: "15/5270/12695",
    z: 15,
    x: 5270,
    y: 12695,
    tileLat: FAYETTE_LAT,
    tileLng: FAYETTE_LNG,
    vertices: new Float32Array(14 * 3),
    opaqueIndices: new Uint32Array([0, 1, 2]),
    contactIndices: new Uint32Array([0, 1, 2]),
  });
  endure.upsertGroundWaterTile({
    key: "15/5270/12695",
    z: 15,
    x: 5270,
    y: 12695,
    tileLat: FAYETTE_LAT,
    tileLng: FAYETTE_LNG,
    vertices: new Float32Array(10 * 3),
    indices: new Uint32Array([0, 1, 2]),
  });
  endure.registerInstancedAsset("oak", {
    vertices: new Float32Array(9 * 3),
    indices: new Uint32Array([0, 1, 2]),
    texture: { rgba: rgba4, width: 4, height: 4 },
  });
  endure.setInstancedBatch("trees", "oak", [{ lng: FAYETTE_LNG, lat: FAYETTE_LAT, windEnabled: true }]);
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
    tileLat: FAYETTE_LAT,
    tileLng: FAYETTE_LNG,
    instances: new Float32Array(ENDURE_KIT_TILE_INSTANCE_FLOATS),
    ranges: [{ moduleKey: "mod-1", firstInstance: 0, instanceCount: 1 }],
  });
  endure.setWeather({
    species: "rain",
    intensity: 0.6,
    cloudCover: 0.4,
    lightningFlash: 0.5,
    lightningBolts: [{ segments: [{ from: [FAYETTE_LNG, FAYETTE_LAT, 300], to: [FAYETTE_LNG, FAYETTE_LAT, 0] }] }],
  });
  endure.setDrapedRoutes([
    {
      id: "r1",
      points: [
        { lng: FAYETTE_LNG, lat: FAYETTE_LAT },
        { lng: FAYETTE_LNG + 0.001, lat: FAYETTE_LAT + 0.001 },
      ],
    },
  ]);
  endure.setOverlayVolumes([
    { id: "v1", kind: "aqiColumn", lng: FAYETTE_LNG, lat: FAYETTE_LAT, heightMeters: 50, color: [1, 0.5, 0, 0.7] },
  ]);
  endure.setRasterOverlay({ id: "radar", urlTemplate: "", visible: true });
  endure.setMvtRouteOverlay({ id: "routes", urlTemplate: "", visible: true });
  endure.setUserLocation({ lng: FAYETTE_LNG, lat: FAYETTE_LAT, accuracyM: 15, visible: true });
}

const EXPECTED_ENDURE_PIPELINE_LABELS = [
  // 26 main Endure world pipelines
  "endure building opaque dusk",
  "endure building opaque day",
  "endure building opaque night",
  "endure building opaque refl dusk",
  "endure building opaque refl day",
  "endure building opaque refl night",
  "endure building contact AO",
  "endure building shadow",
  "endure kit opaque",
  "endure kit opaque refl",
  "endure kit shadow",
  "endure kit tile std",
  "endure kit tile night",
  "endure kit tile std refl",
  "endure kit tile night refl",
  "endure kit tile shadow",
  "endure water",
  "endure weather precip",
  "endure weather clouds",
  "endure weather lightning",
  "endure overlay route",
  "endure overlay volume",
  "endure post ssao",
  "endure post bloom blur",
  "endure post bloom composite",
  "endure night lamp lights",
  // + sRGB mip generator + raster overlay + MVT routes + user location
  "endure srgb mip",
  "endure raster overlay",
  "endure mvt routes",
  "endure user location pins 2d",
] as const;

describe("Endure async pipeline prewarming (F6 Step 2)", () => {
  test("prewarms all 21 Endure pipelines via createRenderPipelineAsync with 0 synchronous createRenderPipeline calls", async () => {
    const mock = makeDeferredPipelineMockGpu();
    const endure = new ImmersiveMapEndureController();
    const onReady = vi.fn();
    const frame = makeFrameInput();

    const subsystem = new EndureWorldSubsystem(
      { device: mock.device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 4 },
      endure,
      () => frame,
      onReady,
    );

    // Immediately after creation (before 3D is even populated), all 21 pipelines are prewarming asynchronously.
    expect(mock.syncCreateCalls).toHaveLength(0);
    expect(mock.asyncCreateLabels).toHaveLength(EXPECTED_ENDURE_PIPELINE_LABELS.length);
    for (const label of EXPECTED_ENDURE_PIPELINE_LABELS) {
      expect(mock.asyncCreateLabels).toContain(label);
    }
    expect(subsystem.isEndurePipelinesReady()).toBe(false);

    // Populate all Endure features + run a frame while prewarm is still in flight.
    populateAllEndureFeatures(endure);
    const frameCtx = makeFakeFrameContext();
    subsystem.update(frameCtx);

    // Post-processing must stay disabled while pipelines are compiling so FrameEngine renders cleanly.
    expect(subsystem.postProcessSetup(true)).toBeUndefined();
    expect(subsystem.staticShadowCasterSentinel).toBeNull();

    // Deferred sRGB mip uploads must NOT synchronously compile the mip pipeline.
    expect(mock.syncCreateCalls).toHaveLength(0);
    expect(mock.submittedMipEncoders).toHaveLength(0);

    // Calling encode() across every layer while prewarm is pending must be a safe non-blocking no-op.
    const pendingPass = makeRecordingPass();
    for (const layer of subsystem.layers) {
      subsystem.encode(layer, pendingPass.pass, frameCtx);
    }
    expect(pendingPass.drawCalls).toBe(0);
    expect(pendingPass.pipelines).toHaveLength(0);
    expect(mock.syncCreateCalls).toHaveLength(0);

    // Resolve all async pipeline compilations and await readiness promise.
    mock.resolveAllPending();
    await subsystem.whenEndurePipelinesReady();

    expect(subsystem.isEndurePipelinesReady()).toBe(true);
    expect(onReady).toHaveBeenCalled();
    expect(mock.syncCreateCalls).toHaveLength(0);

    // Pending sRGB mips for textures uploaded before mip pipeline finished must have flushed automatically.
    expect(mock.submittedMipEncoders.length).toBeGreaterThanOrEqual(4); // palette + facade + oak + kit palette

    // Subsequent frame draws normally across every Endure layer & post-processing with 0 sync compiles.
    subsystem.update(frameCtx);
    const post = subsystem.postProcessSetup(true);
    expect(post).toBeDefined();

    const readyPass = makeRecordingPass();
    for (const layer of subsystem.layers) {
      subsystem.encode(layer, readyPass.pass, frameCtx);
    }
    expect(readyPass.drawCalls).toBeGreaterThan(0);
    expect(readyPass.pipelines).toContain("endure building opaque day");
    expect(readyPass.pipelines).toContain("endure building contact AO");
    expect(readyPass.pipelines).toContain("endure building shadow");
    expect(readyPass.pipelines).toContain("endure kit opaque");
    expect(readyPass.pipelines).toContain("endure kit shadow");
    expect(readyPass.pipelines).toContain("endure kit tile std");
    expect(readyPass.pipelines).toContain("endure kit tile night");
    expect(readyPass.pipelines).toContain("endure kit tile shadow");
    expect(readyPass.pipelines).toContain("endure water");
    expect(readyPass.pipelines).toContain("endure weather clouds");
    expect(readyPass.pipelines).toContain("endure weather lightning");
    expect(readyPass.pipelines).toContain("endure weather precip");
    expect(readyPass.pipelines).toContain("endure overlay route");
    expect(readyPass.pipelines).toContain("endure overlay volume");
    expect(readyPass.pipelines).toContain("endure user location pins 2d");

    // Run post-processing pass too and verify still 0 sync pipeline creations.
    const encoder = mock.device.createCommandEncoder({ label: "post test" });
    const sceneTex = mock.device.createTexture({
      label: "scene",
      size: [800, 600],
      format: "bgra8unorm",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
    });
    post!.encode(encoder, sceneTex, {} as GPUTextureView, {} as GPUTextureView);
    expect(mock.syncCreateCalls).toHaveLength(0);

    subsystem.destroy();
    expect(subsystem.isEndurePipelinesReady()).toBe(false);
  });

  test("device-loss rebuild re-prewarms all Endure pipelines via createRenderPipelineAsync on new GPUDevice", async () => {
    const endure = new ImmersiveMapEndureController();
    populateAllEndureFeatures(endure);
    const frame = makeFrameInput();
    const frameCtx = makeFakeFrameContext();

    // 1. Initial GPUDevice
    const gpu1 = makeDeferredPipelineMockGpu();
    const sub1 = new EndureWorldSubsystem(
      { device: gpu1.device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 4 },
      endure,
      () => frame,
    );
    endure.attachHost({
      requestFrame: () => undefined,
      syncEngineEnvironment: () => undefined,
      syncHiddenBuildings: () => undefined,
      syncContinuousRendering: () => undefined,
      pick: () => null,
      getGpuBytes: () => sub1.getGpuBytes(),
      isPipelinesReady: () => sub1.isEndurePipelinesReady(),
      whenPipelinesReady: () => sub1.whenEndurePipelinesReady(),
      onBeforeFrame: () => () => undefined,
    });

    expect(endure.isPipelinesReady()).toBe(false);
    gpu1.resolveAllPending();
    await endure.whenPipelinesReady();
    expect(endure.isPipelinesReady()).toBe(true);
    expect(gpu1.syncCreateCalls).toHaveLength(0);
    expect(gpu1.asyncCreateLabels).toHaveLength(EXPECTED_ENDURE_PIPELINE_LABELS.length);

    // 2. Simulate GPU device loss -> destroy old subsystem & rebuild on fresh GPUDevice
    sub1.destroy();
    const gpu2 = makeDeferredPipelineMockGpu();
    const sub2 = new EndureWorldSubsystem(
      { device: gpu2.device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 4 },
      endure,
      () => frame,
    );
    endure.attachHost({
      requestFrame: () => undefined,
      syncEngineEnvironment: () => undefined,
      syncHiddenBuildings: () => undefined,
      syncContinuousRendering: () => undefined,
      pick: () => null,
      getGpuBytes: () => sub2.getGpuBytes(),
      isPipelinesReady: () => sub2.isEndurePipelinesReady(),
      whenPipelinesReady: () => sub2.whenEndurePipelinesReady(),
      onBeforeFrame: () => () => undefined,
    });

    // While new device is compiling, encode is a safe no-op and sync compile count stays 0.
    expect(endure.isPipelinesReady()).toBe(false);
    expect(gpu2.syncCreateCalls).toHaveLength(0);
    expect(gpu2.asyncCreateLabels).toHaveLength(EXPECTED_ENDURE_PIPELINE_LABELS.length);
    sub2.update(frameCtx);
    const pendingPass = makeRecordingPass();
    for (const layer of sub2.layers) sub2.encode(layer, pendingPass.pass, frameCtx);
    expect(pendingPass.drawCalls).toBe(0);

    // Once new device finishes async prewarming, controller readiness resolves and drawing resumes.
    gpu2.resolveAllPending();
    await endure.whenPipelinesReady();
    expect(endure.isPipelinesReady()).toBe(true);
    expect(gpu2.syncCreateCalls).toHaveLength(0);

    sub2.update(frameCtx);
    const readyPass = makeRecordingPass();
    for (const layer of sub2.layers) sub2.encode(layer, readyPass.pass, frameCtx);
    expect(readyPass.drawCalls).toBeGreaterThan(0);
    expect(gpu2.syncCreateCalls).toHaveLength(0);

    sub2.destroy();
  });

  test("destroying subsystem while createRenderPipelineAsync is in flight settles cleanly without callbacks or leaks", async () => {
    const mock = makeDeferredPipelineMockGpu();
    const endure = new ImmersiveMapEndureController();
    const onReady = vi.fn();
    const subsystem = new EndureWorldSubsystem(
      { device: mock.device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 1 },
      endure,
      () => undefined,
      onReady,
    );

    expect(subsystem.isEndurePipelinesReady()).toBe(false);
    subsystem.destroy();

    // Rejecting or resolving in-flight promises after destroy must not throw or call onReady.
    mock.rejectAllPending("device lost during teardown");
    await expect(subsystem.whenEndurePipelinesReady()).resolves.toBeUndefined();
    expect(subsystem.isEndurePipelinesReady()).toBe(false);
    expect(onReady).not.toHaveBeenCalled();
    expect(mock.syncCreateCalls).toHaveLength(0);
  });
});
