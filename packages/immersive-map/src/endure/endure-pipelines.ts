// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { ShadowCascadeAtlas } from "../shadows/shadow-cascade-atlas.ts";
import { ShadowUniformLayout } from "../shadows/shadow-uniform.ts";
import shadowLibrary from "../shadows/shaders/shadow.wgsl?raw";
import { TileSourceStencilPriority } from "../tile/drawers/depth-rank.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import commonSource from "./endure-common.wgsl?raw";
import buildingsSource from "./endure-buildings.wgsl?raw";
import kitsSource from "./endure-kits.wgsl?raw";
import kitTilesSource from "./endure-kit-tiles.wgsl?raw";
import waterSource from "./endure-water.wgsl?raw";
import weatherSource from "./endure-weather.wgsl?raw";
import overlaysSource from "./endure-overlays.wgsl?raw";
import postSource from "./endure-post.wgsl?raw";
import lightsSource from "./endure-lights.wgsl?raw";
import { ENDURE_RELIEF_UNIFORM_BYTES } from "./endure-relief-lifts.ts";
import { ENDURE_ENVIRONMENT_UNIFORM_BYTES } from "./endure-uniform.ts";

/** Byte lengths of uniform & storage structures matching the synced Core WGSL shaders. */
export const ENDURE_BUILDING_CAMERA_BYTES = 160;
export const ENDURE_BUILDING_TILE_BYTES = 80;
export const ENDURE_BUILDING_VERTEX_STRIDE = 56;
export const ENDURE_BUILDING_LIFT_PAIR_BYTES = 8;
export const ENDURE_BUILDING_RELIEF_UNIFORM_BYTES = ENDURE_RELIEF_UNIFORM_BYTES;

export const ENDURE_KIT_CAMERA_BYTES = 160;
export const ENDURE_KIT_INSTANCE_BYTES = 80;
export const ENDURE_KIT_VERTEX_STRIDE = 36;

export const ENDURE_WATER_CAMERA_BYTES = 96;
export const ENDURE_WATER_TILE_BYTES = 80;
export const ENDURE_WATER_VERTEX_STRIDE = 40;

export const ENDURE_WEATHER_CAMERA_BYTES = 128;
export const ENDURE_OVERLAY_CAMERA_BYTES = 96;
export const ENDURE_ROUTE_VERTEX_STRIDE = 36;
export const ENDURE_VOLUME_VERTEX_STRIDE = 44;
export const ENDURE_POST_UNIFORM_BYTES = 48;
export const ENDURE_LIGHT_CAMERA_BYTES = 144;
export const ENDURE_LIGHT_INSTANCE_STRIDE = 32;

const alphaBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

const additiveBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "one", dstFactor: "one" },
  alpha: { operation: "add", srcFactor: "one", dstFactor: "one" },
};

const multiplyBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "dst", dstFactor: "zero" },
  alpha: { operation: "add", srcFactor: "zero", dstFactor: "one" },
};

function surfaceMaskDepthStencil(format: GPUTextureFormat): GPUDepthStencilState {
  const face: GPUStencilFaceState = { compare: "always", failOp: "keep", depthFailOp: "keep", passOp: "replace" };
  return {
    format,
    depthWriteEnabled: true,
    depthCompare: "less-equal",
    stencilFront: face,
    stencilBack: face,
    stencilReadMask: TileSourceStencilPriority.priorityMask,
    stencilWriteMask: TileSourceStencilPriority.surfaceMaskBit,
  };
}

function depthReadOnly(format: GPUTextureFormat, depthBias = 0, depthBiasSlopeScale = 0): GPUDepthStencilState {
  return {
    format,
    depthWriteEnabled: false,
    depthCompare: "less-equal",
    stencilWriteMask: 0,
    ...(depthBias !== 0 || depthBiasSlopeScale !== 0 ? { depthBias, depthBiasSlopeScale } : {}),
  };
}

const shadowDepthStencil: GPUDepthStencilState = {
  format: ShadowCascadeAtlas.depthFormat,
  depthWriteEnabled: true,
  depthCompare: "less-equal",
};

const buildingVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_BUILDING_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x3" },
    { shaderLocation: 2, offset: 24, format: "float32x2" },
    { shaderLocation: 3, offset: 32, format: "float32x2" },
    { shaderLocation: 4, offset: 40, format: "float32x4" },
  ],
};

const buildingShadowVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_BUILDING_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 4, offset: 40, format: "float32x4" },
  ],
};

const kitVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_KIT_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x3" },
    { shaderLocation: 2, offset: 24, format: "float32x2" },
    { shaderLocation: 3, offset: 32, format: "float32" },
  ],
};

const kitShadowVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_KIT_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 3, offset: 32, format: "float32" },
  ],
};

const kitTileVertexLayout: GPUVertexBufferLayout = {
  arrayStride: 32,
  stepMode: "vertex",
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x3" },
    { shaderLocation: 2, offset: 24, format: "float32x2" },
  ],
};

const kitTileShadowVertexLayout: GPUVertexBufferLayout = {
  arrayStride: 32,
  stepMode: "vertex",
  attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
};

const kitTileInstanceLayout: GPUVertexBufferLayout = {
  arrayStride: 64,
  stepMode: "instance",
  attributes: [
    { shaderLocation: 3, offset: 0, format: "float32x4" },
    { shaderLocation: 4, offset: 16, format: "float32x4" },
    { shaderLocation: 5, offset: 32, format: "float32x4" },
    { shaderLocation: 6, offset: 48, format: "float32x4" },
  ],
};

const kitTileShadowInstanceLayout: GPUVertexBufferLayout = {
  arrayStride: 64,
  stepMode: "instance",
  attributes: [
    { shaderLocation: 3, offset: 0, format: "float32x4" },
    { shaderLocation: 4, offset: 16, format: "float32x4" },
    { shaderLocation: 5, offset: 32, format: "float32x4" },
  ],
};

const waterVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_WATER_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x3" },
    { shaderLocation: 2, offset: 24, format: "float32x3" },
    { shaderLocation: 3, offset: 36, format: "float32" },
  ],
};

const cloudVertexLayout: GPUVertexBufferLayout = {
  arrayStride: 12,
  attributes: [{ shaderLocation: 0, offset: 0, format: "float32x3" }],
};

const lightningVertexLayout: GPUVertexBufferLayout = {
  arrayStride: 16,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32" },
  ],
};

const routeVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_ROUTE_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x2" },
    { shaderLocation: 2, offset: 20, format: "float32x4" },
  ],
};

const volumeVertexLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_VOLUME_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x3" },
    { shaderLocation: 2, offset: 24, format: "float32x4" },
    { shaderLocation: 3, offset: 40, format: "float32" },
  ],
};

const lightAdditiveBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one" },
  alpha: { operation: "add", srcFactor: "one", dstFactor: "one" },
};

const lightInstanceLayout: GPUVertexBufferLayout = {
  arrayStride: ENDURE_LIGHT_INSTANCE_STRIDE,
  stepMode: "instance",
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x4" },
    { shaderLocation: 1, offset: 16, format: "float32x4" },
  ],
};

const reflectionDepthStencil: GPUDepthStencilState = {
  format: "depth32float",
  depthWriteEnabled: true,
  depthCompare: "less-equal",
};

export interface EndureBuiltPipelines {
  readonly buildingOpaque: GPURenderPipeline;
  readonly buildingOpaqueDay: GPURenderPipeline;
  readonly buildingOpaqueNight: GPURenderPipeline;
  readonly buildingOpaqueRefl: GPURenderPipeline;
  readonly buildingOpaqueDayRefl: GPURenderPipeline;
  readonly buildingOpaqueNightRefl: GPURenderPipeline;
  readonly buildingContact: GPURenderPipeline;
  readonly buildingShadow: GPURenderPipeline;
  readonly kitOpaque: GPURenderPipeline;
  readonly kitOpaqueRefl: GPURenderPipeline;
  readonly kitShadow: GPURenderPipeline;
  readonly kitTileStd: GPURenderPipeline;
  readonly kitTileNight: GPURenderPipeline;
  readonly kitTileStdRefl: GPURenderPipeline;
  readonly kitTileNightRefl: GPURenderPipeline;
  readonly kitTileShadow: GPURenderPipeline;
  readonly water: GPURenderPipeline;
  readonly weatherPrecip: GPURenderPipeline;
  readonly weatherClouds: GPURenderPipeline;
  readonly weatherLightning: GPURenderPipeline;
  readonly overlayRoute: GPURenderPipeline;
  readonly overlayVolume: GPURenderPipeline;
  readonly postSsao: GPURenderPipeline;
  readonly postBloomBlur: GPURenderPipeline;
  readonly postBloomComposite: GPURenderPipeline;
  readonly lights: GPURenderPipeline;
}

