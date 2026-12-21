// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import type { GeoScreenProjectionFrameConstants } from "../geo/geo-screen-projection-math.ts";
import type { Mat4 } from "../math/matrix.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import initLayerWasmModule, * as layerWasm from "../wasm/layer_wasm/layer_wasm.js";
import overlay2dSource from "./endure-2d-overlays.wgsl?raw";
import {
  geoToSurfaceWorld,
  pointToSegmentDistance2d,
  projectGeoToDevicePixels,
  worldUnitsPerCssPoint,
} from "./endure-2d-projection.ts";
import type { EndureVisibleTileTarget } from "./endure-raster-overlay.ts";
import type { EndureMvtRouteHit, EndureMvtRouteOverlayConfig } from "./endure-types.ts";

/** Maximum resident decoded MVT route tiles across overlays (LRU eviction). */
export const ENDURE_MAX_MVT_LRU_TILES = 128;

const OVERLAY_2D_UNIFORM_BYTES = 80;
const OVERLAY_2D_VERTEX_FLOATS = 9; // pos: vec3f, color: vec4f, edge: vec2f
const OVERLAY_2D_VERTEX_STRIDE = OVERLAY_2D_VERTEX_FLOATS * 4;
const FAILED_RETRY_COOLDOWN_MS = 15_000;
const MAX_CONCURRENT_FETCHES = 8;

const alphaBlend: GPUBlendState = {
  color: { operation: "add", srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
  alpha: { operation: "add", srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};

const overlay2dVertexLayout: GPUVertexBufferLayout = {
  arrayStride: OVERLAY_2D_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "float32x4" },
    { shaderLocation: 2, offset: 28, format: "float32x2" },
  ],
};

let layerWasmReadyPromise: Promise<void> | null = null;

/** Lazily initializes `layer-wasm` on the main thread when MVT route decoding is used. */
export function ensureLayerWasmReady(): Promise<void> {
  // Already initialized (e.g. via Vitest setup or previous call).
  try {
    if (layerWasm.wasmMemoryBytes() > 0) {
      return Promise.resolve();
    }
  } catch {
    // Not initialized yet.
  }
  layerWasmReadyPromise ??= initLayerWasmModule().then(() => undefined);
  return layerWasmReadyPromise;
}

/** One decoded route feature from an MVT tile. */
export interface DecodedMvtRouteFeature {
  readonly hit: EndureMvtRouteHit;
  /** Polyline parts, each a flat `[lng0, lat0, lng1, lat1, ...]` array in degrees. */
  readonly lines: readonly Float64Array[];
}

interface CachedMvtTile {
  readonly features: readonly DecodedMvtRouteFeature[];
  lastUsed: number;
}

interface ResolvedMvtOverlayConfig {
  readonly id: string;
  readonly urlTemplate: string;
  readonly sourceLayer: string;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly visible: boolean;
  readonly filterActivityTypes: readonly string[];
  readonly selectedRouteIds: ReadonlySet<string>;
  readonly headers: Readonly<Record<string, string>> | undefined;
}

interface OverlayEntry {
  config: ResolvedMvtOverlayConfig;
  generation: number;
  refreshRevision: number;
}

/** Maps `activity_type` to Endure's crisp route palette RGBA, matching `ImmersiveMapCore::route_activity_color`. */
export function routeActivityColor(activityType: string): readonly [number, number, number, number] {
  switch (activityType.toLowerCase()) {
    case "run":
    case "running":
    case "trail_run":
      return [0.98, 0.34, 0.14, 0.92];
    case "hike":
    case "hiking":
    case "trek":
      return [0.22, 0.72, 0.36, 0.92];
    case "bike":
    case "ride":
    case "cycling":
    case "mtb":
    case "gravel":
      return [0.14, 0.56, 0.96, 0.92];
    case "ski":
    case "skiing":
    case "backcountry_ski":
    case "nordic_ski":
      return [0.05, 0.76, 0.88, 0.92];
    case "walk":
    case "walking":
      return [0.64, 0.32, 0.88, 0.92];
    case "swim":
    case "paddle":
    case "kayak":
      return [0.08, 0.62, 0.82, 0.92];
    default:
      return [0.96, 0.45, 0.22, 0.9];
  }
}

