// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

/** Accepted texture inputs for Endure building palettes, facade atlases, and instanced kit/prop assets. */
export type EndureTextureSource =
  | ImageBitmap
  | HTMLCanvasElement
  | {
      readonly rgba: Uint8Array;
      readonly width: number;
      readonly height: number;
    }
  | {
      /** Raw PNG bytes decoded byte-exact to unpremultiplied RGBA8 via `model_wasm` (preserving exact alpha glass mask). */
      readonly png: Uint8Array;
    };

/** Screen-space dithered cutout around the user's avatar so foreground buildings/props never occlude them. */
export interface EndureAvatarCutout {
  /** Screen X in device pixels. */
  readonly screenX: number;
  /** Screen Y in device pixels. */
  readonly screenY: number;
  /** NDC depth threshold in `[0, 1]`. Fragments closer than this depth are Bayer-dithered out. */
  readonly ndcDepth: number;
  /** Cutout disk radius in device pixels (`0` disables). */
  readonly radiusPx: number;
}

/**
 * Environment parameters driving the shared 160-byte `EndureEnvironmentUniform`
 * and synced into the engine's live `SceneSettings` (sun light, fog/haze,
 * sky/horizon, stars).
 */
export interface EndureEnvironmentConfig {
  /** Compass sun direction in map Z-up (`+X` east, `+Y` north, `+Z` up). Overrides `sunAzimuthDeg`/`sunAltitudeDeg` when set. */
  readonly sunDirection?: readonly [number, number, number];
  /** Compass sun azimuth in degrees clockwise from north (used when `sunDirection` is omitted). */
  readonly sunAzimuthDeg?: number;
  /** Sun elevation angle above the horizon in degrees (used when `sunDirection` is omitted). */
  readonly sunAltitudeDeg?: number;
  /** Directional sun RGB colour in `[0, 1]`. */
  readonly sunColor?: readonly [number, number, number];
  /** Directional sun intensity multiplier (default `1.0`). */
  readonly sunIntensity?: number;
  /** Ambient hemisphere RGB colour in `[0, 1]`. */
  readonly ambientColor?: readonly [number, number, number];
  /** Ambient hemisphere intensity multiplier (default `1.0`). */
  readonly ambientIntensity?: number;
  /** Night blend factor in `[0, 1]`. */
  readonly night?: number;
  /** Golden-hour / dusk blend factor in `[0, 1]`. */
  readonly dusk?: number;
  /** Local solar hour in `[0, 24)` for deterministic facade window thinning. */
  readonly localHour?: number;
  /** Distance haze / fog RGB colour in `[0, 1]`. */
  readonly fogColor?: readonly [number, number, number];
  /** Fog near distance in metres. */
  readonly fogNearMeters?: number;
  /** Fog far distance in metres. */
  readonly fogFarMeters?: number;
  /** Optional flat-map sky colour synced into `FogSettings.skyColor`. */
  readonly skyColor?: readonly [number, number, number];
  /** Optional flat-map horizon colour synced into `FogSettings.horizonColor`. */
  readonly horizonColor?: readonly [number, number, number];
  /** Snow blanket coverage in `[0, 1]`. */
  readonly snowDepth?: number;
  /** Surface wetness in `[0, 1]`. */
  readonly wetness?: number;
  /** Emissive bloom strength (`0` disables post-process bloom pass). */
  readonly bloomStrength?: number;
  /** Bloom bright-pass luminance threshold (default `0.78`). */
  readonly bloomThreshold?: number;
  /** Depth-based SSAO strength (`0` disables SSAO pass). */
  readonly ssaoStrength?: number;
  /** SSAO Vogel-disk radius in pixels (default `12`). */
  readonly ssaoRadiusPx?: number;
  /** Instantaneous lightning flash intensity in `[0, 1]`. */
  readonly lightningFlash?: number;
  /** Screen-space Bayer avatar cutout, or `null` to disable. */
  readonly avatarCutout?: EndureAvatarCutout | null;
  /** Lake / inland ice cover in `[0, 1]`. */
  readonly iceCover?: number;
  /** River ice cover in `[0, 1]`. */
  readonly riverIceCover?: number;
  /** Sea / ocean ice cover in `[0, 1]`. */
  readonly seaIceCover?: number;
  /** Ice thickness in metres (default `0.25`). */
  readonly iceThickness?: number;
  /** Wind speed in m/s. */
  readonly windSpeed?: number;
  /** Compass wind direction in degrees (direction wind blows towards). */
  readonly windDirectionDeg?: number;
  /** Explicit 2D wind velocity vector `(vx, vy)` in m/s; overrides `windSpeed`/`windDirectionDeg` when set. */
  readonly windVec?: readonly [number, number];
  /** Ocean swell height in metres. */
  readonly swellHeight?: number;
  /** Rain intensity in `[0, 1]`. */
  readonly rainIntensity?: number;
  /** Cloud cover in `[0, 1]`. */
  readonly cloudCover?: number;
  /** Whether to sync sun direction, fog/haze, sky/horizon, and stars into the engine's live `SceneSettings` (default `true`). */
  readonly syncEngineLighting?: boolean;
}