/**
 * Owns all bind group layouts, samplers, and asynchronously prewarmed WebGPU
 * render pipelines for the Endure world shaders.
 */
export class EndurePipelines {
  readonly buildingFrameLayout: GPUBindGroupLayout;
  readonly buildingTileLayout: GPUBindGroupLayout;
  readonly buildingReliefLayout: GPUBindGroupLayout;
  readonly kitFrameLayout: GPUBindGroupLayout;
  readonly kitInstanceLayout: GPUBindGroupLayout;
  readonly kitTextureLayout: GPUBindGroupLayout;
  readonly kitTileLayout: GPUBindGroupLayout;
  readonly reliefSubrectLayout: GPUBindGroupLayout;
  readonly emptyLayout: GPUBindGroupLayout;
  readonly emptyGroup: GPUBindGroup;
  readonly waterFrameLayout: GPUBindGroupLayout;
  readonly waterTileLayout: GPUBindGroupLayout;
  readonly weatherFrameLayout: GPUBindGroupLayout;
  readonly overlayFrameLayout: GPUBindGroupLayout;
  readonly postSsaoLayout: GPUBindGroupLayout;
  readonly postBloomLayout: GPUBindGroupLayout;
  readonly lightLayout: GPUBindGroupLayout;
  readonly linearSampler: GPUSampler;
  readonly nearestSampler: GPUSampler;
  readonly repeatSampler: GPUSampler;
  private built: EndureBuiltPipelines | undefined;
  private prewarmPromise: Promise<void> | undefined;
  private destroyed = false;