function activityMatches(filter: readonly string[], activityType: string): boolean {
  if (filter.length === 0) return true;
  const lower = activityType.toLowerCase();
  for (let i = 0; i < filter.length; i++) {
    if (filter[i]!.toLowerCase() === lower) return true;
  }
  return false;
}

async function gunzipIfNeeded(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  if (typeof DecompressionStream === "undefined") {
    throw new Error("gzip-compressed MVT tile received without DecompressionStream support");
  }
  const stream = new Blob([bytes.buffer as ArrayBuffer]).stream().pipeThrough(new DecompressionStream("gzip"));
  const ab = await new Response(stream).arrayBuffer();
  return new Uint8Array(ab);
}

/**
 * Decodes raw MVT protobuf bytes synchronously using `layer-wasm`'s `decodeMvtRouteTile`
 * (`mvt::Tile::decode`). Caller must have ensured `layer-wasm` is initialized.
 */
export function decodeMvtRouteTileSync(
  pbfBytes: Uint8Array,
  sourceLayer: string,
  z: number,
  x: number,
  y: number,
): DecodedMvtRouteFeature[] {
  const decoded = layerWasm.decodeMvtRouteTile(pbfBytes, sourceLayer, z, x, y);
  try {
    if (!decoded.ok) {
      throw new Error(decoded.error || "MVT decode failed");
    }
    const coords = decoded.takeCoordinates();
    const lineEnds = decoded.takeLineEnds();
    const featureLineEnds = decoded.takeFeatureLineEnds();
    const metaJson = decoded.takeMetadataJson();
    const metas = JSON.parse(metaJson) as EndureMvtRouteHit[];

    const features: DecodedMvtRouteFeature[] = [];
    let lineStart = 0;
    let vertexStart = 0;

    for (let f = 0; f < featureLineEnds.length; f++) {
      const lineEnd = featureLineEnds[f]!;
      const lines: Float64Array[] = [];
      for (let l = lineStart; l < lineEnd; l++) {
        const vertexEnd = lineEnds[l]!;
        if (vertexEnd > vertexStart + 1) {
          lines.push(coords.slice(vertexStart * 2, vertexEnd * 2));
        }
        vertexStart = vertexEnd;
      }
      lineStart = lineEnd;
      const meta = metas[f];
      if (meta !== undefined && lines.length > 0) {
        features.push({ hit: meta, lines });
      }
    }
    return features;
  } finally {
    decoded.free();
  }
}

/** Decodes raw or gzip-compressed MVT bytes asynchronously (auto-initializing `layer-wasm`). */
export async function decodeMvtRouteTile(
  rawBytes: Uint8Array,
  sourceLayer: string,
  z: number,
  x: number,
  y: number,
): Promise<DecodedMvtRouteFeature[]> {
  await ensureLayerWasmReady();
  const bytes = await gunzipIfNeeded(rawBytes);
  return decodeMvtRouteTileSync(bytes, sourceLayer, z, x, y);
}

function resolveMvtConfig(raw: EndureMvtRouteOverlayConfig): ResolvedMvtOverlayConfig {
  const minZoom = Math.max(0, Math.min(22, Math.floor(raw.minZoom ?? 10)));
  const maxZoom = Math.max(minZoom, Math.min(22, Math.floor(raw.maxZoom ?? 16)));
  return {
    id: raw.id,
    urlTemplate: raw.urlTemplate,
    sourceLayer: raw.sourceLayer ?? "routes_mvt",
    minZoom,
    maxZoom,
    visible: raw.visible ?? true,
    filterActivityTypes: raw.filterActivityTypes ? [...raw.filterActivityTypes] : [],
    selectedRouteIds: new Set(raw.selectedRouteIds ?? []),
    headers: raw.headers,
  };
}

function formatTileUrl(template: string, z: number, x: number, y: number): string {
  return template.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y));
}

function makeTileCacheKey(overlayId: string, generation: number, z: number, x: number, y: number): string {
  return `${overlayId}#${generation}:${z}/${x}/${y}`;
}