/** Local AABB span inside a procedural building tile for CPU ray-picking and tap highlight. */
export interface EndureBuildingPickSpan {
  readonly seed: number;
  readonly osmId?: number;
  readonly name?: string;
  readonly kind?: string;
  /** Tile-local Z-up metre bounds. */
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  readonly centerLng?: number;
  readonly centerLat?: number;
  readonly heightMeters?: number;
}

/** Input payload for `map.endure.upsertProceduralBuildingTile(...)`. */
export interface EndureProceduralBuildingTileInput {
  readonly key: string;
  readonly z: number;
  readonly x: number;
  readonly y: number;
  readonly tileLat: number;
  readonly tileLng: number;
  /** Interleaved 14-float (56-byte) vertices matching `BuildingVertexIn` in `endure-buildings.wgsl`. */
  readonly vertices: Float32Array;
  readonly opaqueIndices: Uint32Array;
  readonly contactIndices: Uint32Array;
  readonly buildingSpans?: readonly EndureBuildingPickSpan[];
  /**
   * Per-building footprint anchors in tile-local ground-relative metres, 6 floats per building:
   * `[centroidEastM, centroidNorthM, minEastM, minNorthM, maxEastM, maxNorthM]`,
   * indexed by each vertex's `seed_facade.w` ordinal for GPU `EndureReliefLifts`.
   */
  readonly buildingAnchors?: Float32Array;
  /** Optional GPU memory budget in bytes for LRU eviction of oldest off-screen procedural building tiles. */
  readonly byteBudgetBytes?: number;
}

/** Input payload for `map.endure.upsertGroundWaterTile(...)`. */
export interface EndureGroundWaterTileInput {
  readonly key: string;
  readonly z?: number;
  readonly x?: number;
  readonly y?: number;
  readonly tileLat: number;
  readonly tileLng: number;
  /** Interleaved 10-float (40-byte) vertices matching `WaterVertexIn` in `endure-water.wgsl`. */
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly bodyTypes?: readonly string[];
}

/** Mesh registered once via `map.endure.registerInstancedAsset(...)` for instanced kits, trees, props, and landmarks. */
export interface EndureInstancedAssetMesh {
  /** Interleaved 9-float (36-byte) vertices matching `KitVertexIn` in `endure-kits.wgsl`. */
  readonly vertices: Float32Array;
  readonly indices: Uint32Array;
  readonly texture?: EndureTextureSource;
  /** Optional override for bounding sphere radius in local metres (auto-computed from vertices when omitted). */
  readonly boundingRadiusMeters?: number;
  /** Optional default max culling distance in metres. */
  readonly maxDrawDistanceMeters?: number;
}

