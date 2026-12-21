// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import type { GeoScreenProjectionFrameConstants } from "../geo/geo-screen-projection-math.ts";
import type { Mat4 } from "../math/matrix.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import type { Tile } from "../tile/tile.ts";
import {
  computeRasterZoomOpacity,
  flatTileOriginAndSize,
  geoToSurfaceWorld,
  tileUvToGeo,
} from "./endure-2d-projection.ts";
import rasterOverlaySource from "./endure-raster-overlay.wgsl?raw";
import type { EndureRasterOverlayConfig } from "./endure-types.ts";

/** Maximum resident decoded GPU raster tiles across all overlays (LRU eviction). */
export const ENDURE_MAX_RASTER_LRU_TILES = 96;

const RASTER_UNIFORM_BYTES = 80;
const RASTER_VERTEX_FLOATS = 5; // pos: vec3f, uv: vec2f
const RASTER_VERTEX_STRIDE = RASTER_VERTEX_FLOATS * 4;
const FAILED_RETRY_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_FETCHES = 8;
const SPHERE_SUBDIV = 8;

const alphaBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

const rasterVertexLayout: GPUVertexBufferLayout = {
  arrayStride: RASTER_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x2" },
  ],
};

interface CachedRasterTile {
  readonly texture: GPUTexture;
  readonly bindGroup: GPUBindGroup;
  readonly byteSize: number;
  lastUsed: number;
}

interface OverlayEntry {
  config: ResolvedRasterOverlayConfig;
  urlGeneration: number;
  uniformBuffer: GPUBuffer;
  uniformGroup: GPUBindGroup;
}

interface ResolvedRasterOverlayConfig {
  readonly id: string;
  readonly urlTemplate: string;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly opacity: number;
  readonly fadeStartZoom: number;
  readonly fadeEndZoom: number;
  readonly visible: boolean;
  readonly headers: Readonly<Record<string, string>> | undefined;
}

interface PreparedRasterDraw {
  readonly overlayId: string;
  readonly tileCacheKey: string;
  readonly firstIndex: number;
  readonly indexCount: number;
}

/** Visible slippy tile target fed to raster and MVT route overlay renderers. */
export interface EndureVisibleTileTarget {
  readonly tile: Tile;
  readonly worldWrap?: number;
}

function resolveOverlayConfig(config: EndureRasterOverlayConfig): ResolvedRasterOverlayConfig {
  const minZoom = Math.max(0, Math.min(22, Math.floor(config.minZoom ?? 0)));
  const maxZoom = Math.max(minZoom, Math.min(22, Math.floor(config.maxZoom ?? 12)));
  return {
    id: config.id,
    urlTemplate: config.urlTemplate,
    minZoom,
    maxZoom,
    opacity: Math.min(Math.max(config.opacity ?? 0.75, 0), 1),
    fadeStartZoom: config.fadeStartZoom ?? 0,
    fadeEndZoom: config.fadeEndZoom ?? 0,
    visible: config.visible ?? true,
    headers: config.headers,
  };
}

function formatTileUrl(template: string, z: number, x: number, y: number): string {
  return template.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
}

function makeTileCacheKey(overlayId: string, generation: number, z: number, x: number, y: number): string {
  return `${overlayId}#${generation}:${z}/${x}/${y}`;
}

/**
 * External `{z}/{x}/{y}` raster tile overlay renderer (RainViewer / NOAA MRMS
 * precipitation radar, CAMS AQI heatmap) rendered in `RenderLayer.appLayers`
 * using synced `endure-raster-overlay.wgsl`.
 */
export class EndureRasterOverlayRenderer {
  private readonly device: GPUDevice;
  private readonly context: TilePipelineContext;
  private readonly uniformLayout: GPUBindGroupLayout;
  private readonly textureLayout: GPUBindGroupLayout;
  private readonly sampler: GPUSampler;
  private pipeline: GPURenderPipeline | undefined;
  private prewarmPromise: Promise<void> | undefined;

  private readonly overlays = new Map<string, OverlayEntry>();
  private readonly tiles = new Map<string, CachedRasterTile>();
  private readonly inFlight = new Map<string, AbortController>();
  private readonly failedAt = new Map<string, number>();
  private nextGeneration = 1;
  private lruClock = 0;