  constructor(private readonly context: TilePipelineContext) {
    const { device } = context;
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const vert = GPUShaderStage.VERTEX;
    const frag = GPUShaderStage.FRAGMENT;

    this.buildingFrameLayout = device.createBindGroupLayout({
      label: "endure building frame",
      entries: [
        { binding: 0, visibility: both, buffer: { minBindingSize: ENDURE_BUILDING_CAMERA_BYTES } },
        { binding: 1, visibility: both, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
        { binding: 2, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 4, visibility: frag, sampler: { type: "filtering" } },
        { binding: 5, visibility: frag, sampler: { type: "filtering" } },
        { binding: 6, visibility: frag, buffer: { minBindingSize: ShadowUniformLayout.byteLength } },
        { binding: 7, visibility: frag, texture: { sampleType: "depth", viewDimension: "2d-array" } },
        { binding: 8, visibility: frag, sampler: { type: "comparison" } },
      ],
    });
    this.buildingTileLayout = device.createBindGroupLayout({
      label: "endure building tile",
      entries: [{ binding: 0, visibility: vert, buffer: { minBindingSize: ENDURE_BUILDING_TILE_BYTES } }],
    });
    this.buildingReliefLayout = device.createBindGroupLayout({
      label: "endure building relief",
      entries: [
        { binding: 0, visibility: vert, buffer: { type: "read-only-storage", minBindingSize: ENDURE_BUILDING_LIFT_PAIR_BYTES } },
        { binding: 1, visibility: vert, buffer: { type: "uniform", minBindingSize: ENDURE_BUILDING_RELIEF_UNIFORM_BYTES } },
        { binding: 2, visibility: vert, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: vert, sampler: { type: "filtering" } },
      ],
    });
    this.reliefSubrectLayout = device.createBindGroupLayout({
      label: "endure relief subrect",
      entries: [
        { binding: 0, visibility: vert, buffer: { type: "uniform", minBindingSize: ENDURE_RELIEF_UNIFORM_BYTES } },
        { binding: 1, visibility: vert, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 2, visibility: vert, sampler: { type: "filtering" } },
      ],
    });
    this.emptyLayout = device.createBindGroupLayout({ label: "endure empty", entries: [] });
    this.emptyGroup = device.createBindGroup({ label: "endure empty", layout: this.emptyLayout, entries: [] });

    this.kitFrameLayout = device.createBindGroupLayout({
      label: "endure kit frame",
      entries: [
        { binding: 0, visibility: both, buffer: { minBindingSize: ENDURE_KIT_CAMERA_BYTES } },
        { binding: 1, visibility: both, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
        { binding: 2, visibility: frag, buffer: { minBindingSize: ShadowUniformLayout.byteLength } },
        { binding: 3, visibility: frag, texture: { sampleType: "depth", viewDimension: "2d-array" } },
        { binding: 4, visibility: frag, sampler: { type: "comparison" } },
      ],
    });
    this.kitInstanceLayout = device.createBindGroupLayout({
      label: "endure kit instances",
      entries: [{ binding: 0, visibility: vert, buffer: { type: "read-only-storage", minBindingSize: ENDURE_KIT_INSTANCE_BYTES } }],
    });
    this.kitTextureLayout = device.createBindGroupLayout({
      label: "endure kit texture",
      entries: [
        { binding: 0, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 1, visibility: frag, sampler: { type: "filtering" } },
      ],
    });
    this.kitTileLayout = device.createBindGroupLayout({
      label: "endure kit tile",
      entries: [{ binding: 0, visibility: vert, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: 80 } }],
    });

    this.waterFrameLayout = device.createBindGroupLayout({
      label: "endure water frame",
      entries: [
        { binding: 0, visibility: both, buffer: { minBindingSize: ENDURE_WATER_CAMERA_BYTES } },
        { binding: 1, visibility: both, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
        { binding: 2, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: frag, sampler: { type: "filtering" } },
      ],
    });
    this.waterTileLayout = device.createBindGroupLayout({
      label: "endure water tile",
      entries: [{ binding: 0, visibility: vert, buffer: { minBindingSize: ENDURE_WATER_TILE_BYTES } }],
    });

    this.weatherFrameLayout = device.createBindGroupLayout({
      label: "endure weather frame",
      entries: [
        { binding: 0, visibility: both, buffer: { minBindingSize: ENDURE_WEATHER_CAMERA_BYTES } },
        { binding: 1, visibility: both, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
      ],
    });

    this.overlayFrameLayout = device.createBindGroupLayout({
      label: "endure overlay frame",
      entries: [
        { binding: 0, visibility: both, buffer: { minBindingSize: ENDURE_OVERLAY_CAMERA_BYTES } },
        { binding: 1, visibility: both, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
      ],
    });

    this.postSsaoLayout = device.createBindGroupLayout({
      label: "endure post ssao",
      entries: [
        { binding: 0, visibility: frag, buffer: { minBindingSize: ENDURE_POST_UNIFORM_BYTES } },
        { binding: 1, visibility: frag, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
        { binding: 2, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: frag, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
        { binding: 4, visibility: frag, sampler: { type: "filtering" } },
      ],
    });

    this.postBloomLayout = device.createBindGroupLayout({
      label: "endure post bloom",
      entries: [
        { binding: 0, visibility: frag, buffer: { minBindingSize: ENDURE_POST_UNIFORM_BYTES } },
        { binding: 1, visibility: frag, buffer: { minBindingSize: ENDURE_ENVIRONMENT_UNIFORM_BYTES } },
        { binding: 2, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 3, visibility: frag, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 4, visibility: frag, sampler: { type: "filtering" } },
      ],
    });

    this.lightLayout = device.createBindGroupLayout({
      label: "endure lamp lights",
      entries: [
        { binding: 0, visibility: both, buffer: { minBindingSize: ENDURE_LIGHT_CAMERA_BYTES } },
        { binding: 1, visibility: frag, texture: { sampleType: "unfilterable-float", viewDimension: "2d" } },
      ],
    });

    this.linearSampler = device.createSampler({
      label: "endure linear clamp",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.nearestSampler = device.createSampler({
      label: "endure nearest clamp",
      minFilter: "nearest",
      magFilter: "nearest",
      mipmapFilter: "nearest",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    this.repeatSampler = device.createSampler({
      label: "endure linear repeat",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "repeat",
      addressModeV: "repeat",
    });
  }

  /** Whether all 17 Endure world render pipelines have finished compiling. */
  get isReady(): boolean {
    return this.built !== undefined;
  }

  /** The compiled Endure render pipelines, or `undefined` while async prewarming is still in flight. */
  get pipelines(): EndureBuiltPipelines | undefined {
    return this.built;
  }

  /**
   * Builds all 17 Endure world render pipelines asynchronously via
   * `createRenderPipelineAsync` so no frame stalls on synchronous compilation.
   */
  prewarm(onReady?: () => void): Promise<void> {
    if (this.built !== undefined) return Promise.resolve();
    if (this.prewarmPromise !== undefined) return this.prewarmPromise;
    const { device } = this.context;
    const d = this.descriptors();
    const keys = Object.keys(d) as (keyof EndureBuiltPipelines)[];
    this.prewarmPromise = Promise.all(keys.map((key) => device.createRenderPipelineAsync(d[key])))
      .then((compiled) => {
        if (this.destroyed) return;
        const made = {} as Record<keyof EndureBuiltPipelines, GPURenderPipeline>;
        keys.forEach((key, i) => {
          made[key] = compiled[i]!;
        });
        this.built = made;
        onReady?.();
      })
      .catch((error: unknown) => {
        if (!this.destroyed) {
          console.error(`ImmersiveMap Endure pipelines could not compile: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    return this.prewarmPromise;
  }

  destroy(): void {
    this.destroyed = true;
  }

  private descriptors(): Record<keyof EndureBuiltPipelines, GPURenderPipelineDescriptor> {
    const { device, colorFormat, depthStencilFormat, sampleCount } = this.context;
    const multisample: GPUMultisampleState = { count: sampleCount };
    const noCull: GPUPrimitiveState = { topology: "triangle-list", cullMode: "none" };

    const buildingsMod = device.createShaderModule({ label: "endure buildings", code: `${commonSource}\n${shadowLibrary}\n${buildingsSource}` });
    const kitsMod = device.createShaderModule({ label: "endure kits", code: `${commonSource}\n${shadowLibrary}\n${kitsSource}` });
    const kitTilesMod = device.createShaderModule({ label: "endure kit tiles", code: `${commonSource}\n${shadowLibrary}\n${kitTilesSource}` });
    const waterMod = device.createShaderModule({ label: "endure water", code: `${commonSource}\n${waterSource}` });
    const weatherMod = device.createShaderModule({ label: "endure weather", code: `${commonSource}\n${weatherSource}` });
    const overlaysMod = device.createShaderModule({ label: "endure overlays", code: `${commonSource}\n${overlaysSource}` });
    const postMod = device.createShaderModule({ label: "endure post", code: `${commonSource}\n${postSource}` });
    const lightsMod = device.createShaderModule({ label: "endure lights", code: lightsSource });

    const buildingLayout = device.createPipelineLayout({ bindGroupLayouts: [this.buildingFrameLayout, this.buildingTileLayout, this.buildingReliefLayout] });
    const kitLayout = device.createPipelineLayout({ bindGroupLayouts: [this.kitFrameLayout, this.kitInstanceLayout, this.kitTextureLayout] });
    const kitShadowLayout = device.createPipelineLayout({ bindGroupLayouts: [this.kitFrameLayout, this.kitInstanceLayout] });
    const kitTileLayout = device.createPipelineLayout({ bindGroupLayouts: [this.kitFrameLayout, this.kitTileLayout, this.kitTextureLayout, this.reliefSubrectLayout] });
    const kitTileShadowLayout = device.createPipelineLayout({ bindGroupLayouts: [this.kitFrameLayout, this.kitTileLayout, this.emptyLayout, this.reliefSubrectLayout] });
    const waterLayout = device.createPipelineLayout({ bindGroupLayouts: [this.waterFrameLayout, this.waterTileLayout, this.reliefSubrectLayout] });
    const weatherLayout = device.createPipelineLayout({ bindGroupLayouts: [this.weatherFrameLayout] });
    const overlayLayout = device.createPipelineLayout({ bindGroupLayouts: [this.overlayFrameLayout] });
    const postSsaoPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.postSsaoLayout] });
    const postBloomPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.postBloomLayout] });
    const lightPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.lightLayout] });

    return {
      buildingOpaque: {
        label: "endure building opaque dusk",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_main", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_main", targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      buildingOpaqueDay: {
        label: "endure building opaque day",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_main", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_main", constants: { kDayOnly: 1 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      buildingOpaqueNight: {
        label: "endure building opaque night",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_main", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_main", constants: { kNightOnly: 1 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      buildingOpaqueRefl: {
        label: "endure building opaque refl dusk",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_main", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_main", targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: reflectionDepthStencil,
      },
      buildingOpaqueDayRefl: {
        label: "endure building opaque refl day",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_main", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_main", constants: { kDayOnly: 1 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: reflectionDepthStencil,
      },
      buildingOpaqueNightRefl: {
        label: "endure building opaque refl night",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_main", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_main", constants: { kNightOnly: 1 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: reflectionDepthStencil,
      },
      buildingContact: {
        label: "endure building contact AO",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_contact", buffers: [buildingVertexLayout] },
        fragment: { module: buildingsMod, entryPoint: "fs_contact", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat),
        multisample,
      },
      buildingShadow: {
        label: "endure building shadow",
        layout: buildingLayout,
        vertex: { module: buildingsMod, entryPoint: "vs_shadow", buffers: [buildingShadowVertexLayout] },
        primitive: noCull,
        depthStencil: shadowDepthStencil,
      },
      kitOpaque: {
        label: "endure kit opaque",
        layout: kitLayout,
        vertex: { module: kitsMod, entryPoint: "vs_main", buffers: [kitVertexLayout] },
        fragment: { module: kitsMod, entryPoint: "fs_main", targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      kitOpaqueRefl: {
        label: "endure kit opaque refl",
        layout: kitLayout,
        vertex: { module: kitsMod, entryPoint: "vs_main", buffers: [kitVertexLayout] },
        fragment: { module: kitsMod, entryPoint: "fs_main", targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: reflectionDepthStencil,
      },
      kitShadow: {
        label: "endure kit shadow",
        layout: kitShadowLayout,
        vertex: { module: kitsMod, entryPoint: "vs_shadow", buffers: [kitShadowVertexLayout] },
        primitive: noCull,
        depthStencil: shadowDepthStencil,
      },
      kitTileStd: {
        label: "endure kit tile std",
        layout: kitTileLayout,
        vertex: { module: kitTilesMod, entryPoint: "vs_main", buffers: [kitTileVertexLayout, kitTileInstanceLayout] },
        fragment: { module: kitTilesMod, entryPoint: "fs_main", constants: { kForceNightLit: 0 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      kitTileNight: {
        label: "endure kit tile night",
        layout: kitTileLayout,
        vertex: { module: kitTilesMod, entryPoint: "vs_main", buffers: [kitTileVertexLayout, kitTileInstanceLayout] },
        fragment: { module: kitTilesMod, entryPoint: "fs_main", constants: { kForceNightLit: 1 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      kitTileStdRefl: {
        label: "endure kit tile std refl",
        layout: kitTileLayout,
        vertex: { module: kitTilesMod, entryPoint: "vs_main", buffers: [kitTileVertexLayout, kitTileInstanceLayout] },
        fragment: { module: kitTilesMod, entryPoint: "fs_main", constants: { kForceNightLit: 0 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: reflectionDepthStencil,
      },
      kitTileNightRefl: {
        label: "endure kit tile night refl",
        layout: kitTileLayout,
        vertex: { module: kitTilesMod, entryPoint: "vs_main", buffers: [kitTileVertexLayout, kitTileInstanceLayout] },
        fragment: { module: kitTilesMod, entryPoint: "fs_main", constants: { kForceNightLit: 1 }, targets: [{ format: colorFormat }] },
        primitive: noCull,
        depthStencil: reflectionDepthStencil,
      },
      kitTileShadow: {
        label: "endure kit tile shadow",
        layout: kitTileShadowLayout,
        vertex: { module: kitTilesMod, entryPoint: "vs_shadow", buffers: [kitTileShadowVertexLayout, kitTileShadowInstanceLayout] },
        primitive: noCull,
        depthStencil: shadowDepthStencil,
      },
      water: {
        label: "endure water",
        layout: waterLayout,
        vertex: { module: waterMod, entryPoint: "vs_main", buffers: [waterVertexLayout] },
        fragment: { module: waterMod, entryPoint: "fs_main", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat, -1, -1),
        multisample,
      },
      weatherPrecip: {
        label: "endure weather precip",
        layout: weatherLayout,
        vertex: { module: weatherMod, entryPoint: "vs_precip" },
        fragment: { module: weatherMod, entryPoint: "fs_precip", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat),
        multisample,
      },
      weatherClouds: {
        label: "endure weather clouds",
        layout: weatherLayout,
        vertex: { module: weatherMod, entryPoint: "vs_clouds", buffers: [cloudVertexLayout] },
        fragment: { module: weatherMod, entryPoint: "fs_clouds", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat),
        multisample,
      },
      weatherLightning: {
        label: "endure weather lightning",
        layout: weatherLayout,
        vertex: { module: weatherMod, entryPoint: "vs_lightning", buffers: [lightningVertexLayout] },
        fragment: { module: weatherMod, entryPoint: "fs_lightning", targets: [{ format: colorFormat, blend: additiveBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat),
        multisample,
      },
      overlayRoute: {
        label: "endure overlay route",
        layout: overlayLayout,
        vertex: { module: overlaysMod, entryPoint: "vs_route", buffers: [routeVertexLayout] },
        fragment: { module: overlaysMod, entryPoint: "fs_route", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat),
        multisample,
      },
      overlayVolume: {
        label: "endure overlay volume",
        layout: overlayLayout,
        vertex: { module: overlaysMod, entryPoint: "vs_volume", buffers: [volumeVertexLayout] },
        fragment: { module: overlaysMod, entryPoint: "fs_volume", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: noCull,
        depthStencil: depthReadOnly(depthStencilFormat),
        multisample,
      },
      postSsao: {
        label: "endure post ssao",
        layout: postSsaoPipeLayout,
        vertex: { module: postMod, entryPoint: "vs_fullscreen" },
        fragment: { module: postMod, entryPoint: "fs_ssao", targets: [{ format: colorFormat, blend: multiplyBlend }] },
        primitive: { topology: "triangle-list" },
      },
      postBloomBlur: {
        label: "endure post bloom blur",
        layout: postBloomPipeLayout,
        vertex: { module: postMod, entryPoint: "vs_fullscreen" },
        fragment: { module: postMod, entryPoint: "fs_bloom_blur", targets: [{ format: "rgba8unorm" }] },
        primitive: { topology: "triangle-list" },
      },
      postBloomComposite: {
        label: "endure post bloom composite",
        layout: postBloomPipeLayout,
        vertex: { module: postMod, entryPoint: "vs_fullscreen" },
        fragment: { module: postMod, entryPoint: "fs_bloom_composite", targets: [{ format: colorFormat }] },
        primitive: { topology: "triangle-list" },
      },
      lights: {
        label: "endure night lamp lights",
        layout: lightPipeLayout,
        vertex: { module: lightsMod, entryPoint: "vs_main", buffers: [lightInstanceLayout] },
        fragment: { module: lightsMod, entryPoint: "fs_main", targets: [{ format: colorFormat, blend: lightAdditiveBlend }] },
        primitive: { topology: "triangle-strip", cullMode: "none" },
      },
    };
  }
}