/** Distance culling category for an instanced prop/tree/kit/landmark. */
export type EndureInstanceCategory = "prop" | "tree" | "kit" | "landmark";

/** Per-instance placement input passed to `map.endure.setInstancedBatch(...)`. */
export interface EndureInstanceInput {
  readonly id?: string | number;
  readonly lng: number;
  readonly lat: number;
  /** Altitude above terrain/ground in metres (default `0`, or sea-level elevation when `relativeToGround` is false). */
  readonly altitudeMeters?: number;
  /** When `true`, grounds the instance on the active covering `placement.displacement` terrain and adds `altitudeMeters ?? 0` in local metres. */
  readonly relativeToGround?: boolean;
  /** When `true`, clamps sampled terrain height to `>= 0` (sea level) before applying relief lift. */
  readonly clampSeaLevel?: boolean;
  /** Heading/yaw clockwise from north in degrees (default `0`). */
  readonly yawDeg?: number;
  /** Pitch in degrees (default `0`). */
  readonly pitchDeg?: number;
  /** Roll in degrees (default `0`). */
  readonly rollDeg?: number;
  /** Uniform or per-axis `[sx, sy, sz]` scale (default `1`). Negative axes auto-set the mirrored normal flag. */
  readonly scale?: number | readonly [number, number, number];
  /** RGB tint multiplier (default `[1, 1, 1]`). */
  readonly tint?: readonly [number, number, number];
  /** Bit 0: night emissive glow when `uNight > 0.5`. */
  readonly nightLit?: boolean;
  /** Bit 1: landmark uplighting & 4500m culling range. */
  readonly landmark?: boolean;
  /** Bit 2: flips normal determinant sign for mirrored geometry. */
  readonly mirrored?: boolean;
  /** Bit 3: applies selection highlight tint. */
  readonly highlighted?: boolean;
  /** Bit 4: enables vertex wind sway in `endure-kits.wgsl`. */
  readonly windEnabled?: boolean;
  /** Whether this instance casts into the shadow map (default `true`). */
  readonly castsShadow?: boolean;
  /** Culling tier: `"prop"` (450m), `"tree"`/`"kit"` (600m), `"landmark"` (4500m). */
  readonly category?: EndureInstanceCategory;
  /** Explicit max draw distance in metres, overriding category default. */
  readonly maxDistanceMeters?: number;
  /** Optional pick / culling radius override in metres. */
  readonly radiusMeters?: number;
}

/** Precipitation species supported by `endure-weather.wgsl`. */
export type EndureWeatherSpecies = "none" | "rain" | "snow" | "hail" | "sleet" | "dust" | "smoke";

/** One branching lightning bolt defined by geographic polyline segments `[lng, lat, altitudeMeters]`. */
export interface EndureLightningBolt {
  readonly segments: readonly {
    readonly from: readonly [number, number, number];
    readonly to: readonly [number, number, number];
    readonly intensity?: number;
  }[];
}

/** Volumetric weather configuration for `map.endure.setWeather(...)`. */
export interface EndureWeatherConfig {
  readonly species?: EndureWeatherSpecies;
  /** Precipitation intensity in `[0, 1]`. */
  readonly intensity?: number;
  /** Hemisphere cloud strata coverage in `[0, 1]`. */
  readonly cloudCover?: number;
  /** Cloud dome altitude / radius in metres (default `2200`). */
  readonly cloudAltitudeMeters?: number;
  /** Wind speed in m/s (synced into `EndureEnvironmentUniform` when set). */
  readonly windSpeed?: number;
  /** Wind direction in degrees (synced into `EndureEnvironmentUniform` when set). */
  readonly windDirectionDeg?: number;
  /** Active lightning flash intensity in `[0, 1]`. */
  readonly lightningFlash?: number;
  /** Branching lightning bolts rendered with additive blending (`#dbeafe`). */
  readonly lightningBolts?: readonly EndureLightningBolt[];
  /** Number of GPU precipitation quads (default `3600`, clamped to `0..7200`). */
  readonly particleCount?: number;
}

