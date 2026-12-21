// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import type { GeoScreenProjectionFrameConstants } from "../geo/geo-screen-projection-math.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import { eastDeltaLngForMeters, projectGeoToDevicePixels } from "./endure-2d-projection.ts";
import pins2dSource from "./endure-pins-2d.wgsl?raw";
import type { EndureUserLocation } from "./endure-types.ts";

const PINS_2D_UNIFORM_BYTES = 32;
const PIN_2D_INSTANCE_FLOATS = 16;
const PIN_2D_INSTANCE_BYTES = PIN_2D_INSTANCE_FLOATS * 4;
const MAX_USER_LOCATION_INSTANCES = 4; // accuracy ring + heading cone + blue dot (+ headroom)
const DEG2RAD = Math.PI / 180;

const alphaBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

/**
 * GPU screen-space user location indicator (pulsing accuracy circle + optional
 * compass heading cone + crisp blue dot with white stroke) rendered in
 * `RenderLayer.pins` (overlay pass, single-sample, `depth32float`) using
 * synced `endure-pins-2d.wgsl`.
 */
export class EndureUserLocationRenderer {
  private readonly device: GPUDevice;
  private readonly colorFormat: GPUTextureFormat;
  private readonly bindGroupLayout: GPUBindGroupLayout;
  private readonly uniformBuffer: GPUBuffer;
  private readonly instanceBuffer: GPUBuffer;
  private readonly bindGroup: GPUBindGroup;
  private readonly uniformStaging = new Float32Array(PINS_2D_UNIFORM_BYTES / 4);
  private readonly instanceStaging = new Float32Array(MAX_USER_LOCATION_INSTANCES * PIN_2D_INSTANCE_FLOATS);
  private pipeline: GPURenderPipeline | undefined;
  private prewarmPromise: Promise<void> | undefined;
  private activeInstances = 0;
  private destroyed = false;