/** Appends a mitered 2D polyline onto `verts`/`indices` matching `endure-2d-overlays.wgsl`. */
function pushMiteredPolyline(
  lineLngLat: Float64Array,
  widthWorld: number,
  color: readonly [number, number, number, number],
  feather: number,
  projection: GeoScreenProjectionFrameConstants,
  verts: number[],
  indices: number[],
): void {
  const n = lineLngLat.length >> 1;
  if (n < 2 || color[3] <= 0.002 || widthWorld <= 1e-12) return;
  const hw = widthWorld * 0.5;
  const worldPts: [number, number, number][] = new Array(n);
  for (let i = 0; i < n; i++) {
    worldPts[i] = geoToSurfaceWorld(lineLngLat[i * 2]!, lineLngLat[i * 2 + 1]!, projection);
  }

  const baseVertex = verts.length / OVERLAY_2D_VERTEX_FLOATS;
  const [cr, cg, cb, ca] = color;

  for (let i = 0; i < n; i++) {
    const p = worldPts[i]!;
    let ax = 0;
    let ay = 0;
    let hasPrev = false;
    if (i > 0) {
      const dx = p[0] - worldPts[i - 1]![0];
      const dy = p[1] - worldPts[i - 1]![1];
      const l = Math.hypot(dx, dy);
      if (l > 1e-12) {
        ax = dx / l;
        ay = dy / l;
        hasPrev = true;
      }
    }
    let bx = 0;
    let by = 0;
    let hasNext = false;
    if (i + 1 < n) {
      const dx = worldPts[i + 1]![0] - p[0];
      const dy = worldPts[i + 1]![1] - p[1];
      const l = Math.hypot(dx, dy);
      if (l > 1e-12) {
        bx = dx / l;
        by = dy / l;
        hasNext = true;
      }
    }

    let mx = hw;
    let my = 0;
    if (hasPrev && hasNext) {
      const n0x = -ay;
      const n0y = ax;
      const n1x = -by;
      const n1y = bx;
      const sx = n0x + n1x;
      const sy = n0y + n1y;
      const sl = Math.hypot(sx, sy);
      if (sl > 1e-6) {
        const ux = sx / sl;
        const uy = sy / sl;
        const dot = Math.max(ux * n0x + uy * n0y, 0.35);
        const scale = Math.min(1 / dot, 2.2);
        mx = ux * hw * scale;
        my = uy * hw * scale;
      } else {
        mx = n0x * hw;
        my = n0y * hw;
      }
    } else if (hasPrev) {
      mx = -ay * hw;
      my = ax * hw;
    } else if (hasNext) {
      mx = -by * hw;
      my = bx * hw;
    }

    verts.push(p[0] + mx, p[1] + my, p[2], cr, cg, cb, ca, -1, feather);
    verts.push(p[0] - mx, p[1] - my, p[2], cr, cg, cb, ca, 1, feather);

    if (i + 1 < n) {
      const v0 = baseVertex + i * 2;
      indices.push(v0, v0 + 1, v0 + 2, v0 + 1, v0 + 3, v0 + 2);
    }
  }
}

/**
 * Secondary MVT route vector tile overlay renderer (e.g. `endure-martin` z10–16):
 * fetches tiles, decodes at native WASM speed via `layer-wasm` (`mvt::Tile::decode`),
 * filters by `activity_type`, draws colored routes + white `routes-selected` glow
 * underlay via synced `endure-2d-overlays.wgsl`, and performs deduplicated screen-space
 * route hit-testing for click and desktop hover.
 */
export class EndureMvtRouteOverlayRenderer {
  private readonly device: GPUDevice;
  private readonly context: TilePipelineContext;
  private readonly uniformLayout: GPUBindGroupLayout;
  private readonly uniformBuffer: GPUBuffer;
  private readonly uniformGroup: GPUBindGroup;
  private readonly uniformStaging = new Float32Array(OVERLAY_2D_UNIFORM_BYTES / 4);
  private pipeline: GPURenderPipeline | undefined;
  private prewarmPromise: Promise<void> | undefined;

  private readonly overlays = new Map<string, OverlayEntry>();
  private readonly tiles = new Map<string, CachedMvtTile>();
  private readonly inFlight = new Map<string, AbortController>();
  private readonly failedAt = new Map<string, number>();
  private nextGeneration = 1;
  private lruClock = 0;
  private geometryRevision = 0;
  private lastGeometryKey = "";

  private visibleEntries: { readonly overlayId: string; readonly cacheKey: string }[] = [];
  private lastProjection: GeoScreenProjectionFrameConstants | null = null;
  private lastPixelsPerPoint = 1;

  private vertexBuffer: GPUBuffer | null = null;
  private vertexCapacityBytes = 0;
  private indexBuffer: GPUBuffer | null = null;
  private indexCapacityBytes = 0;
  private indexCount = 0;
  private destroyed = false;