  private readonly uniformStaging = new Float32Array(RASTER_UNIFORM_BYTES / 4);
  private vertexBuffer: GPUBuffer | null = null;
  private vertexCapacityBytes = 0;
  private indexBuffer: GPUBuffer | null = null;
  private indexCapacityBytes = 0;
  private preparedDraws: PreparedRasterDraw[] = [];
  private destroyed = false;

  constructor(
    context: TilePipelineContext,
    private readonly onTileReady: () => void,
  ) {
    this.context = context;
    this.device = context.device;

    this.uniformLayout = this.device.createBindGroupLayout({
      label: "endure raster overlay uniform",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { minBindingSize: RASTER_UNIFORM_BYTES },
        },
      ],
    });

    this.textureLayout = this.device.createBindGroupLayout({
      label: "endure raster overlay texture",
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "float", viewDimension: "2d" } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, sampler: { type: "filtering" } },
      ],
    });

    this.sampler = this.device.createSampler({
      label: "endure raster overlay sampler",
      minFilter: "linear",
      magFilter: "linear",
      mipmapFilter: "linear",
      addressModeU: "clamp-to-edge",
      addressModeV: "clamp-to-edge",
    });

    void this.prewarm();
  }

  get isPipelineReady(): boolean {
    return this.pipeline !== undefined;
  }

  prewarm(): Promise<void> {
    if (this.pipeline !== undefined) return Promise.resolve();
    if (this.prewarmPromise !== undefined) return this.prewarmPromise;
    const { device, colorFormat, depthStencilFormat, sampleCount } = this.context;
    const mod = device.createShaderModule({ label: "endure raster overlay", code: rasterOverlaySource });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.uniformLayout, this.textureLayout] });
    this.prewarmPromise = device
      .createRenderPipelineAsync({
        label: "endure raster overlay",
        layout,
        vertex: { module: mod, entryPoint: "vs_raster", buffers: [rasterVertexLayout] },
        fragment: { module: mod, entryPoint: "fs_raster", targets: [{ format: colorFormat, blend: alphaBlend }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
        depthStencil: { format: depthStencilFormat, depthWriteEnabled: false, depthCompare: "always", stencilWriteMask: 0 },
        multisample: { count: sampleCount },
      })
      .then((pipeline) => {
        if (this.destroyed) return;
        this.pipeline = pipeline;
        this.onTileReady();
      })
      .catch((error: unknown) => {
        if (!this.destroyed) {
          console.error(`ImmersiveMap Endure raster overlay pipeline could not compile: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    return this.prewarmPromise;
  }

  /** Reconciles renderer overlay state with the controller's persistent overlay configs. */
  syncConfigs(configs: ReadonlyMap<string, EndureRasterOverlayConfig>): void {
    // Remove deleted overlays
    for (const id of [...this.overlays.keys()]) {
      if (!configs.has(id)) {
        this.removeOverlay(id);
      }
    }
    // Upsert active overlays
    for (const cfg of configs.values()) {
      this.setOverlay(cfg);
    }
  }

  setOverlay(rawConfig: EndureRasterOverlayConfig): void {
    const config = resolveOverlayConfig(rawConfig);
    const existing = this.overlays.get(config.id);
    if (existing !== undefined) {
      if (existing.config.urlTemplate !== config.urlTemplate) {
        existing.urlGeneration = this.nextGeneration++;
        this.evictOverlayTiles(config.id);
      }
      existing.config = config;
      return;
    }

    const uniformBuffer = this.device.createBuffer({
      label: `endure raster uniform ${config.id}`,
      size: RASTER_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    const uniformGroup = this.device.createBindGroup({
      label: `endure raster uniform bg ${config.id}`,
      layout: this.uniformLayout,
      entries: [{ binding: 0, resource: { buffer: uniformBuffer } }],
    });
    this.overlays.set(config.id, {
      config,
      urlGeneration: this.nextGeneration++,
      uniformBuffer,
      uniformGroup,
    });
  }

  removeOverlay(id: string): boolean {
    const entry = this.overlays.get(id);
    if (entry === undefined) return false;
    this.overlays.delete(id);
    entry.uniformBuffer.destroy();
    this.evictOverlayTiles(id);
    return true;
  }

  /** Directly inserts a decoded bitmap into the LRU GPU cache (also usable by tests). */
  upsertTileBitmap(overlayId: string, z: number, x: number, y: number, bitmap: ImageBitmap): boolean {
    const entry = this.overlays.get(overlayId);
    if (entry === undefined) return false;
    const cacheKey = makeTileCacheKey(overlayId, entry.urlGeneration, z, x, y);
    this.uploadTileBitmap(cacheKey, bitmap);
    return true;
  }

  get hasContent(): boolean {
    return this.preparedDraws.length > 0;
  }

  getGpuBytes(): number {
    if (this.destroyed) return 0;
    let total = this.overlays.size * RASTER_UNIFORM_BYTES + this.vertexCapacityBytes + this.indexCapacityBytes;
    for (const tile of this.tiles.values()) total += tile.byteSize;
    return total;
  }

  getGpuResourceCounts(): { readonly bufferCount: number; readonly textureCount: number; readonly tileCount: number } {
    if (this.destroyed) return { bufferCount: 0, textureCount: 0, tileCount: 0 };
    const bufferCount = this.overlays.size + (this.vertexBuffer !== null ? 1 : 0) + (this.indexBuffer !== null ? 1 : 0);
    return { bufferCount, textureCount: this.tiles.size, tileCount: this.tiles.size };
  }

  update(
    gpuProjectionView: Mat4,
    planningZoom: number,
    visibleTiles: readonly EndureVisibleTileTarget[],
    projection: GeoScreenProjectionFrameConstants,
  ): void {
    this.preparedDraws = [];
    if (this.overlays.size === 0 || visibleTiles.length === 0) return;

    const nowMs = performance.now();
    const verts: number[] = [];
    const indices: number[] = [];

    for (const entry of this.overlays.values()) {
      const cfg = entry.config;
      if (!cfg.visible) continue;
      const effOpacity = computeRasterZoomOpacity(cfg.opacity, planningZoom, cfg.fadeStartZoom, cfg.fadeEndZoom);
      if (effOpacity <= 0.002) continue;

      let drewOverlayTile = false;
      const seen = new Set<string>();

      for (const target of visibleTiles) {
        const rawZ = Math.max(0, Math.floor(target.tile.z));
        let oz: number;
        let ox: number;
        let oy: number;
        if (rawZ > cfg.maxZoom) {
          const shift = rawZ - cfg.maxZoom;
          oz = cfg.maxZoom;
          ox = target.tile.x >>> shift;
          oy = target.tile.y >>> shift;
        } else if (rawZ < cfg.minZoom) {
          continue;
        } else {
          oz = rawZ;
          ox = target.tile.x;
          oy = target.tile.y;
        }
        const wrap = target.worldWrap ?? 0;
        const dedupKey = `${oz}/${ox}/${oy}/${wrap}`;
        if (seen.has(dedupKey)) continue;
        seen.add(dedupKey);

        const cacheKey = makeTileCacheKey(cfg.id, entry.urlGeneration, oz, ox, oy);
        const cached = this.tiles.get(cacheKey);
        if (cached !== undefined) {
          cached.lastUsed = ++this.lruClock;
          const firstIndex = indices.length;
          this.appendTileGeometry(oz, ox, oy, wrap, projection, verts, indices);
          const indexCount = indices.length - firstIndex;
          if (indexCount > 0) {
            this.preparedDraws.push({ overlayId: cfg.id, tileCacheKey: cacheKey, firstIndex, indexCount });
            drewOverlayTile = true;
          }
        } else if (
          cfg.urlTemplate.length > 0 &&
          !this.inFlight.has(cacheKey) &&
          this.inFlight.size < MAX_CONCURRENT_FETCHES
        ) {
          const failedAt = this.failedAt.get(cacheKey);
          if (failedAt === undefined || nowMs - failedAt >= FAILED_RETRY_COOLDOWN_MS) {
            this.startFetch(cfg, entry.urlGeneration, cacheKey, oz, ox, oy);
          }
        }
      }

      if (drewOverlayTile) {
        for (let i = 0; i < 16; i++) this.uniformStaging[i] = gpuProjectionView[i]!;
        this.uniformStaging[16] = effOpacity;
        this.uniformStaging[17] = 0;
        this.uniformStaging[18] = 0;
        this.uniformStaging[19] = 0;
        this.device.queue.writeBuffer(entry.uniformBuffer, 0, this.uniformStaging);
      }
    }

    if (this.preparedDraws.length === 0 || indices.length === 0) {
      this.preparedDraws = [];
      return;
    }

    const vertData = new Float32Array(verts);
    const idxData = new Uint32Array(indices);
    this.ensureGeometryBuffers(vertData.byteLength, idxData.byteLength);
    this.device.queue.writeBuffer(this.vertexBuffer!, 0, vertData);
    this.device.queue.writeBuffer(this.indexBuffer!, 0, idxData);
  }

  encode(pass: GPURenderPassEncoder): void {
    if (this.pipeline === undefined || this.preparedDraws.length === 0 || this.vertexBuffer === null || this.indexBuffer === null) return;
    pass.setPipeline(this.pipeline);
    pass.setVertexBuffer(0, this.vertexBuffer);
    pass.setIndexBuffer(this.indexBuffer, "uint32");
    let boundOverlay = "";
    for (const draw of this.preparedDraws) {
      const tile = this.tiles.get(draw.tileCacheKey);
      if (tile === undefined) continue;
      if (draw.overlayId !== boundOverlay) {
        const entry = this.overlays.get(draw.overlayId);
        if (entry === undefined) continue;
        pass.setBindGroup(0, entry.uniformGroup);
        boundOverlay = draw.overlayId;
      }
      pass.setBindGroup(1, tile.bindGroup);
      pass.drawIndexed(draw.indexCount, 1, draw.firstIndex, 0, 0);
    }
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const controller of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
    for (const tile of this.tiles.values()) tile.texture.destroy();
    this.tiles.clear();
    for (const entry of this.overlays.values()) entry.uniformBuffer.destroy();
    this.overlays.clear();
    this.failedAt.clear();
    this.vertexBuffer?.destroy();
    this.vertexBuffer = null;
    this.vertexCapacityBytes = 0;
    this.indexBuffer?.destroy();
    this.indexBuffer = null;
    this.indexCapacityBytes = 0;
    this.preparedDraws = [];
  }

  private appendTileGeometry(
    z: number,
    x: number,
    y: number,
    wrap: number,
    projection: GeoScreenProjectionFrameConstants,
    verts: number[],
    indices: number[],
  ): void {
    const baseVertex = verts.length / RASTER_VERTEX_FLOATS;
    if (projection.mode === "flat") {
      const [ox, oy, size] = flatTileOriginAndSize(z, x, y, projection.flatPan, projection.flatRenderMapSize, wrap);
      const x1 = ox + size;
      const y1 = oy + size;
      // Slippy tile v=0 is North (y1), v=1 is South (oy).
      verts.push(
        ox, oy, 0, 0, 1,
        x1, oy, 0, 1, 1,
        x1, y1, 0, 1, 0,
        ox, y1, 0, 0, 0,
      );
      indices.push(baseVertex, baseVertex + 1, baseVertex + 2, baseVertex, baseVertex + 2, baseVertex + 3);
      return;
    }

    // Spherical / unrolling globe: 8x8 curved mesh matching Core's raster_overlay.rs.
    const stride = SPHERE_SUBDIV + 1;
    for (let iy = 0; iy <= SPHERE_SUBDIV; iy++) {
      const v = iy / SPHERE_SUBDIV;
      for (let ix = 0; ix <= SPHERE_SUBDIV; ix++) {
        const u = ix / SPHERE_SUBDIV;
        const [lng, lat] = tileUvToGeo(z, x, y, u, v);
        const [wx, wy, wz] = geoToSurfaceWorld(lng, lat, projection);
        verts.push(wx, wy, wz, u, v);
      }
    }
    for (let iy = 0; iy < SPHERE_SUBDIV; iy++) {
      for (let ix = 0; ix < SPHERE_SUBDIV; ix++) {
        const i0 = baseVertex + iy * stride + ix;
        const i1 = i0 + 1;
        const i2 = i0 + stride;
        const i3 = i2 + 1;
        indices.push(i0, i2, i1, i1, i2, i3);
      }
    }
  }

  private startFetch(
    cfg: ResolvedRasterOverlayConfig,
    generation: number,
    cacheKey: string,
    z: number,
    x: number,
    y: number,
  ): void {
    const url = formatTileUrl(cfg.urlTemplate, z, x, y);
    const controller = new AbortController();
    this.inFlight.set(cacheKey, controller);

    void (async () => {
      try {
        const response = await fetch(url, {
          signal: controller.signal,
          ...(cfg.headers === undefined ? {} : { headers: cfg.headers }),
        });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        const blob = await response.blob();
        if (this.destroyed || controller.signal.aborted) return;
        const bitmap = await createImageBitmap(blob, { premultiplyAlpha: "none" });
        if (this.destroyed || controller.signal.aborted) {
          bitmap.close();
          return;
        }
        const current = this.overlays.get(cfg.id);
        if (current === undefined || current.urlGeneration !== generation) {
          bitmap.close();
          return;
        }
        this.failedAt.delete(cacheKey);
        this.uploadTileBitmap(cacheKey, bitmap);
        bitmap.close();
        this.onTileReady();
      } catch (err) {
        if (!this.destroyed && !controller.signal.aborted) {
          void err;
          this.failedAt.set(cacheKey, performance.now());
        }
      } finally {
        if (this.inFlight.get(cacheKey) === controller) {
          this.inFlight.delete(cacheKey);
        }
      }
    })();
  }

  private uploadTileBitmap(cacheKey: string, bitmap: ImageBitmap): void {
    const width = Math.max(1, bitmap.width);
    const height = Math.max(1, bitmap.height);
    const prev = this.tiles.get(cacheKey);
    if (prev !== undefined) {
      prev.texture.destroy();
      this.tiles.delete(cacheKey);
    }

    const texture = this.device.createTexture({
      label: `endure raster tile ${cacheKey}`,
      size: [width, height],
      format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    this.device.queue.copyExternalImageToTexture(
      { source: bitmap },
      { texture, premultipliedAlpha: false },
      [width, height],
    );
    const bindGroup = this.device.createBindGroup({
      label: `endure raster tile bg ${cacheKey}`,
      layout: this.textureLayout,
      entries: [
        { binding: 0, resource: texture.createView() },
        { binding: 1, resource: this.sampler },
      ],
    });
    this.tiles.set(cacheKey, {
      texture,
      bindGroup,
      byteSize: width * height * 4,
      lastUsed: ++this.lruClock,
    });
    this.evictLru();
  }

  private evictLru(): void {
    while (this.tiles.size > ENDURE_MAX_RASTER_LRU_TILES) {
      let oldestKey: string | null = null;
      let oldestTick = Infinity;
      for (const [key, tile] of this.tiles) {
        if (tile.lastUsed < oldestTick) {
          oldestTick = tile.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
      const tile = this.tiles.get(oldestKey);
      tile?.texture.destroy();
      this.tiles.delete(oldestKey);
    }
  }

  private evictOverlayTiles(overlayId: string): void {
    const prefix = `${overlayId}#`;
    for (const [key, controller] of this.inFlight) {
      if (key.startsWith(prefix)) {
        controller.abort();
        this.inFlight.delete(key);
      }
    }
    for (const [key, tile] of this.tiles) {
      if (key.startsWith(prefix)) {
        tile.texture.destroy();
        this.tiles.delete(key);
      }
    }
    for (const key of this.failedAt.keys()) {
      if (key.startsWith(prefix)) this.failedAt.delete(key);
    }
  }

  private ensureGeometryBuffers(vertexBytes: number, indexBytes: number): void {
    if (this.vertexBuffer === null || vertexBytes > this.vertexCapacityBytes) {
      this.vertexBuffer?.destroy();
      const cap = Math.max(4096, nextPow2(vertexBytes));
      this.vertexBuffer = this.device.createBuffer({
        label: "endure raster overlay vb",
        size: cap,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.vertexCapacityBytes = cap;
    }
    if (this.indexBuffer === null || indexBytes > this.indexCapacityBytes) {
      this.indexBuffer?.destroy();
      const cap = Math.max(1024, nextPow2(indexBytes));
      this.indexBuffer = this.device.createBuffer({
        label: "endure raster overlay ib",
        size: cap,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      this.indexCapacityBytes = cap;
    }
  }
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}