/** One geographic vertex of a terrain-draped 3D route ribbon. */
export interface EndureDrapedRoutePoint {
  readonly lng: number;
  readonly lat: number;
  /** Extra height above sampled terrain in metres. */
  readonly altitudeOffsetMeters?: number;
  /** Optional per-point RGBA colour override. */
  readonly color?: readonly [number, number, number, number];
}

/** Terrain-draped 3D mitered route ribbon passed to `map.endure.setDrapedRoutes(...)`. */
export interface EndureDrapedRoute {
  readonly id: string;
  readonly points: readonly EndureDrapedRoutePoint[];
  /** Ribbon total width in metres (default `4.5`). */
  readonly widthMeters?: number;
  /** Default RGBA colour in `[0, 1]`. */
  readonly color?: readonly [number, number, number, number];
  /** Base clearance above terrain in metres (default `0.4`). */
  readonly altitudeOffsetMeters?: number;
  /** Active progress along `[0, 1]` for bright traveling highlight (default `1`). */
  readonly activeProgress?: number;
  /** Traveling pulse speed (default `1`; `0` disables continuous animation). */
  readonly pulseSpeed?: number;
  /** Outer glow boost multiplier (default `1`). */
  readonly glowIntensity?: number;
  /** Global opacity multiplier in `[0, 1]` (default `1`). */
  readonly opacity?: number;
}

/** Supported extruded 3D overlay volume kinds. */
export type EndureOverlayVolumeKind = "wildfireHotspot" | "firePerimeter" | "aqiColumn" | "smokePlume" | "cylinder" | "polygon";

/** Extruded 3D column or polygon perimeter volume passed to `map.endure.setOverlayVolumes(...)`. */
export interface EndureOverlayVolume {
  readonly id: string;
  readonly kind?: EndureOverlayVolumeKind;
  /** Center longitude (required for cylindrical columns/hotspots/AQI/smoke plumes). */
  readonly lng?: number;
  /** Center latitude (required for cylindrical columns/hotspots/AQI/smoke plumes). */
  readonly lat?: number;
  /** Closed or open `[lng, lat]` perimeter ring (used for `"firePerimeter"` / `"polygon"`). */
  readonly ring?: readonly (readonly [number, number])[];
  /** Cylinder radius in metres (default `40`). */
  readonly radiusMeters?: number;
  /** Base altitude offset above sampled terrain in metres (default `0`). */
  readonly baseAltitudeMeters?: number;
  /** Extrusion height in metres (e.g. `200` for fire perimeters, FRP-scaled for hotspots). */
  readonly heightMeters: number;
  /** RGBA colour in `[0, 1]`. */
  readonly color: readonly [number, number, number, number];
  /** Cylinder radial segment count (default `16`). */
  readonly segments?: number;
}

/** Priority-ordered pick result from `map.endure.pick(screenX, screenY)`. */
export type EndurePickResult =
  | {
      readonly kind: "prop";
      readonly batchKey: string;
      readonly assetId: string;
      readonly instanceId?: string | number;
      readonly instanceIndex: number;
      readonly lng: number;
      readonly lat: number;
      readonly elevation: number;
      readonly distanceMeters: number;
    }
  | {
      readonly kind: "building";
      readonly tileKey: string;
      readonly seed: number;
      readonly osmId?: number;
      readonly modelId?: string;
      readonly landmarkSlug?: string;
      readonly name?: string;
      readonly buildingKind?: string;
      readonly lng: number;
      readonly lat: number;
      readonly elevation: number;
      readonly distanceMeters: number;
    }
  | {
      readonly kind: "water";
      readonly tileKey: string;
      readonly bodyType?: string;
      readonly lng: number;
      readonly lat: number;
      readonly elevation: number;
      readonly distanceMeters: number;
    }
  | {
      readonly kind: "sceneModel";
      readonly modelId: number;
      readonly lng: number;
      readonly lat: number;
      readonly elevation: number;
      readonly distanceMeters: number;
    }
  | {
      readonly kind: "ground";
      readonly lng: number;
      readonly lat: number;
      readonly elevation: number;
      readonly distanceMeters: number;
    };

