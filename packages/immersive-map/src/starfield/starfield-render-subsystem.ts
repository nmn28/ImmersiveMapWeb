// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { deepEqual } from "../configuration/deep.ts";
import type { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import type { StarfieldSettings } from "../configuration/scene-settings.ts";
import { GlobeSkyVisibilityMath } from "../globe/globe-sky-visibility-math.ts";
import { GlobeSunDirection } from "../globe/globe-sun-direction.ts";
import { mat4Invert } from "../math/mat4-invert.ts";
import { type Mat4, Matrix, mat4Multiply } from "../math/matrix.ts";
import type { RenderLayer } from "../render/core/render-layer.ts";
import type { FrameContext, RenderSubsystem } from "../render/frame-engine.ts";
import type { SceneFrameState } from "../render/scene-frame-state.ts";
import starfieldSource from "./shaders/starfield-stars.wgsl?raw";
import { StarfieldModel } from "./starfield-model.ts";

/** The GPU the stars draw into. */
export interface StarfieldPipelineContext {
  readonly device: GPUDevice;
  readonly colorFormat: GPUTextureFormat;
  readonly depthStencilFormat: GPUTextureFormat;
  readonly sampleCount: number;
}

/** `StarfieldParams` in starfield-stars.wgsl: two matrices, the viewport, the radius, the scale and the clock. */
const PARAMS_BYTES = 160;
const STAR_STRIDE = 32;

interface CachedStarfieldVertexData {
  readonly starCount: number;
  readonly data: ReturnType<typeof StarfieldModel.vertexData>;
}

const STARFIELD_CACHE_LIMIT = 8;
const starfieldVertexCache = new Map<string, CachedStarfieldVertexData>();

function starfieldCacheKey(config: StarfieldSettings): string {
  return `${Math.floor(config.starCount)}|${config.sizeMin}|${config.sizeMax}|${config.brightnessMin}|${config.brightnessMax}`;
}

function getCachedStarVertexData(config: StarfieldSettings): CachedStarfieldVertexData {
  if (config.starCount <= 0) {
    return { starCount: 0, data: new Float32Array(0) };
  }
  const key = starfieldCacheKey(config);
  const hit = starfieldVertexCache.get(key);
  if (hit !== undefined) {
    starfieldVertexCache.delete(key);
    starfieldVertexCache.set(key, hit);
    return hit;
  }
  const stars = StarfieldModel.makeStars(config);
  const entry: CachedStarfieldVertexData = {
    starCount: stars.length,
    data: StarfieldModel.vertexData(stars),
  };
  if (starfieldVertexCache.size >= STARFIELD_CACHE_LIMIT) {
    const oldestKey = starfieldVertexCache.keys().next().value;
    if (oldestKey !== undefined) starfieldVertexCache.delete(oldestKey);
  }
  starfieldVertexCache.set(key, entry);
  return entry;
}

/**
 * The stars' pipeline, a port of the Swift `StarfieldPipeline`: additive,
 * with `one` for the alpha so coverage accumulates like the colour instead
 * of being squared by the source alpha, tested at the far plane against the
 * cleared depth without writing (the Swift `skyBackdropDepthState`).
 */
function makeStarfieldPipeline(context: StarfieldPipelineContext, layout: GPUBindGroupLayout): GPURenderPipeline {
  const { device, colorFormat, depthStencilFormat, sampleCount } = context;
  const module = device.createShaderModule({ label: "starfield", code: starfieldSource });
  const attribute = (shaderLocation: number, offset: number, format: GPUVertexFormat): GPUVertexAttribute => ({ shaderLocation, offset, format });
  return device.createRenderPipeline({
    label: "starfield",
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: {
      module,
      entryPoint: "starfieldVertex",
      buffers: [
        {
          arrayStride: STAR_STRIDE,
          stepMode: "instance",
          attributes: [
            attribute(0, 0, "float32x3"),
            attribute(1, 12, "float32"),
            attribute(2, 16, "float32"),
            attribute(3, 20, "float32"),
            attribute(4, 24, "float32"),
            attribute(5, 28, "float32"),
          ],
        },
      ],
    },
    fragment: {
      module,
      entryPoint: "starfieldFragment",
      targets: [
        {
          format: colorFormat,
          blend: {
            color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one" },
            alpha: { operation: "add", srcFactor: "one", dstFactor: "one" },
          },
        },
      ],
    },
    primitive: { topology: "triangle-list", cullMode: "none" },
    depthStencil: { format: depthStencilFormat, depthWriteEnabled: false, depthCompare: "less-equal" },
    multisample: { count: sampleCount },
  });
}

/**
 * The globe-aligned starfield, a port of the Swift `StarfieldRenderer` and
 * `StarfieldRenderSubsystem`: a fixed buffer of unit-sphere positions,
 * rotated with the globe's pan, drawn with their own projection (the
 * settings' near and far) so the map's depth precision is untouched. Space
 * itself is the world pass's clear colour, not a draw. Only on the sphere,
 * and skipped where the resting planet fills the whole viewport.
 */
export class StarfieldRenderSubsystem implements RenderSubsystem {
  readonly name = "Starfield";
  readonly layers: readonly RenderLayer[] = ["starfield"];
  private readonly layout: GPUBindGroupLayout;
  private readonly pipeline: GPURenderPipeline;
  /** Undefined when the model is empty (`starCount` 0) or lazily deferred while stars are not visible. */
  private starBuffer: GPUBuffer | undefined;
  private starCount = 0;
  private starsDirty = true;
  private uploadedStarsKey: string | undefined;
  /** The settings the stars were made by and the frame's projection reads, the frame's own since (`update`). */
  private config: StarfieldSettings;
  private readonly paramsBuffer: GPUBuffer;
  private readonly bindGroup: GPUBindGroup;
  private readonly staging = new Float32Array(PARAMS_BYTES / 4);
  private readonly projection: Mat4 = new Float64Array(16);
  private readonly matrix: Mat4 = new Float64Array(16);
  private readonly inverse: Mat4 = new Float64Array(16);
  private projectionAspect: number | undefined;
  private drawsThisFrame = false;

  constructor(
    private readonly gpu: StarfieldPipelineContext,
    config: StarfieldSettings,
    private readonly state: () => SceneFrameState | undefined,
  ) {
    const { device } = gpu;
    this.layout = device.createBindGroupLayout({
      label: "starfield",
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { minBindingSize: PARAMS_BYTES } }],
    });
    this.pipeline = makeStarfieldPipeline(gpu, this.layout);
    this.config = config;
    // Defer generating & uploading the starfield vertex buffer lazily until the first frame
    // where stars are actually visible (spherical mode with sky visible & starfield enabled).
    this.starsDirty = true;
    this.paramsBuffer = device.createBuffer({ label: "starfield", size: PARAMS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.bindGroup = device.createBindGroup({ label: "starfield", layout: this.layout, entries: [{ binding: 0, resource: { buffer: this.paramsBuffer } }] });
  }

  /** The stars of `config`, in a buffer of their own, the last ones let go. */
  private makeStars(config: StarfieldSettings): void {
    const key = starfieldCacheKey(config);
    if (this.uploadedStarsKey === key && (this.starCount === 0 || this.starBuffer !== undefined)) {
      this.starsDirty = false;
      return;
    }
    this.starBuffer?.destroy();
    this.starBuffer = undefined;
    const cached = getCachedStarVertexData(config);
    this.starCount = cached.starCount;
    this.uploadedStarsKey = key;
    this.starsDirty = false;
    if (cached.starCount === 0) return;
    this.starBuffer = this.gpu.device.createBuffer({ label: "starfield stars", size: cached.data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    this.gpu.device.queue.writeBuffer(this.starBuffer, 0, cached.data);
  }

  /**
   * The frame's starfield settings, so a change applies to the open map:
   * marks stars dirty when what they are made of changes (their count,
   * sizes and brightness) so the buffer is rebuilt lazily only when stars
   * are actually visible, and updates the projection when its planes do.
   */
  private adopt(config: StarfieldSettings): void {
    if (config === this.config) return;
    const previous = this.config;
    this.config = config;
    // The planes and the radius are the frame's: what is left makes the stars.
    const made = (settings: StarfieldSettings) => ({ ...settings, near: 0, far: 0, radiusScale: 0 });
    if (!deepEqual(made(config), made(previous))) {
      if (config.starCount <= 0 && this.starBuffer !== undefined) {
        this.starBuffer.destroy();
        this.starBuffer = undefined;
        this.starCount = 0;
        this.uploadedStarsKey = starfieldCacheKey(config);
        this.starsDirty = false;
      } else {
        this.starsDirty = true;
      }
    }
    if (config.near !== previous.near || config.far !== previous.far) this.projectionAspect = undefined;
  }

  /** Whether the space decor is painted at all: the starfield is the only one, and transparent space has none. */
  static isStarfieldEnabled(settings: ImmersiveMapSettings): boolean {
    return !settings.scene.space.isTransparent;
  }

  /**
   * At region zooms the planet fills the whole viewport: no sky pixel
   * exists, and the stars would be pure waste. Valid on the resting sphere
   * only: mid-morph the decor draws at full strength.
   */
  frameShowsSky(scene: SceneFrameState): boolean {
    const globe = scene.presentation.globeRenderState.globeUniform;
    if (globe.transition > 0) return true;
    if (!mat4Invert(this.inverse, scene.cameraFrame.cameraMatrices.projectionView)) return true;
    return GlobeSkyVisibilityMath.isSkyVisible(this.inverse, scene.cameraFrame.cameraEye, globe.radius);
  }

  update(context: FrameContext): void {
    this.drawsThisFrame = false;
    const scene = this.state();
    if (scene === undefined) return;
    this.adopt(scene.settings.scene.starfield);
    if (scene.presentation.renderSurfaceMode !== "spherical" || !StarfieldRenderSubsystem.isStarfieldEnabled(scene.settings) || !this.frameShowsSky(scene)) return;
    if (this.starsDirty) {
      this.makeStars(this.config);
    }
    if (this.starBuffer === undefined || this.starCount === 0) return;
    const aspect = context.drawWidth / context.drawHeight;
    if (this.projectionAspect !== aspect) {
      Matrix.perspectiveMatrix(this.projection, Math.PI / 4, aspect, this.config.near, this.config.far);
      this.projectionAspect = aspect;
    }
    mat4Multiply(this.matrix, this.projection, scene.cameraFrame.cameraMatrices.view);
    const globe = scene.presentation.globeRenderState.globeUniform;
    const rotation = GlobeSunDirection.globeRotationMatrix(globe);
    const s = this.staging;
    s.set(this.matrix, 0);
    s.set(rotation, 16);
    s[32] = context.drawWidth;
    s[33] = context.drawHeight;
    s[34] = globe.radius;
    s[35] = this.config.radiusScale;
    // The twinkle's clock, wrapped so the f32 phase keeps its precision.
    s[36] = scene.timeSeconds % 3600;
    this.gpu.device.queue.writeBuffer(this.paramsBuffer, 0, s);
    this.drawsThisFrame = true;
  }

  encode(layer: RenderLayer, pass: GPURenderPassEncoder): void {
    if (layer !== "starfield" || !this.drawsThisFrame || this.starBuffer === undefined) return;
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.bindGroup);
    pass.setVertexBuffer(0, this.starBuffer);
    pass.draw(6, this.starCount);
  }

  destroy(): void {
    this.starBuffer?.destroy();
    this.starBuffer = undefined;
    this.starCount = 0;
    this.uploadedStarsKey = undefined;
    this.starsDirty = true;
    this.paramsBuffer.destroy();
    this.drawsThisFrame = false;
  }
}