  constructor(
    context: TilePipelineContext,
    private readonly onTileReady: () => void,
  ) {
    this.context = context;
    this.device = context.device;

    this.uniformLayout = this.device.createBindGroupLayout({
      label: "endure mvt routes uniform",
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
          buffer: { minBindingSize: OVERLAY_2D_UNIFORM_BYTES },
        },
      ],
    });

    this.uniformBuffer = this.device.createBuffer({
      label: "endure mvt routes uniform",
      size: OVERLAY_2D_UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this.uniformGroup = this.device.createBindGroup({
      label: "endure mvt routes uniform bg",
      layout: this.uniformLayout,
      entries: [{ binding: 0, resource: { buffer: this.uniformBuffer } }],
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
    const mod = device.createShaderModule({ label: "endure 2d overlays", code: overlay2dSource });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.uniformLayout] });
    this.prewarmPromise = device
      .createRenderPipelineAsync({
        label: "endure mvt routes",
        layout,
        vertex: { module: mod, entryPoint: "vs_overlay_2d", buffers: [overlay2dVertexLayout] },
        fragment: { module: mod, entryPoint: "fs_overlay_2d", targets: [{ format: colorFormat, blend: alphaBlend }] },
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
          console.error(`ImmersiveMap Endure MVT routes pipeline could not compile: ${error instanceof Error ? error.message : String(error)}`);
        }
      });
    return this.prewarmPromise;
  }

  /** Reconciles renderer state with the controller's stored MVT overlays & refresh revisions. */
  syncConfigs(
    configs: ReadonlyMap<string, { readonly config: EndureMvtRouteOverlayConfig; readonly refreshRevision: number }>,
  ): void {
    for (const id of [...this.overlays.keys()]) {
      if (!configs.has(id)) this.removeOverlay(id);
    }
    for (const stored of configs.values()) {
      this.setOverlay(stored.config, stored.refreshRevision);
    }
  }

  setOverlay(rawConfig: EndureMvtRouteOverlayConfig, refreshRevision = 0): void {
    const config = resolveMvtConfig(rawConfig);
    const existing = this.overlays.get(config.id);
    if (existing !== undefined) {
      const sourceChanged =
        existing.config.urlTemplate !== config.urlTemplate ||
        existing.config.sourceLayer !== config.sourceLayer ||
        existing.refreshRevision !== refreshRevision;
      if (sourceChanged) {
        existing.generation = this.nextGeneration++;
        existing.refreshRevision = refreshRevision;
        this.evictOverlayTiles(config.id);
      }
      if (
        sourceChanged ||
        existing.config.visible !== config.visible ||
        existing.config.minZoom !== config.minZoom ||
        existing.config.maxZoom !== config.maxZoom ||
        !stringArraysEqual(existing.config.filterActivityTypes, config.filterActivityTypes) ||
        !stringSetsEqual(existing.config.selectedRouteIds, config.selectedRouteIds)
      ) {
        this.geometryRevision += 1;
      }
      existing.config = config;
      return;
    }

    this.overlays.set(config.id, {
      config,
      generation: this.nextGeneration++,
      refreshRevision,
    });
    this.geometryRevision += 1;
  }

  refreshOverlay(id: string): boolean {
    const entry = this.overlays.get(id);
    if (entry === undefined) return false;
    entry.generation = this.nextGeneration++;
    this.evictOverlayTiles(id);
    this.geometryRevision += 1;
    return true;
  }

  removeOverlay(id: string): boolean {
    if (!this.overlays.delete(id)) return false;
    this.evictOverlayTiles(id);
    this.geometryRevision += 1;
    return true;
  }

  /** Injects decoded features or raw PBF bytes directly into the cache (for tests / offline caches). */
  upsertTileBytesSync(overlayId: string, z: number, x: number, y: number, pbfBytes: Uint8Array): number {
    const entry = this.overlays.get(overlayId);
    if (entry === undefined) return 0;
    const features = decodeMvtRouteTileSync(pbfBytes, entry.config.sourceLayer, z, x, y);
    const cacheKey = makeTileCacheKey(overlayId, entry.generation, z, x, y);
    this.tiles.set(cacheKey, { features, lastUsed: ++this.lruClock });
    this.evictLru();
    this.geometryRevision += 1;
    return features.length;
  }

  get hasContent(): boolean {
    return this.indexCount > 0;
  }

  getGpuBytes(): number {
    if (this.destroyed) return 0;
    return OVERLAY_2D_UNIFORM_BYTES + this.vertexCapacityBytes + this.indexCapacityBytes;
  }

  getGpuResourceCounts(): { readonly bufferCount: number; readonly textureCount: number } {
    if (this.destroyed) return { bufferCount: 0, textureCount: 0 };
    const bufferCount = 1 + (this.vertexBuffer !== null ? 1 : 0) + (this.indexBuffer !== null ? 1 : 0);
    return { bufferCount, textureCount: 0 };
  }

  /**
   * Screen-space (CSS pixels, top-left origin) hit-test across visible filtered MVT routes
   * within `radiusPx` (default 22px = 44x44px hit box), deduplicated by route ID and sorted nearest-first.
   */
  pickRoutes(screenX: number, screenY: number, radiusPx = 22): EndureMvtRouteHit[] {
    const projection = this.lastProjection;
    if (projection === null || this.visibleEntries.length === 0) return [];
    const ppp = Math.max(this.lastPixelsPerPoint, 0.5);
    const px = screenX * ppp;
    const py = screenY * ppp;
    const threshDevPx = Math.max(radiusPx, 1) * ppp;

    return pickMvtRoutesFromFeatures(
      this.visibleEntries,
      this.overlays,
      this.tiles,
      px,
      py,
      threshDevPx,
      projection,
    );
  }

  update(
    gpuProjectionView: Mat4,
    planningZoom: number,
    centerMercatorY: number,
    pixelsPerPoint: number,
    visibleTiles: readonly EndureVisibleTileTarget[],
    projection: GeoScreenProjectionFrameConstants,
  ): void {
    this.lastProjection = projection;
    this.lastPixelsPerPoint = pixelsPerPoint;
    this.visibleEntries = [];

    if (this.overlays.size === 0 || visibleTiles.length === 0) {
      this.indexCount = 0;
      this.lastGeometryKey = "";
      return;
    }

    const nowMs = performance.now();

    for (const entry of this.overlays.values()) {
      const cfg = entry.config;
      if (!cfg.visible) continue;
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
        const dedup = `${oz}/${ox}/${oy}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);

        const cacheKey = makeTileCacheKey(cfg.id, entry.generation, oz, ox, oy);
        const cached = this.tiles.get(cacheKey);
        if (cached !== undefined) {
          cached.lastUsed = ++this.lruClock;
          this.visibleEntries.push({ overlayId: cfg.id, cacheKey });
        } else if (
          cfg.urlTemplate.length > 0 &&
          !this.inFlight.has(cacheKey) &&
          this.inFlight.size < MAX_CONCURRENT_FETCHES
        ) {
          const failedAt = this.failedAt.get(cacheKey);
          if (failedAt === undefined || nowMs - failedAt >= FAILED_RETRY_COOLDOWN_MS) {
            this.startFetch(cfg, entry.generation, cacheKey, oz, ox, oy);
          }
        }
      }
    }

    if (this.visibleEntries.length === 0) {
      this.indexCount = 0;
      this.lastGeometryKey = "";
      return;
    }

    const visibleSig = this.visibleEntries.map((item) => item.cacheKey).join("|");
    const surfaceSig =
      projection.mode === "flat"
        ? `f:${projection.flatPan[0].toFixed(9)},${projection.flatPan[1].toFixed(9)},${projection.flatRenderMapSize.toFixed(6)}`
        : `g:${projection.globe.panX.toFixed(7)},${projection.globe.panY.toFixed(7)},${projection.globe.transition.toFixed(5)},${projection.globe.radius.toFixed(4)}`;
    const geomKey = `${this.geometryRevision}#${planningZoom.toFixed(4)}#${centerMercatorY.toFixed(6)}#${surfaceSig}#${visibleSig}`;

    if (geomKey === this.lastGeometryKey) {
      if (this.indexCount > 0) {
        for (let i = 0; i < 16; i++) this.uniformStaging[i] = gpuProjectionView[i]!;
        this.uniformStaging[16] = 0;
        this.uniformStaging[17] = 1;
        this.uniformStaging[18] = 0;
        this.uniformStaging[19] = 0;
        this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformStaging);
      }
      return;
    }

    this.lastGeometryKey = geomKey;
    this.indexCount = 0;

    const wupp = worldUnitsPerCssPoint(planningZoom, centerMercatorY, projection);
    const normalWidthW = 3.5 * wupp;
    const selectedGlowW = 11.0 * wupp;
    const selectedCasingW = 7.0 * wupp;
    const selectedCoreW = 4.8 * wupp;

    const verts: number[] = [];
    const indices: number[] = [];

    // Pass 1: white `routes-selected` glow underlay (soft outer halo + crisp white casing)
    for (const item of this.visibleEntries) {
      const entry = this.overlays.get(item.overlayId);
      const tile = this.tiles.get(item.cacheKey);
      if (entry === undefined || tile === undefined || entry.config.selectedRouteIds.size === 0) continue;
      for (const feat of tile.features) {
        if (!activityMatches(entry.config.filterActivityTypes, feat.hit.activityType)) continue;
        if (!entry.config.selectedRouteIds.has(feat.hit.id)) continue;
        for (const line of feat.lines) {
          pushMiteredPolyline(line, selectedGlowW, [1, 1, 1, 0.42], 0.75, projection, verts, indices);
          pushMiteredPolyline(line, selectedCasingW, [1, 1, 1, 0.96], 0.25, projection, verts, indices);
        }
      }
    }

    // Pass 2: colored route polylines
    for (const item of this.visibleEntries) {
      const entry = this.overlays.get(item.overlayId);
      const tile = this.tiles.get(item.cacheKey);
      if (entry === undefined || tile === undefined) continue;
      for (const feat of tile.features) {
        if (!activityMatches(entry.config.filterActivityTypes, feat.hit.activityType)) continue;
        const isSelected = entry.config.selectedRouteIds.has(feat.hit.id);
        const color = routeActivityColor(feat.hit.activityType);
        const width = isSelected ? selectedCoreW : normalWidthW;
        for (const line of feat.lines) {
          pushMiteredPolyline(line, width, color, 0.25, projection, verts, indices);
        }
      }
    }

    if (indices.length === 0) return;

    for (let i = 0; i < 16; i++) this.uniformStaging[i] = gpuProjectionView[i]!;
    this.uniformStaging[16] = 0; // depthBias
    this.uniformStaging[17] = 1; // globalOpacity
    this.uniformStaging[18] = 0;
    this.uniformStaging[19] = 0;
    this.device.queue.writeBuffer(this.uniformBuffer, 0, this.uniformStaging);

    const vertData = new Float32Array(verts);
    const idxData = new Uint32Array(indices);
    this.ensureGeometryBuffers(vertData.byteLength, idxData.byteLength);
    this.device.queue.writeBuffer(this.vertexBuffer!, 0, vertData);
    this.device.queue.writeBuffer(this.indexBuffer!, 0, idxData);
    this.indexCount = idxData.length;
  }

  encode(pass: GPURenderPassEncoder): void {
    if (this.pipeline === undefined || this.indexCount === 0 || this.vertexBuffer === null || this.indexBuffer === null) return;
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.uniformGroup);
    pass.setVertexBuffer(0, this.vertexBuffer);
    pass.setIndexBuffer(this.indexBuffer, "uint32");
    pass.drawIndexed(this.indexCount, 1, 0, 0, 0);
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const controller of this.inFlight.values()) controller.abort();
    this.inFlight.clear();
    this.tiles.clear();
    this.overlays.clear();
    this.failedAt.clear();
    this.visibleEntries = [];
    this.lastProjection = null;
    this.uniformBuffer.destroy();
    this.vertexBuffer?.destroy();
    this.vertexBuffer = null;
    this.vertexCapacityBytes = 0;
    this.indexBuffer?.destroy();
    this.indexBuffer = null;
    this.indexCapacityBytes = 0;
    this.indexCount = 0;
    this.lastGeometryKey = "";
  }

  private startFetch(
    cfg: ResolvedMvtOverlayConfig,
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
        if (response.status === 204 || response.status === 404) {
          // Empty tile: cache as empty so we don't spin fetching it every frame.
          if (this.destroyed || controller.signal.aborted) return;
          const current = this.overlays.get(cfg.id);
          if (current !== undefined && current.generation === generation) {
            this.tiles.set(cacheKey, { features: [], lastUsed: ++this.lruClock });
            this.evictLru();
          }
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (this.destroyed || controller.signal.aborted) return;
        const features = await decodeMvtRouteTile(bytes, cfg.sourceLayer, z, x, y);
        if (this.destroyed || controller.signal.aborted) return;
        const current = this.overlays.get(cfg.id);
        if (current === undefined || current.generation !== generation) return;
        this.failedAt.delete(cacheKey);
        this.tiles.set(cacheKey, { features, lastUsed: ++this.lruClock });
        this.evictLru();
        this.geometryRevision += 1;
        this.onTileReady();
      } catch {
        if (!this.destroyed && !controller.signal.aborted) {
          this.failedAt.set(cacheKey, performance.now());
        }
      } finally {
        if (this.inFlight.get(cacheKey) === controller) {
          this.inFlight.delete(cacheKey);
        }
      }
    })();
  }

  private evictLru(): void {
    while (this.tiles.size > ENDURE_MAX_MVT_LRU_TILES) {
      let oldestKey: string | null = null;
      let oldestTick = Infinity;
      for (const [key, tile] of this.tiles) {
        if (tile.lastUsed < oldestTick) {
          oldestTick = tile.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === null) break;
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
    for (const key of this.tiles.keys()) {
      if (key.startsWith(prefix)) this.tiles.delete(key);
    }
    for (const key of this.failedAt.keys()) {
      if (key.startsWith(prefix)) this.failedAt.delete(key);
    }
  }

  private ensureGeometryBuffers(vertexBytes: number, indexBytes: number): void {
    if (this.vertexBuffer === null || vertexBytes > this.vertexCapacityBytes) {
      this.vertexBuffer?.destroy();
      const cap = Math.max(8192, nextPow2(vertexBytes));
      this.vertexBuffer = this.device.createBuffer({
        label: "endure mvt routes vb",
        size: cap,
        usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
      });
      this.vertexCapacityBytes = cap;
    }
    if (this.indexBuffer === null || indexBytes > this.indexCapacityBytes) {
      this.indexBuffer?.destroy();
      const cap = Math.max(2048, nextPow2(indexBytes));
      this.indexBuffer = this.device.createBuffer({
        label: "endure mvt routes ib",
        size: cap,
        usage: GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST,
      });
      this.indexCapacityBytes = cap;
    }
  }
}

/** Pure helper shared by `EndureMvtRouteOverlayRenderer.pickRoutes` and unit tests. */
export function pickMvtRoutesFromFeatures(
  visibleEntries: readonly { readonly overlayId: string; readonly cacheKey: string }[],
  overlays: ReadonlyMap<string, { readonly config: Pick<ResolvedMvtOverlayConfig, "visible" | "filterActivityTypes"> }>,
  tiles: ReadonlyMap<string, { readonly features: readonly DecodedMvtRouteFeature[] }>,
  pxDev: number,
  pyDev: number,
  threshDevPx: number,
  projection: GeoScreenProjectionFrameConstants,
): EndureMvtRouteHit[] {
  const bestById = new Map<string, { dist: number; hit: EndureMvtRouteHit }>();

  for (const item of visibleEntries) {
    const entry = overlays.get(item.overlayId);
    if (entry === undefined || !entry.config.visible) continue;
    const tile = tiles.get(item.cacheKey);
    if (tile === undefined) continue;

    for (const feat of tile.features) {
      if (!activityMatches(entry.config.filterActivityTypes, feat.hit.activityType)) continue;
      let minDist = Infinity;
      for (const line of feat.lines) {
        const count = line.length >> 1;
        let prev: [number, number] | null = null;
        for (let i = 0; i < count; i++) {
          const cur = projectGeoToDevicePixels(line[i * 2]!, line[i * 2 + 1]!, projection);
          if (prev !== null && cur !== null) {
            const d = pointToSegmentDistance2d(pxDev, pyDev, prev[0], prev[1], cur[0], cur[1]);
            if (d < minDist) minDist = d;
          }
          prev = cur;
        }
      }

      if (minDist <= threshDevPx) {
        const dedupKey = feat.hit.id || `${feat.hit.username}:${feat.hit.activityType}:${feat.hit.createdAt}`;
        const prev = bestById.get(dedupKey);
        if (prev === undefined || minDist < prev.dist) {
          bestById.set(dedupKey, { dist: minDist, hit: feat.hit });
        }
      }
    }
  }

  return [...bestById.values()].sort((a, b) => a.dist - b.dist).map((x) => x.hit);
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function stringSetsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function nextPow2(n: number): number {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}