/**
 * Configuration for an external `{z}/{x}/{y}` raster tile overlay (e.g.
 * RainViewer / NOAA MRMS precipitation radar, CAMS AQI heatmap) rendered in
 * `RenderLayer.appLayers` with zoom-interpolated opacity.
 */
export interface EndureRasterOverlayConfig {
  readonly id: string;
  /** URL template containing `{z}`, `{x}`, and `{y}` placeholders. */
  readonly urlTemplate: string;
  /** Minimum slippy zoom level to fetch/render (default `0`). */
  readonly minZoom?: number;
  /** Maximum native slippy zoom level to fetch (overzoomed above this; default `12`). */
  readonly maxZoom?: number;
  /** Base opacity multiplier in `[0, 1]` (default `0.75`). */
  readonly opacity?: number;
  /** Zoom at which opacity begins fading out toward `0` (default `0`; equal to `fadeEndZoom` disables fade). */
  readonly fadeStartZoom?: number;
  /** Zoom at which opacity finishes fading to `0` (default `0`). */
  readonly fadeEndZoom?: number;
  /** Visibility toggle (default `true`). */
  readonly visible?: boolean;
  /** Optional HTTP headers sent with each tile request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Configuration for a secondary MVT route vector tile overlay (e.g. `endure-martin` z10–16).
 */
export interface EndureMvtRouteOverlayConfig {
  readonly id: string;
  /** URL template containing `{z}`, `{x}`, and `{y}` placeholders. */
  readonly urlTemplate: string;
  /** Source layer name inside the MVT protobuf (default `"routes_mvt"`). */
  readonly sourceLayer?: string;
  /** Minimum slippy zoom level to fetch/render (default `10`). */
  readonly minZoom?: number;
  /** Maximum native slippy zoom level to fetch (default `16`). */
  readonly maxZoom?: number;
  /** Visibility toggle (default `true`). */
  readonly visible?: boolean;
  /** Optional case-insensitive `activity_type` filter list (empty/omitted shows all). */
  readonly filterActivityTypes?: readonly string[];
  /** Optional route IDs highlighted with the white `routes-selected` glow underlay. */
  readonly selectedRouteIds?: readonly string[];
  /** Optional HTTP headers sent with each tile request. */
  readonly headers?: Readonly<Record<string, string>>;
}

/** Hit-test result returned by `map.endure.pickMvtRoutes(screenX, screenY, radiusPx)`. */
export interface EndureMvtRouteHit {
  readonly id: string;
  readonly activityType: string;
  readonly username: string;
  readonly displayName: string;
  readonly distanceM: number;
  readonly createdAt: string;
}

/** Live GPS user location indicator rendered via `endure-pins-2d.wgsl` in `RenderLayer.pins`. */
export interface EndureUserLocation {
  readonly lng: number;
  readonly lat: number;
  /** Horizontal GPS accuracy radius in metres (`<= 0` hides accuracy ring). */
  readonly accuracyM?: number;
  /** Optional compass heading clockwise from geographic North in degrees (`null`/`undefined` hides cone). */
  readonly headingDeg?: number | null;
  /** Whether the user location indicator is shown. */
  readonly visible: boolean;
}

/** Interleaved 8-float (32-byte) pack-building kit module mesh matching `endure-kit-tiles.wgsl`. */
export interface EndureKitModuleMesh {
  /** Interleaved `pos3 + normal3 + uv2` (`8` floats / `32` bytes per vertex). */
  readonly vertices: Float32Array;
  /** Standard lit triangle indices (`u32`). */
  readonly stdIndices: Uint32Array;
  /** Optional night-lit window triangle indices (`u32`, drawn with `kForceNightLit = true`). */
  readonly nightIndices?: Uint32Array;
  readonly aabbMin?: readonly [number, number, number];
  readonly aabbMax?: readonly [number, number, number];
}

/** One contiguous module slice inside a per-tile pack-building kit instance buffer. */
export interface EndureKitTileRange {
  readonly moduleKey: string;
  readonly firstInstance: number;
  readonly instanceCount: number;
}

/** Per-tile pack-building kit instance payload matching `endure-kit-tiles.wgsl` slot-1 (64B/instance). */
export interface EndureKitTileInstancesInput {
  readonly z?: number;
  readonly x?: number;
  readonly y?: number;
  readonly tileLat: number;
  readonly tileLng: number;
  /** Interleaved 16-float (64-byte) instances: `row0_4 + row1_4 + row2_4 + meta_4 (flags, seed, 0, 0)`. */
  readonly instances: Float32Array;
  readonly ranges: readonly EndureKitTileRange[];
  readonly aabbMin?: readonly [number, number, number];
  readonly aabbMax?: readonly [number, number, number];
  /** Optional per-building local Z-up metre AABB spans for CPU ray-picking (`map.endure.pick(...)`). */
  readonly buildingSpans?: readonly EndureBuildingPickSpan[];
}

/** Parsed 32-byte `.immkit` v2 pack header. */
export interface ImmKitV2Header {
  readonly moduleCount: number;
  readonly dirCodec: number;
  readonly dirOffset: number;
  readonly dirCompressedBytes: number;
  readonly dirUncompressedBytes: number;
  readonly dirEndOffset: number;
}

/** One module entry in an `.immkit` v2 range-friendly directory. */
export interface ImmKitV2DirEntry {
  readonly id: string;
  readonly payloadOffset: number;
  readonly compressedBytes: number;
  readonly uncompressedBytes: number;
  readonly vertexCount: number;
  readonly stdIndexCount: number;
  readonly nightIndexCount: number;
  readonly moduleCodec: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
}

/** Parsed `.immkit` v2 directory (header + per-module range offsets, zero retained payload bytes). */
export interface ImmKitV2Directory {
  readonly header: ImmKitV2Header;
  readonly modules: readonly ImmKitV2DirEntry[];
}

/** Separate-category resident GPU memory and pack-building kit LRU telemetry. */
export interface EndureGpuStats {
  readonly buildingAndWaterBytes: number;
  readonly kitPaletteBytes: number;
  readonly kitPaletteCount: number;
  readonly kitModuleBytes: number;
  readonly kitModuleCount: number;
  readonly kitTileInstanceBytes: number;
  readonly kitTileCount: number;
  readonly kitInstanceCount: number;
  readonly kitDrawnInstancesLastFrame: number;
  readonly kitModuleEvictionsTotal: number;
  readonly kitCpuPackBytes: number;
  readonly kitModuleRefcountedCount: number;
  readonly propsAndOtherBytes: number;
  readonly totalBytes: number;
  /** Number of resident GPU buffers owned by Endure subsystems (`0` after `destroy()`). */
  readonly bufferCount: number;
  /** Number of resident GPU textures owned by Endure subsystems (`0` after `destroy()`). */
  readonly textureCount: number;
}

/** Per-object ground contact diagnostic sample reported by `endure.debugGroundContactError()`. */
export interface EndureGroundContactSample {
  readonly kind: "building" | "prop";
  readonly id: string;
  readonly objectBaseZ: number;
  readonly drawnGroundZ: number;
  readonly absErrorWorld: number;
  readonly absErrorMeters: number;
}

/** Ground contact accuracy summary returned by `map.endure.debugGroundContactError()`. */
export interface EndureGroundContactErrorReport {
  readonly reliefActive: boolean;
  readonly buildingCount: number;
  readonly propCount: number;
  readonly maxBuildingErrorMeters: number;
  readonly maxPropErrorMeters: number;
  readonly maxErrorMeters: number;
  readonly samples: readonly EndureGroundContactSample[];
}