  constructor(
    context: TilePipelineContext,
    private readonly onReady: () => void = () => undefined,
  ) {
    this.device = context.device;
    this.colorFormat = context.colorFormat;

    this.bindGroupLayout = this.device.createBindGroupLayout({
      label: "endure user location bgl",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { minBindingSize: PINS_2D_UNIFORM_BYTES },
        },
        {
          binding: 1,
          visibility: GPUShaderStage.VERTEX,
          buffer: { type: "read-only-storage", minBindingSize: PIN_2D_INSTANCE_BYTES },
        },
      ],
    });

    this.uniformBuffer = this.device.createBuffer({
      label: "endure user location uniforms",
      size: PINS_2D_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.instanceBuffer = this.device.createBuffer({
      label: "endure user location instances",
      size: MAX_USER_LOCATION_INSTANCES * PIN_2D_INSTANCE_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.bindGroup = this.device.createBindGroup({
      label: "endure user location bg",
      layout: this.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniformBuffer } },
        { binding: 1, resource: { buffer: this.instanceBuffer } },
      ],
    });

    void this.prewarm();
  }

  get isPipelineReady(): boolean {
    return this.pipeline !== undefined;
  }

  prewarm(): Promise<void> {
    if (this.pipeline !== undefined) return Promise.resolve();
    if (this.prewarmPromise !== undefined) return this.prewarmPromise;
    const mod = this.device.createShaderModule({ label: "endure pins 2d", code: pins2dSource });
    const layout = this.device.createPipelineLayout({ bindGroupLayouts: [this.bindGroupLayout] });
    // Overlay pass in FrameEngine uses single-sample drawable + depth32float overlay depth.
    this.prewarmPromise = this.device
      .createRenderPipelineAsync({
        label: "endure user location pins 2d",
        layout,
        vertex: { module: mod, entryPoint: "vs_pins_2d" },
        fragment: { module: mod, entryPoint: "fs_pins_2d", targets: [{ format: this.colorFormat, blend: alphaBlend }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: "depth32float", depthWriteEnabled: false, depthCompare: "always" },
      })
      .then((pipeline) => {
        if (this.destroyed) return;
        this.pipeline = pipeline;
        this.onReady();
      })
      .catch((error: unknown) => {
        if (!this.destroyed) {
          console.error(`ImmersiveMap Endure user location pipeline could not compile: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    return this.prewarmPromise;
  }

  get hasContent(): boolean {
    return this.activeInstances > 0;
  }

  getGpuBytes(): number {
    if (this.destroyed) return 0;
    return PINS_2D_UNIFORM_BYTES + MAX_USER_LOCATION_INSTANCES * PIN_2D_INSTANCE_BYTES;
  }

  getGpuResourceCounts(): { readonly bufferCount: number; readonly textureCount: number } {
    return { bufferCount: this.destroyed ? 0 : 2, textureCount: 0 };
  }

  update(
    location: EndureUserLocation | null,
    drawWidth: number,
    drawHeight: number,
    pixelsPerPoint: number,
    timeSeconds: number,
    cameraBearingRad: number,
    projection: GeoScreenProjectionFrameConstants,
  ): void {
    this.activeInstances = 0;
    if (location === null || !location.visible) return;
    if (!Number.isFinite(location.lng) || !Number.isFinite(location.lat)) return;

    const screen = projectGeoToDevicePixels(location.lng, location.lat, projection);
    if (screen === null) return;

    const [ux, uy] = screen;
    const ppp = Math.max(pixelsPerPoint, 0.5);
    let count = 0;

    // 1. Pulsing translucent accuracy circle (kind 4)
    const accuracyM = location.accuracyM ?? 0;
    if (Number.isFinite(accuracyM) && accuracyM > 0.5) {
      const dLng = eastDeltaLngForMeters(location.lat, accuracyM);
      const east = projectGeoToDevicePixels(location.lng + dLng, location.lat, projection);
      const rawRadius = east !== null ? Math.hypot(east[0] - ux, east[1] - uy) : 18 * ppp;
      const accRadiusPx = Math.min(Math.max(rawRadius, 12 * ppp), Math.max(drawWidth, drawHeight) * 0.6);

      this.writeInstance(
        count++,
        ux,
        uy,
        accRadiusPx,
        1.5 * ppp,
        0.18, 0.54, 1.0, 0.22,
        0.18, 0.54, 1.0, 0.55,
        4,
        0,
        2 * ppp,
        1,
      );
    }

    // 2. Optional compass heading cone (kind 5)
    if (location.headingDeg !== undefined && location.headingDeg !== null && Number.isFinite(location.headingDeg)) {
      const screenHeadingRad = location.headingDeg * DEG2RAD - cameraBearingRad;
      this.writeInstance(
        count++,
        ux,
        uy,
        9 * ppp,
        0,
        0.18, 0.54, 1.0, 0.65,
        0, 0, 0, 0,
        5,
        screenHeadingRad,
        34 * ppp,
        1,
      );
    }

    // 3. Crisp blue dot with white stroke (kind 3)
    this.writeInstance(
      count++,
      ux,
      uy,
      7.5 * ppp,
      2.5 * ppp,
      0.12, 0.52, 0.99, 1.0,
      1.0, 1.0, 1.0, 1.0,
      3,
      0,
      0,
      1,
    );

    this.activeInstances = count;

    this.uniformStaging[0] = drawWidth;
    this.uniformStaging[1] = drawHeight;
    this.uniformStaging[2] = 1 / Math.max(drawWidth, 1);
    this.uniformStaging[3] = 1 / Math.max(drawHeight, 1);
    this.uniformStaging[4] = timeSeconds;
    this.uniformStaging[5] = ppp;
    this.uniformStaging[6] = 0;
    this.uniformStaging[7] = 0;

    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformStaging);
    this.device.queue.writeBuffer(this.instanceBuffer, 0, this.instanceStaging, 0, count * PIN_2D_INSTANCE_FLOATS);
  }

  encode(pass: GPURenderPassEncoder): void {
    if (this.pipeline === undefined || this.activeInstances === 0) return;
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.draw(6, this.activeInstances);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.uniformBuffer.destroy();
    this.instanceBuffer.destroy();
    this.activeInstances = 0;
  }

  private writeInstance(
    index: number,
    screenX: number,
    screenY: number,
    radiusPx: number,
    strokePx: number,
    fr: number,
    fg: number,
    fb: number,
    fa: number,
    sr: number,
    sg: number,
    sb: number,
    sa: number,
    kind: number,
    headingRad: number,
    extraRadiusPx: number,
    opacity: number,
  ): void {
    const o = index * PIN_2D_INSTANCE_FLOATS;
    const buf = this.instanceStaging;
    buf[o] = screenX;
    buf[o + 1] = screenY;
    buf[o + 2] = radiusPx;
    buf[o + 3] = strokePx;
    buf[o + 4] = fr;
    buf[o + 5] = fg;
    buf[o + 6] = fb;
    buf[o + 7] = fa;
    buf[o + 8] = sr;
    buf[o + 9] = sg;
    buf[o + 10] = sb;
    buf[o + 11] = sa;
    buf[o + 12] = kind;
    buf[o + 13] = headingRad;
    buf[o + 14] = extraRadiusPx;
    buf[o + 15] = opacity;
  }
}
