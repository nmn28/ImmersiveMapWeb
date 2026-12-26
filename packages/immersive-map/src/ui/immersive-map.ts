// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The map's renderer: everything that draws on the map's canvas, composed
 * the way the Swift `RenderFrameEngine` and the runtimes of the Swift view
 * compose them: the tiles under their stencil priority on the globe, through
 * its unroll and on the plane (one continuous morph by the presentation's
 * transition), the sky, the camera, the gestures and the render loop. The
 * app holds the map (`ImmersiveMap`, `immersive-map-host.ts`), which builds
 * a renderer, applies settings to it in place, and builds it again for a
 * change that needs it, as the Swift host recreates its renderer.
 *
 * Rendering is on demand (`RenderLoopDriver`): a frame is drawn when the
 * camera moves, a tile lands, an animation runs or the app asks for one.
 */

import { GroundFogUniform } from "../ground-fog/ground-fog-uniform.ts";
import { clearPreparedTileDatabase } from "../tile/loading/prepared-tile-cache.ts";
import { groundFlatteningGrid, resolvedGroundFlatteningFromTileZoom, resolvedMaximumZoomLevel } from "../configuration/tile-settings.ts";
import { TileArchiveDepths } from "../tile/loading/archive-depths.ts";
import { tileSourceDepth, tileSourceRevision, workerTileSource } from "../tile/loading/tile-source.ts";
import { initFrameWasm } from "../frame/frame-wasm.ts";
import { initModelWasm } from "../scene-models/model-wasm.ts";
import { TilePaletteFrame } from "../tile/palette/tile-palette.ts";
import type { ImmersiveMapCameraPosition } from "../camera/immersive-map-camera-position.ts";
import { writeGpuCameraUniform, CAMERA_UNIFORM_BYTE_LENGTH } from "../camera/camera-uniform.ts";
import { RenderCamera } from "../camera/render-camera.ts";
import { AnimatedZoom } from "../camera/animated-zoom.ts";
import { airHandover } from "../configuration/presentation-settings.ts";
import { deepEqual } from "../configuration/deep.ts";
import { GlobeFrameConstants } from "../globe/globe-frame-constants.ts";
import { GlobeFrameUniformLayout, writeGlobeFrameUniform } from "../globe/globe-frame-uniform.ts";
import { GlobeLight } from "../globe/globe-light.ts";
import { GlobeCapSubsystem, GlobeVectorSurfaceSubsystem } from "../globe/globe-render-subsystems.ts";
import { GlobeSunDirection } from "../globe/globe-sun-direction.ts";
import { type Mat4, mat4Multiply, mat4TransformInto } from "../math/matrix.ts";
import type { Vec2 } from "../math/vec.ts";
import { SphereTilePipelines } from "../tile/pipelines/tile-sphere-pipeline.ts";
import { ImmersiveMapSettings, type ImmersiveMapSettingsSource } from "../configuration/immersive-map-settings.ts";
import { type GpuContext, createGpuContext } from "../render/core/gpu-context.ts";
import { frameClearColor } from "../render/frame-clear-color.ts";
import { type FrameSetup, FrameEngine } from "../render/frame-engine.ts";
import type { SceneFrameState } from "../render/scene-frame-state.ts";
import type { ResolvedPresentationState } from "../presentation/resolved-presentation-state.ts";
import { HorizonRenderSubsystem } from "../horizon/horizon-render-subsystem.ts";
import { StarfieldRenderSubsystem } from "../starfield/starfield-render-subsystem.ts";
import { type ImmersiveMapBaseColors, themeBaseColors } from "../style/theme.ts";
import { OVERVIEW_FADE_BYTES, writeOverviewFade } from "../tile/drawers/flat-map-surface-drawer.ts";
import { defaultMaxConcurrentDiskLoads, TileLoader } from "../tile/loading/tile-loader.ts";
import { labelAtlasGlyphs, type LabelAtlasGlyphs, preparedTileCacheNamespace, tileParserConfig } from "../tile/loading/tile-parser-config.ts";
import { resolvedOverviewSource } from "../tile/overview/overview-source.ts";
import { PlacementPipeline } from "../tile/pipelines/placement-pipeline.ts";
import { FlatTilePipelines } from "../tile/pipelines/tile-pipeline.ts";
import { TreeCoveragePlanner } from "../tile/placement/tree-coverage-planner.ts";
import { RasterTilePipeline } from "../tile/raster/raster-tile-pipeline.ts";
import { RasterTileSubsystem } from "../tile/raster/raster-tile-subsystem.ts";
import { makeMapTile, type MapTile } from "../tile/store/map-tile.ts";
import { TileWorkingSetStore } from "../tile/store/tile-working-set-store.ts";
import { type TilePlacementState, TileWorkingSet } from "../tile/store/working-set.ts";
import { FlatMapSurfaceSubsystem, PlacementStencilSubsystem, type TileFrameState } from "../tile/subsystems/flat-tile-subsystems.ts";
import { type Tile, tileKey } from "../tile/tile.ts";
import { FrameVisibilityResolver } from "../tile/visibility/frame-visibility-resolver.ts";
import { TileCoverageZoomPolicy } from "../tile/visibility/tile-coverage-zoom-policy.ts";
import { type DownloadHandle, WorkerTilePipeline } from "../worker/pool.ts";
import type { PreparedTilePayload, WorkerSetup } from "../worker/protocol.ts";
import { ImmersiveMapCameraController } from "./camera/immersive-map-camera-controller.ts";
import { createImmersiveMapCameraRuntimes, type ImmersiveMapCameraRuntimes } from "./camera/immersive-map-camera-runtimes.ts";
import { ControlZones } from "./control-zone/control-zones.ts";
import { MapGestureController } from "./gestures/map-gesture-controller.ts";
import { cameraPositionFromOption, type FrameEvent, type ImmersiveMapCameraOption, makeFrameEvent, type MapView, viewFromCameraPosition } from "./immersive-map-view.ts";
import { RenderLoopDriver, type RenderLoopTier } from "./render-loop-pacing.ts";
import type { CameraFrameState } from "../camera/frame-camera-state-resolver.ts";
import { LabelGpu } from "../labels/drawers/label-gpu.ts";
import { SYSTEM_GLYPH_DISTANCE_RANGE, SYSTEM_GLYPH_EM_TEXELS } from "../labels/glyphs/system-glyph.ts";
import { type PlacedLabelVertices, SystemGlyphAtlas, type SystemGlyphLease } from "../labels/glyphs/system-glyph-atlas.ts";
import { resolvedLabelGlyphs } from "../configuration/label-settings.ts";
import { BaseLabelPrepare, type LabelFrameInput } from "../labels/subsystems/base-label-prepare.ts";
import { type LabelDrawFrame, ScreenLabelSubsystem, type SurfaceLabelFrame, SurfaceLabelSubsystem } from "../labels/subsystems/label-render-subsystems.ts";
import { labelOpacityFrame } from "../style/theme.ts";
import type { PlaceTile } from "../tile/placement/place-tile.ts";
import type { VisibleContentState } from "../tile/visibility/visible-content-state.ts";
import { planRenderFrameOutput } from "../render/core/render-frame-output-plan.ts";
import { PostProcessingSubsystem } from "../render/post-processing/post-processing-subsystem.ts";
import { GroundShadowMaskSubsystem } from "../shadows/ground-shadow-mask-subsystem.ts";
import { ShadowFrameRuntime } from "../shadows/shadow-frame-runtime.ts";
import { themeTreePalette } from "../style/theme.ts";
import { StandingPipelines } from "../tile/pipelines/standing-pipelines.ts";
import { BuildingExtrusionSubsystem } from "../buildings/building-extrusion-subsystem.ts";
import { buildingTileDatabaseName } from "../buildings/building-tile-loader.ts";
import { BuildingTilesRuntime } from "../buildings/building-tiles-runtime.ts";
import { StandingFrame, type StandingFrameState } from "../tile/subsystems/standing-frame.ts";
import { TreeSubsystem } from "../tile/subsystems/tree-subsystem.ts";
import { TreeModelStore } from "../tile/trees/tree-model-store.ts";
import { GroundReliefGpu } from "../tile/relief/frame/ground-relief-gpu.ts";
import { GroundReliefRuntime } from "../tile/relief/ground-relief-runtime.ts";
import { GroundReliefShadowCasterSubsystem } from "../tile/relief/frame/ground-relief-shadow-caster-subsystem.ts";
import type { GroundReliefFrame } from "../tile/relief/frame/ground-relief-frame.ts";
import { type ImmersiveMapTerrainSurroundings, terrainSurroundingsEqual } from "../tile/relief/lifts/terrain-surroundings.ts";
import { GroundReliefURLTerrainSource, type GroundReliefTerrainResponse } from "../tile/relief/store/ground-relief-terrain-source.ts";
import { GroundReliefOcclusionGpu } from "../tile/relief/store/ground-relief-occlusion-gpu.ts";
import { ImmersiveMapSelectionHandler } from "../selection/immersive-map-selection-handler.ts";
import type { ImmersiveMapScreenPoint, ImmersiveMapSelectionController } from "../selection/immersive-map-selection.ts";
import type { SelectableMapFeature, SelectionPickData } from "../selection/selectable-map-feature.ts";
import { ImmersiveMapLayersController } from "../layers/immersive-map-layers-controller.ts";
import type { ImmersiveMapLayerTapEvent } from "../layers/immersive-map-layer-tap-event.ts";
import type { LayerFrame } from "../layers/layer-render-subsystem.ts";
import { ImmersiveMapLayerRuntime, layerFrameOf } from "./immersive-map-layer-runtime.ts";
import type { ImmersiveMapTileGridController } from "../tile-grid/immersive-map-tile-grid-controller.ts";
import { makeTileGridAtlas, type TileGridAtlas, type TileGridAtlasSource } from "../tile-grid/tile-grid-atlas.ts";
import type { TileGridRenderFrame } from "../tile-grid/tile-grid-render-subsystem.ts";
import { ImmersiveMapTileGridRuntime, tileGridFrameOf } from "./immersive-map-tile-grid-runtime.ts";
import { ImmersiveMapPinsController } from "../pins/immersive-map-pins-controller.ts";
import { loadPinShapeResource, PinsGpu, type PinShapeResource } from "../pins/drawers/pins-gpu.ts";
import { PinsRenderer } from "../pins/pins-renderer.ts";
import { type PinFrameInput, PinRenderSubsystem } from "../pins/pin-render-subsystem.ts";
import { type ImmersiveMapPinTapEvent, PinSelection } from "../pins/selection/pin-selection.ts";
import { ImmersiveMapAnnotations } from "../annotations/immersive-map-annotations.ts";
import { AttributionBadge } from "./attribution/attribution-badge.ts";
import { ImmersiveMapModelRuntime } from "./immersive-map-model-runtime.ts";
import type { ImmersiveMapSceneModelsController } from "../scene-models/immersive-map-scene-models-controller.ts";
import type { ImmersiveMapSceneModelTapEvent } from "../scene-models/immersive-map-scene-model-tap-event.ts";
import type { SceneModelFrameInput } from "../scene-models/scene-model-render-subsystem.ts";
import type { ModelTileFrameInput } from "../scene-models/model-tiles/model-tile-render-subsystem.ts";
import { GeoProjectionBasis } from "../geo/geo-projection-basis.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { GeoScreenPlaceMath } from "../geo/geo-screen-place-math.ts";
import { GeoScreenProjectionFrameConstants } from "../geo/geo-screen-projection-math.ts";
import { GeoSurfaceFrameMath } from "../geo/geo-surface-frame-math.ts";
import { LayerPickMath } from "../layers/selection/layer-pick-math.ts";
import type { FrameCameraStateResolver } from "../camera/frame-camera-state-resolver.ts";
import type { MapPresentationStateController } from "../presentation/map-presentation-state-controller.ts";
import type { ImmersiveMapCameraRuntime } from "./camera/immersive-map-camera-runtime.ts";
import { ImmersiveMapCameraControlPanel } from "./camera/immersive-map-camera-control-panel.ts";
import type { ImmersiveMapTourVideoRecorder } from "../export/immersive-map-tour-video-recorder.ts";
import { type ImmersiveMapStillCaptureOptions, type ImmersiveMapStillEncoding, ImmersiveMapStillRecorder } from "../export/immersive-map-still-recorder.ts";
import type { ImmersiveMapDebugFrameHooks } from "./immersive-map-debug-panel.ts";
import type { DebugFrameReport, DebugLabelBox } from "../render/debug/debug-frame-report.ts";
import type { LabelDebugBox } from "../labels/subsystems/base-label-prepare.ts";
import type { TileLoaderStatusObserver } from "../tile/loading/tile-loader.ts";
import { TileTraceLoaderObserver, type TileTraceRecorder } from "../render/debug/tile-trace-recorder.ts";
import { ImmersiveMapEndureController, type EndureControllerRuntimeHost } from "../endure/endure-controller.ts";
import { applyEndureEnvironmentToSettings, type ResolvedEndureEnvironment } from "../endure/endure-uniform.ts";
import { EndureWorldSubsystem, type EndureWorldFrameInput } from "../endure/endure-world-subsystem.ts";
import { endureStyleBytes, type EndureStylePreset } from "../style-file/presets/endure.ts";

/** Event fired by `map.onLongPress(cb)` on 500ms touch hold or unclaimed secondary press. */
export interface ImmersiveMapLongPressEvent {
  readonly coordinate: { readonly lng: number; readonly lat: number };
  readonly point: { readonly x: number; readonly y: number };
}

export interface ImmersiveMapOptions {
  /** The element the map's canvas fills. */
  readonly container: HTMLElement;
  /**
   * What the map draws by: a style file's bytes (`dayStyleFile`,
   * `nightStyleFile`, a file of the studio's), or settings made of one
   * (`ImmersiveMapSettings.fromStyleFile(file)` and its modifiers). A map
   * has no settings of its own, so there is no map without them.
   */
  readonly settings: ImmersiveMapSettingsSource;
  /** A PMTiles archive in place of the settings' (`ImmersiveMapSettings.tileArchive`), resolved against the page. */
  readonly url?: string;
  /** Where the camera opens, the renderer's own start (Moscow's centre) when left out. */
  readonly camera?: ImmersiveMapCameraOption;
  /** The app's camera controller, a new one when left out (`ImmersiveMap.camera`). */
  readonly cameraController?: ImmersiveMapCameraController;
  /** Tile workers, each with its own Wasm instance. The cores less one, two to eight, when left out. */
  readonly workers?: number;
  /** The app's selection controller, none when left out (`ImmersiveMap.selection`). */
  readonly selection?: ImmersiveMapSelectionController | null;
  /** The app's layers of its own data, a new controller when left out (`ImmersiveMap.layers`). */
  readonly layers?: ImmersiveMapLayersController;
  /** The app's handle on the tile grid, which also shows the grid: none when left out (`ImmersiveMap.tileGrid`). */
  readonly tileGrid?: ImmersiveMapTileGridController | null;
  /** The app's pins controller, a new one when left out (`ImmersiveMap.pins`). */
  readonly pins?: ImmersiveMapPinsController;
  /** The app's 3D models (glTF, GLB or OBJ at coordinates), a new controller when left out (`ImmersiveMap.sceneModels`). */
  readonly sceneModels?: ImmersiveMapSceneModelsController;
  /** The app's Endure 3D world controller, a new controller when left out (`ImmersiveMap.endure`). */
  readonly endure?: ImmersiveMapEndureController;
  /**
   * The on-screen camera panel (rotate and tilt buttons and sliders, the
   * Swift `enableCameraUIControls`), off when left out. Hidden with the
   * controls (`ImmersiveMapSettings.controls`).
   */
  readonly cameraControls?: boolean | { readonly isEnabled?: boolean; readonly maximumPitch?: number };
  /** The recorder whose tour exports draw this map's settings, camera, pins, layers and annotations (`ImmersiveMap.tourVideoRecorder`). */
  readonly tourVideoRecorder?: ImmersiveMapTourVideoRecorder | null;
  /**
   * The ring that turns in the middle of the container while the map starts
   * and while it builds its renderer again after a lost GPU device
   * (`LoadingIndicator`), shown when left out. `false` for an app that shows
   * its own.
   */
  readonly loadingIndicator?: boolean;
}

/**
 * @internal How an export's map draws: offscreen, at its own size and scale,
 * by its own scene clock, each frame drawn when the export asks for it
 * (`ImmersiveMap.createOffscreen`).
 */
export interface OffscreenMapRendering {
  /** The frame's size in pixels. */
  readonly width: number;
  readonly height: number;
  /** How many pixels a point is: what the labels and the pins are sized by. */
  readonly pixelsPerPoint: number;
  /** The scene clock in seconds: the frames are not bound to real time. */
  readonly now: () => number;
  /** Something asked for a frame: a tile, the terrain, a layer or a picture landed. */
  readonly onFrameRequested: () => void;
}

/** @internal What an offscreen frame left to settle (the Swift export's diagnostics counters and activity state). */
export interface OffscreenFrameReport {
  /** Whether the frame was drawn at all. */
  readonly drawn: boolean;
  readonly requestedTiles: number;
  readonly pendingTerrainTiles: number;
  readonly pendingLayerMeshes: number;
  readonly pendingSceneModelMeshes: number;
  readonly pendingBuildingTiles: number;
  readonly labelFadeActive: boolean;
  readonly pinAnimationActive: boolean;
  readonly extrusionRiseActive: boolean;
  readonly animatedZoomActive: boolean;
  /** The frame's projection, for what an export draws over it (the annotations). */
  readonly projection: GeoScreenProjectionFrameConstants | undefined;
}

/**
 * @internal What the map hands the renderer it builds beside the app's
 * options: the canvas and the annotations it keeps across renderers, and the
 * archive depth's report, which the map applies as settings.
 */
export interface ImmersiveMapRendererOptions extends ImmersiveMapOptions {
  /** The canvas to draw into, a new one in the container when left out. */
  readonly canvas?: HTMLCanvasElement;
  /** The annotations over the canvas, kept by the map across renderers, new ones when left out. */
  readonly annotationsController?: ImmersiveMapAnnotations;
  /** Built again for new settings: the disk cache is not cleared as on launch. */
  readonly isRecreation?: boolean;
  /**
   * The archive's header named a depth other than the one the settings
   * planned by: the settings resolved with it, for the map to apply. Left
   * out, the renderer rebuilds its tiles itself.
   */
  readonly onArchiveDepthChange?: (settings: ImmersiveMapSettings) => void;
  /** The debug panel's side of the frame (`ImmersiveMapDebugFrameHooks`), none without a panel. */
  readonly debugHooks?: ImmersiveMapDebugFrameHooks;
  /** The browser took the GPU device away: the renderer has stopped, for the map to build another (`DeviceRecovery`). */
  readonly onDeviceLost?: (info: { readonly reason: string; readonly message: string }) => void;
  /** Live sync hook for `map.endure.setEnvironment(...)` so the host keeps `map.settings` in step. */
  readonly onEndureEnvironmentSync?: (env: ResolvedEndureEnvironment) => void;
  /** Style preset hot-swap hook for `map.endure.setStylePreset(preset)`. */
  readonly onEndureStylePreset?: (preset: EndureStylePreset) => Promise<void>;
}

type ImmersiveMapBuildOptions = ImmersiveMapRendererOptions & { readonly offscreen?: OffscreenMapRendering };

/** Lightweight render-loop pacing and resident GPU resource stats (`map.getRenderStats()`). */
export interface ImmersiveMapRenderStats {
  /** Total frames rendered since this map/renderer started. */
  readonly frameCount: number;
  /** Active 3-tier render-on-demand state: `"active"`, `"ambient"` (~20 fps), or `"paused"` (0 fps). */
  readonly renderTier: RenderLoopTier;
  /** Current target frame rate (`0` when paused). */
  readonly targetFramesPerSecond: number;
  /** Whether a `requestAnimationFrame` callback is currently scheduled. */
  readonly isLoopRunning: boolean;
  /** Whether rendering is parked (e.g. `document.hidden === true`). */
  readonly isParked: boolean;
  /** Whether idle ambient effects are currently auto-paused after the 10 s idle timeout. */
  readonly isIdlePaused: boolean;
  /** Total resident GPU memory in bytes across map tiles and Endure subsystems (`0` after `destroy()`). */
  readonly gpuMemoryBytes: number;
  /** Resident Endure GPU memory in bytes (`0` after `destroy()`). */
  readonly endureGpuBytes: number;
  /** Resident base map tile GPU memory in bytes (`0` after `destroy()`). */
  readonly tileGpuBytes: number;
  /** Resident GPU buffer count tracked across map & Endure resources (`0` after `destroy()`). */
  readonly bufferCount: number;
  /** Resident GPU texture count tracked across map & Endure resources (`0` after `destroy()`). */
  readonly textureCount: number;
  /** Total resident map + Endure tile count (`0` after `destroy()`). */
  readonly tileCount: number;
  /** Active DOM / window / canvas listeners registered by this map (`0` after `destroy()`). */
  readonly listenerCount: number;
}

/** A tile that landed on the GPU, as `ImmersiveMap.onTileLoaded` reports it. */
export interface TileLoadedEvent {
  readonly tile: Tile;
  /** What its arena takes on the GPU. */
  readonly gpuBytes: number;
  /** The worker's parse, `undefined` for a tile the prepared cache served. */
  readonly parseMilliseconds: number | undefined;
}

/** The label atlases, whose code points the parser keeps the names to. */
const labelAtlasURLs = [new URL("../../assets/atlas.json", import.meta.url).href, new URL("../../assets/atlas_thin.json", import.meta.url).href];

/** What the main thread reads of the label atlases' metrics: the code points they carry, and each weight's atlas texels per em. */
interface LabelAtlasMetrics {
  readonly glyphs: number[];
  readonly emTexels: { readonly bold: number; readonly thin: number };
  /** The bold atlas's glyphs as the tile grid writes its texts with them. */
  readonly tileGrid: TileGridAtlas;
}

async function fetchLabelAtlasMetrics(): Promise<LabelAtlasMetrics> {
  const [bold, thin] = await Promise.all(
    labelAtlasURLs.map(async (url) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`ImmersiveMap could not load its label atlas ${url}: HTTP ${response.status}`);
      return (await response.json()) as LabelAtlasGlyphs & TileGridAtlasSource;
    }),
  );
  return { glyphs: labelAtlasGlyphs([bold!, thin!]), emTexels: { bold: bold!.atlas.size, thin: thin!.atlas.size }, tileGrid: makeTileGridAtlas(bold!) };
}

const defaultWorkerCount = (): number => Math.max(2, Math.min(8, (navigator.hardwareConcurrency || 4) - 1));

/** The pins' pipelines and their shape. */
interface PinResources {
  readonly gpu: PinsGpu;
  readonly shape: PinShapeResource;
}

export class ImmersiveMapRenderer {
  readonly canvas: HTMLCanvasElement;
  /** The camera's commands (jump, fly, follow) and callbacks. */
  readonly camera: ImmersiveMapCameraController;
  /** The DOM elements the app stands on coordinates (`annotations.set`, `annotations.clear`). */
  readonly annotations: ImmersiveMapAnnotations;

  private readonly abort = new AbortController();
  private readonly attributionBadge: AttributionBadge;
  private readonly frameListeners = new Set<(event: FrameEvent) => void>();
  private readonly tileListeners = new Set<(event: TileLoadedEvent) => void>();
  private readonly resizeObserver: ResizeObserver;
  private readonly loop: RenderLoopDriver;
  private readonly controlZones: ControlZones;
  private readonly cameraRuntimes: ImmersiveMapCameraRuntimes;
  private readonly gestures: MapGestureController;
  private loader!: TileLoader<DownloadHandle>;
  private store!: TileWorkingSetStore<MapTile>;
  private workingSet!: TileWorkingSet<MapTile>;
  /** The archive depths kept across sessions (`TileArchiveDepths`), and the archive's key among them. */
  private readonly archiveDepths = new TileArchiveDepths();
  private readonly archiveRevision: string;
  /** A rebuild of the tiles under a corrected archive depth, while one runs. */
  private rebuilding: Promise<void> | undefined;
  private readonly visibility = new FrameVisibilityResolver();
  private readonly engine: FrameEngine;
  private readonly pipelines: FlatTilePipelines;
  private readonly cameraBuffer: GPUBuffer;
  private readonly overviewFadeBuffer: GPUBuffer;
  private readonly groundFogBuffer: GPUBuffer;
  private readonly groundFogStaging = new Float32Array(GroundFogUniform.byteLength / 4);
  private readonly globeBuffer: GPUBuffer;
  /** The frame's palette: the colours the tiles name, written each frame. */
  private readonly palette: TilePaletteFrame;
  /** What no tile paints, at the zoom of the frame last prepared. */
  private baseColors: ImmersiveMapBaseColors;
  private readonly globeStaging = new Float32Array(GlobeFrameUniformLayout.byteLength / 4);
  private readonly gpuCameraMatrix: Mat4 = new Float64Array(16);
  /** The tile pipelines' frame group, built again when a shadow texture is made again. */
  private frameBindGroupState: { generation: number; group: GPUBindGroup } | undefined;
  private readonly buildingFogStaging = new Float32Array(GroundFogUniform.byteLength / 4);
  /** The shadows: the windows, the gate, the map and the ground's mask (`ShadowFrameRuntime`). */
  private readonly shadows: ShadowFrameRuntime;
  private readonly standingFrame: StandingFrame;
  private readonly buildings: BuildingExtrusionSubsystem;
  /** The building tiles' store, over the tile workers. */
  private readonly buildingTiles: BuildingTilesRuntime;
  private readonly trees: TreeSubsystem;
  private readonly treeModels: TreeModelStore;
  private readonly starfield: StarfieldRenderSubsystem;
  private readonly horizon: HorizonRenderSubsystem;
  private readonly postProcessing: PostProcessingSubsystem;
  /** What the buildings and the trees read of the frame being drawn. */
  private standingState: StandingFrameState;
  private readonly cameraStaging = new Float32Array(CAMERA_UNIFORM_BYTE_LENGTH / 4);
  private readonly overviewFadeStaging = new Float32Array(OVERVIEW_FADE_BYTES / 4);
  private readonly frameSetup: FrameSetup;
  /** Every tile on the GPU by `tileKey`, to destroy its buffer once the store let it go. */
  private readonly gpuTiles = new Map<string, MapTile>();
  /** A worker's parse time for a tile about to materialize. */
  private readonly parseTimes = new Map<string, number>();
  private storeReleased = false;
  private tileState: TileFrameState;
  /** What the starfield and the horizon read of the frame being drawn. */
  private sceneState: SceneFrameState | undefined;
  private readonly rasterTiles: RasterTileSubsystem;
  /** The rasterization settings the raster tiles are sampled by, or are being compiled for. */
  private rasterization: ImmersiveMapSettings["tiles"]["rasterization"];
  /** The raster tiles' pipeline for other rasterization settings (`RasterTilePipeline.resampled`). */
  private readonly resampleRaster: (rasterization: ImmersiveMapSettings["tiles"]["rasterization"]) => RasterTilePipeline;
  private readonly placementStencil: PlacementStencilSubsystem;
  private readonly globeCaps: GlobeCapSubsystem;
  /** The labels' GPU resources and the frame's label decisions, `undefined` with the labels off. */
  private labelGpu: LabelGpu | undefined;
  private labelPrepare: BaseLabelPrepare | undefined;
  /**
   * Settles once the tiles can land: the tile pipelines compiled, the label
   * atlases loaded and the tile workers ready. The renderer draws before
   * that, without tiles and names. Rejects with what failed.
   */
  readonly ready: Promise<void>;
  /** What the label subsystems read of the frame being drawn. */
  private labelInput: Omit<LabelFrameInput, "roofs" | "roofsSignature"> | undefined;
  private labelDraw: LabelDrawFrame | undefined;
  private surfaceLabelFrame: SurfaceLabelFrame | undefined;
  /** The labels are off and every one of them has faded out: the label work waits for them to show again. */
  private labelsFadedOut = false;
  /** The last frame placed the labels with the labels off. */
  private labelsPlacedHidden = false;
  /** The globe's constants of the frame being drawn, for the labels' projection on the sphere. */
  private globeConstants: GlobeFrameConstants | undefined;
  private frameNumber = 0;
  /** The ground relief's GPU side, whose group every flat ground pipeline's layout carries. */
  private readonly reliefGpu: GroundReliefGpu;
  /** The ground relief, `undefined` with it off (`GroundReliefSettings.isEnabled`). */
  private readonly relief: GroundReliefRuntime | undefined;
  private readonly occlusionGpu: GroundReliefOcclusionGpu | undefined;
  private reliefCasters: GroundReliefShadowCasterSubsystem | undefined;
  private readonly surroundingsListeners = new Set<(surroundings: ImmersiveMapTerrainSurroundings | null) => void>();
  private readonly reliefLoadedListeners = new Set<() => void>();
  private lastSurroundings: ImmersiveMapTerrainSurroundings | null = null;
  /** The render camera the terrain follow was given to: a new camera gets it again. */
  private followedCamera: object | undefined;
  private lastFrameTime: number | undefined;
  private lastCameraJumpCount = 0;
  /** The camera's zoom followed over time (`AnimatedZoom`): what dresses the frame by the zoom (the air, the shadows) reads it. */
  private readonly animatedZoom = new AnimatedZoom();
  private currentSettings: ImmersiveMapSettings;
  private readonly workerCount: number;
  private destroyed = false;
  /**
   * The selectable features, in the order a tap asks them (the ones drawn
   * over the others first: the pins, then the layers), and what each drew
   * in the last frame, handed to the selection after the frame's submit.
   */
  private readonly selectableFeatures: SelectableMapFeature[] = [];
  private readonly pickDataProviders: (() => SelectionPickData | null)[] = [];
  private readonly selectionHandler: ImmersiveMapSelectionHandler;
  /** The app's own data drawn over the map (`ImmersiveMapLayersController`): `map.layers.register(...)`. */
  readonly layers: ImmersiveMapLayersController;
  private readonly layerRuntime: ImmersiveMapLayerRuntime;
  /** What the layers read of the frame being drawn. */
  private layerFrame: LayerFrame | undefined;
  private readonly tileGridRuntime: ImmersiveMapTileGridRuntime;
  /** What the tile grid reads of the frame being drawn. */
  private tileGridFrame: TileGridRenderFrame | undefined;
  /** The app's pins (`ImmersiveMapPinsController`): `map.pins.set([...])`. */
  readonly pins: ImmersiveMapPinsController;
  /** The pins' GPU resources and renderer, `undefined` while their pipelines compile. */
  private pinsGpu: PinsGpu | undefined;
  private pinsRenderer: PinsRenderer | undefined;
  /** The pins' shape, which their pipelines were built over. */
  private pinShape: PinShapeResource | undefined;
  /** The label atlases' texels per em and the tile grid's glyphs, once the atlases' metrics are read. */
  private atlasEmTexels: { readonly bold: number; readonly thin: number } = { bold: 1, thin: 1 };
  /** The glyphs each tile on the GPU holds in the atlas, given back when it goes. */
  private readonly tileGlyphs = new Map<MapTile, SystemGlyphLease>();
  /** The tiles whose buffers are destroyed: one that went while its glyphs were drawn has nothing to place. */
  private readonly goneTiles = new WeakSet<MapTile>();
  private tileGridAtlas: TileGridAtlas | undefined;
  private readonly pinSelection: PinSelection;
  private readonly pinTapListeners = new Set<(event: ImmersiveMapPinTapEvent) => void>();
  private readonly sceneModelTapListeners = new Set<(event: ImmersiveMapSceneModelTapEvent) => void>();
  private readonly longPressListeners = new Set<(event: ImmersiveMapLongPressEvent) => void>();
  /** What the pins read of the frame being drawn. */
  private pinFrame: PinFrameInput | undefined;
  /** The 3D models: the app's scene models and the model archive's (`ImmersiveMapModelRuntime`). */
  private readonly models: ImmersiveMapModelRuntime;
  /** The Endure 3D world controller (`map.endure`) and its WebGPU render subsystem. */
  readonly endure: ImmersiveMapEndureController;
  private readonly endureWorld: EndureWorldSubsystem;
  private readonly endureHost: EndureControllerRuntimeHost;
  /** What the Endure world subsystem reads of the frame being drawn. */
  private endureFrame: Omit<EndureWorldFrameInput, "shadowFrameState" | "resolvedShadowFrameState"> | undefined;
  /** What the models read of the frame being drawn. */
  private sceneModelFrame: Omit<SceneModelFrameInput, "shadowFrameState"> | undefined;
  private modelTileFrame: Omit<ModelTileFrameInput, "shadowFrameState" | "standingBuildings"> | undefined;
  /** How an export's map draws, `undefined` for a map on screen. */
  private readonly offscreen: OffscreenMapRendering | undefined;
  /** What the last offscreen frame left to settle. */
  private offscreenReport: OffscreenFrameReport | undefined;
  /** The on-screen camera panel (`ImmersiveMapOptions.cameraControls`). */
  private readonly cameraControlPanel: ImmersiveMapCameraControlPanel | undefined;
  private attachedTourVideoRecorder: ImmersiveMapTourVideoRecorder | null = null;
  /** Whether the canvas and the annotations are this renderer's own, or the map's kept across renderers. */
  private readonly ownsCanvas: boolean;
  private readonly ownsAnnotations: boolean;
  /** The archive depth's report to the map (`ImmersiveMapRendererOptions.onArchiveDepthChange`). */
  private readonly onArchiveDepthChange: ((settings: ImmersiveMapSettings) => void) | undefined;
  /** The debug panel's side of the frame, `undefined` without a panel. */
  private readonly debugHooks: ImmersiveMapDebugFrameHooks | undefined;
  private tracingObserver: { readonly recorder: TileTraceRecorder; readonly observer: TileTraceLoaderObserver } | undefined;

  /**
   * Builds the renderer in `options.container`: resolves once it can draw
   * its first frame, the sky and the globe's shape. The tiles land once
   * `ready` settles.
   */
  static create(options: ImmersiveMapRendererOptions): Promise<ImmersiveMapRenderer> {
    return ImmersiveMapRenderer.build(options);
  }

  /**
   * @internal A map drawn offscreen for an export (the Swift still and video
   * runtimes' headless engine): its canvas stays out of the document, its
   * loop never runs, and each frame is drawn by `renderOffscreenFrame` at the
   * export's scene time. Its own GPU device and tile workers, so the map on
   * screen keeps its state and stays interactive.
   */
  static async createOffscreen(options: Omit<ImmersiveMapOptions, "container">, rendering: OffscreenMapRendering): Promise<ImmersiveMapRenderer> {
    const renderer = await ImmersiveMapRenderer.build({ ...options, container: document.createElement("div"), offscreen: rendering });
    try {
      await renderer.ready;
    } catch (error) {
      renderer.destroy();
      throw error;
    }
    return renderer;
  }

  /**
   * The start, in the order that puts a picture on the screen soonest. The
   * tile workers start at once, on the archives alone, and read the
   * archives' indexes while everything else loads. The renderer is built as
   * soon as the GPU device, the frame's Wasm module, the glyphs' metrics and
   * the pins' pipelines are there, and draws. What only a tile needs (the
   * tile pipelines, the label atlases, the workers' parser) is `ready`
   * later, and the tiles read meanwhile land then.
   */
  private static async build(options: ImmersiveMapBuildOptions): Promise<ImmersiveMapRenderer> {
    let settings = ImmersiveMapSettings.of(options.settings);
    if (options.url !== undefined) settings = settings.tileArchive(options.url, settings.tiles.network.tileRequestHeaders);
    // The coverage plans by the archive's depth as last read (the Swift `resolvingArchiveDepth`).
    settings = settings.resolvingArchiveDepth(tileSourceDepth(settings.tiles.network, location.href, new TileArchiveDepths()));
    const atlasMetricsLoading = fetchLabelAtlasMetrics();
    // An export's map shares the disk cache of the map on screen and never
    // clears it, and a renderer built again for new settings is no launch.
    const cacheCleared =
      settings.tiles.cache.clearDiskCachesOnLaunch && options.offscreen === undefined && options.isRecreation !== true
        ? Promise.all([clearPreparedTileDatabase(), clearPreparedTileDatabase(buildingTileDatabaseName)]).then(() => undefined)
        : Promise.resolve();
    // The workers open the cache with their setup, so after it is cleared.
    const glyphsLoading = Promise.all([atlasMetricsLoading, cacheCleared]).then(([metrics]) => metrics.glyphs);
    const workers = makeWorkerPipeline(settings, glyphsLoading, options.workers ?? defaultWorkerCount());
    // The pins' shape (the bubble's field, or a mask's picture) loads with the rest.
    const pinShapeLoading = loadPinShapeResource(settings.pins);
    const gpuLoading = createGpuContext();
    // Each is awaited below: a failure of one is reported there, once.
    for (const loading of [workers.ready, pinShapeLoading, gpuLoading, atlasMetricsLoading]) loading.catch(() => undefined);
    let map: ImmersiveMapRenderer | undefined;
    let labelGpuLoading: Promise<LabelGpu> | undefined;
    let glyphAtlas: SystemGlyphAtlas | undefined;
    let pinsLoading: Promise<PinResources> | undefined;
    try {
      // All a first frame needs: the device and the frame Wasm module (the planner).
      const [gpu] = await Promise.all([gpuLoading, initFrameWasm(), initModelWasm()]);
      const sampleCount = settings.postProcessing.multisampleCount > 1 ? 4 : 1;
      const pipelineContext = { device: gpu.device, colorFormat: gpu.colorFormat, depthStencilFormat: gpu.depthStencilFormat, sampleCount };
      const pipelines = new FlatTilePipelines(pipelineContext);
      const spherePipelines = new SphereTilePipelines(pipelineContext, pipelines, gpu.capabilities.clipDistances);
      const standingPipelines = new StandingPipelines(pipelineContext, pipelines.drawLayout);
      const rasterPipeline = RasterTilePipeline.start(pipelineContext, pipelines, settings.tiles.rasterization, gpu.capabilities.clipDistances);
      // The atlas the system's glyphs are drawn into as the map shows them, none with the baked glyphs.
      glyphAtlas = settings.data.labels.isPrepared && resolvedLabelGlyphs(settings.data.labels.glyphs) === "system" ? new SystemGlyphAtlas(gpu.device) : undefined;
      // The labels' atlases and pipelines, none with the labels off.
      labelGpuLoading = settings.data.labels.isPrepared
        ? LabelGpu.create({
            ...pipelineContext,
            clipDistances: gpu.capabilities.clipDistances,
            tileFrameLayout: pipelines.frameLayout,
            drawLayout: pipelines.drawLayout,
            systemGlyphs: glyphAtlas === undefined ? undefined : { texture: glyphAtlas.texture, distanceRange: SYSTEM_GLYPH_DISTANCE_RANGE },
          })
        : undefined;
      // What a tile is drawn by and prepared by, compiling and loading while the first frames are drawn.
      const tilesReady = Promise.all([
        rasterPipeline.ready,
        pipelines.prewarm(settings.tiles.groundRelief.isEnabled),
        spherePipelines.prewarm(),
        standingPipelines.prewarm(),
        workers.ready,
      ]);
      tilesReady.catch(() => undefined);
      labelGpuLoading?.catch(() => undefined);
      // The pins' pipelines, compiling too: the pins are drawn from the frame they are there.
      pinsLoading = pinShapeLoading.then(async (shape) => ({ gpu: await PinsGpu.create(gpu, settings.pins, shape), shape }));
      pinsLoading.catch(() => undefined);
      map = new ImmersiveMapRenderer(options, settings, gpu, pipelines, spherePipelines, standingPipelines, rasterPipeline, sampleCount, workers, glyphsLoading, labelGpuLoading, tilesReady, atlasMetricsLoading, pinsLoading, glyphAtlas);
      return map;
    } catch (error) {
      if (map) map.destroy();
      else {
        workers.destroy();
        void gpuLoading.then((gpu) => gpu.device.destroy(), () => undefined);
        // The atlases a renderer never took.
        void labelGpuLoading?.then((labelGpu) => labelGpu.destroy(), () => undefined);
        glyphAtlas?.destroy();
        void pinsLoading?.then((pins) => pins.gpu.destroy(), () => undefined);
      }
      throw error;
    }
  }

  private constructor(
    options: ImmersiveMapBuildOptions,
    settings: ImmersiveMapSettings,
    private readonly gpu: GpuContext,
    pipelines: FlatTilePipelines,
    spherePipelines: SphereTilePipelines,
    standingPipelines: StandingPipelines,
    rasterPipeline: RasterTilePipeline,
    sampleCount: number,
    private workers: WorkerTilePipeline,
    /** The label atlases' code points, for the workers' parser: read while the first frames are drawn. */
    private readonly glyphs: Promise<readonly number[]>,
    labelGpuLoading: Promise<LabelGpu> | undefined,
    tilesReady: Promise<unknown>,
    atlasMetricsLoading: Promise<LabelAtlasMetrics>,
    pinsLoading: Promise<PinResources>,
    /** The atlas of the system's glyphs, where the names are drawn with them. */
    private readonly glyphAtlas: SystemGlyphAtlas | undefined,
  ) {
    this.currentSettings = settings;
    this.workerCount = options.workers ?? defaultWorkerCount();
    this.archiveRevision = tileSourceRevision(settings.tiles.network, location.href);
    const { device } = gpu;
    // The map keeps its canvas across renderers: a renderer built again draws into it.
    const canvas = options.canvas ?? document.createElement("canvas");
    this.ownsCanvas = options.canvas === undefined;
    if (this.ownsCanvas) canvas.style.cssText = "display:block;width:100%;height:100%;cursor:grab";
    this.offscreen = options.offscreen;
    // An export's canvas is never laid out: its drawable is the export's size.
    if (options.offscreen !== undefined) [canvas.width, canvas.height] = [options.offscreen.width, options.offscreen.height];
    if (canvas.parentElement !== options.container) options.container.append(canvas);
    this.canvas = canvas;
    this.debugHooks = options.debugHooks;
    this.onArchiveDepthChange = options.onArchiveDepthChange;
    // The overlays (the annotations, the attribution badge) are placed
    // absolutely over the canvas: a static container is made their
    // containing block, and an app's own positioning is kept.
    if (getComputedStyle(options.container).position === "static") options.container.style.position = "relative";
    this.ownsAnnotations = options.annotationsController === undefined;
    this.annotations = options.annotationsController ?? new ImmersiveMapAnnotations(canvas, () => this.requestFrame());
    this.attributionBadge = new AttributionBadge(canvas, settings);
    const context = canvas.getContext("webgpu");
    if (!context) throw new Error("ImmersiveMap could not get a WebGPU context for its canvas.");

    // The GPU: the frame engine, the tile pipelines and the frame uniforms (group 0).
    this.engine = new FrameEngine(gpu, context, settings.scene.space.isTransparent);
    this.pipelines = pipelines;
    this.cameraBuffer = device.createBuffer({ label: "camera", size: CAMERA_UNIFORM_BYTE_LENGTH, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.overviewFadeBuffer = device.createBuffer({ label: "overview fade", size: OVERVIEW_FADE_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.groundFogBuffer = device.createBuffer({ label: "ground fog", size: GroundFogUniform.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.globeBuffer = device.createBuffer({ label: "globe", size: GlobeFrameUniformLayout.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.palette = new TilePaletteFrame(device);
    this.baseColors = themeBaseColors(this.settings.data.mapStyle.theme, 0);
    this.shadows = new ShadowFrameRuntime(device);
    // The ground relief: the terrain store, its frame state and its GPU side
    // (the occlusion of the sky is computed on the GPU).
    this.occlusionGpu = settings.tiles.groundRelief.isEnabled ? new GroundReliefOcclusionGpu(device) : undefined;
    const occlusionGpu = this.occlusionGpu;
    this.reliefGpu = new GroundReliefGpu(device, pipelines.reliefLayout, occlusionGpu === undefined ? undefined : (heights, tile, key) => occlusionGpu.compute(heights, tile, key));
    this.engine.registerFlush(() => this.reliefGpu.flush());
    this.engine.register({ name: "GroundRelief", layers: [], encode: () => undefined, frameCommitted: () => this.reliefGpu.frameCommitted() });
    if (settings.tiles.groundRelief.isEnabled) {
      const relief = settings.tiles.groundRelief;
      // A relative template is resolved against the page (`WorkerTilePipeline.loadTerrain`).
      const source = new GroundReliefURLTerrainSource(relief.source.tileURLTemplate, relief.source.encoding, {
        loadTerrain: async (tile, request, signal): Promise<GroundReliefTerrainResponse> => {
          const result = await this.workers.loadTerrain(tile, { tileURLTemplate: request.tileURLTemplate, encoding: request.encoding }, signal);
          if (result.kind === "missing") return result;
          return { kind: "heights", heights: { size: result.size, halves: result.halves, minMetres: result.minMetres, maxMetres: result.maxMetres } };
        },
      });
      this.relief = new GroundReliefRuntime(settings, source, this.reliefGpu);
      this.relief.store.invalidate = () => {
        if (!this.destroyed) this.loop.requestFrame("tileAvailable");
      };
      this.relief.store.onTileLoaded = () => {
        if (this.destroyed) return;
        for (const listener of this.reliefLoadedListeners) listener();
      };
    }
    const placement = new PlacementPipeline(device, {
      colorFormat: gpu.colorFormat,
      depthStencilFormat: gpu.depthStencilFormat,
      sampleCount,
      frameLayout: pipelines.frameLayout,
      drawLayout: pipelines.drawLayout,
      clipDistances: gpu.capabilities.clipDistances,
      reliefLayout: pipelines.reliefLayout,
    });
    const flattening = settings.tiles.groundFlattening;
    this.tileState = { placements: [], renderSurfaceMode: "flat", flatRenderState: { pan: [0, 0], renderMapSize: 1 }, globe: { panX: 0, panY: 0, radius: 1, transition: 1 } };
    this.standingState = { visibleTiles: [], centerWorldMercator: [0.5, 0.5], groundPlacements: [], treePlacements: [], renderSurfaceMode: "flat", flatRenderState: this.tileState.flatRenderState, timeSeconds: 0, projectionView: new Float64Array(16) };
    const tileState = (): TileFrameState => this.tileState;
    const standingState = (): StandingFrameState => this.standingState;
    const sceneState = (): SceneFrameState | undefined => this.sceneState;
    const sceneGpu = { device, colorFormat: gpu.colorFormat, depthStencilFormat: gpu.depthStencilFormat, sampleCount };
    this.starfield = new StarfieldRenderSubsystem(sceneGpu, settings.scene.starfield, sceneState);
    this.engine.register(this.starfield);
    // The ground's shadow mask, in its own pass after the shadow map's.
    this.engine.register(new GroundShadowMaskSubsystem(device, this.shadows.resources));
    // What stands on the flat map: the buildings, then the trees in their
    // layer. Their frame group carries the camera, the fog and the shadows.
    this.standingFrame = new StandingFrame(device, standingPipelines, this.cameraBuffer, this.shadows, this.palette.buffer, GroundFogUniform.byteLength);
    // The scene models, which start the frame's model state over, then the
    // buildings, then the model tiles, which take the height of the
    // buildings they come in over. The buildings read the models drawn once
    // every one of them has updated.
    this.models = new ImmersiveMapModelRuntime({
      gpu,
      pipeline: pipelineContextOf(gpu, sampleCount),
      standingPipelines,
      standingFrame: this.standingFrame,
      settings: () => this.settings,
      controller: options.sceneModels,
      sceneModelFrame: () => ({ ...this.sceneModelFrame!, shadowFrameState: this.shadows.resolvedFrameState }),
      modelTileFrame: () => ({ ...this.modelTileFrame!, standingBuildings: this.buildings.standing, shadowFrameState: this.shadows.resolvedFrameState }),
      requestFrame: () => {
        if (!this.destroyed) this.loop.requestFrame("sceneModelAssetLoaded");
      },
      syncSelection: () => {
        this.selectionHandler.handleFeatureDidChange();
      },
    });
    this.buildingTiles = new BuildingTilesRuntime(
      device,
      () => {
        if (!this.destroyed) this.loop.requestFrame("tileAvailable");
      },
      location.href,
    );
    this.buildings = new BuildingExtrusionSubsystem(
      device,
      standingPipelines,
      this.standingFrame,
      () => this.settings.scene.extrusion,
      standingState,
      () => this.buildingTiles.store,
      this.models.state,
    );
    this.models.register(this.engine, () => this.engine.register(this.buildings));
    // Before the ground of either surface: the planner's decision in the stencil.
    this.placementStencil = new PlacementStencilSubsystem(device, placement, tileState, this.reliefGpu, flattening);
    this.engine.register(this.placementStencil);
    // The far rings' textures, then the vector ground, on either surface:
    // each source paints the ground its mark names, in whatever order.
    this.rasterTiles = new RasterTileSubsystem(device, rasterPipeline, tileState, () => this.baseColors.map, this.reliefGpu, flattening);
    this.rasterization = settings.tiles.rasterization;
    this.resampleRaster = (rasterization) =>
      this.rasterTiles.currentPipeline.resampled({ device, colorFormat: gpu.colorFormat, depthStencilFormat: gpu.depthStencilFormat, sampleCount }, pipelines, rasterization, gpu.capabilities.clipDistances);
    this.engine.register(this.rasterTiles);
    this.engine.register(new FlatMapSurfaceSubsystem(pipelines, tileState, this.reliefGpu));
    // The mountains' shadows, into the shadow map's windows as the buildings'.
    if (this.relief !== undefined) {
      this.reliefCasters = new GroundReliefShadowCasterSubsystem(device, pipelines.drawLayout, this.reliefGpu, flattening, tileState, () => this.shadows.frameState);
      this.engine.register(this.reliefCasters);
    }
    // After the ground shadow mask's subsystem: the trees lay their shadows over its triangle.
    this.treeModels = new TreeModelStore(device, () => this.loop.requestFrame("sceneModelAssetLoaded"));
    this.trees = new TreeSubsystem(
      device,
      standingPipelines,
      this.standingFrame,
      this.treeModels,
      () => this.settings.scene.trees,
      () => this.settings.scene.extrusion.riseSeconds,
      () => this.settings.scene.light,
      (kind) => themeTreePalette(this.settings.data.mapStyle.theme, kind),
      standingState,
      this.buildings.roofs,
      this.models.state,
      (gpu) => {
        for (const resident of this.gpuTiles.values()) {
          if (resident.gpu === gpu) return true;
        }
        return false;
      },
    );
    this.engine.register(this.trees);
    this.engine.register(new GlobeVectorSurfaceSubsystem(spherePipelines, tileState));
    // The layers of the app's data, in a render layer of their own (`appLayers`).
    this.layerRuntime = new ImmersiveMapLayerRuntime({
      controller: options.layers,
      pipeline: { ...pipelineContextOf(gpu, sampleCount), clipDistances: gpu.capabilities.clipDistances, frameLayout: pipelines.frameLayout, drawLayout: pipelines.drawLayout },
      frame: () => this.layerFrame,
      hasSelectionController: () => this.selectionHandler.selectionController !== null,
      requestFrame: () => {
        if (!this.destroyed) this.loop.requestFrame("layerDataLoaded");
      },
      syncSelection: () => this.selectionHandler.syncSelectionWithAvailableObjects(),
      fixedLayers: options.offscreen !== undefined,
    });
    this.layers = this.layerRuntime.controller;
    this.engine.register(this.layerRuntime.subsystem);
    this.globeCaps = new GlobeCapSubsystem(pipelineContextOf(gpu, sampleCount), pipelines, tileState, () => this.baseColors);
    this.engine.register(this.globeCaps);
    this.horizon = new HorizonRenderSubsystem(sceneGpu, sceneState);
    this.engine.register(this.horizon);
    this.endure = options.endure ?? new ImmersiveMapEndureController();
    this.endureWorld = new EndureWorldSubsystem(
      pipelineContextOf(gpu, sampleCount),
      this.endure,
      () =>
        this.endureFrame === undefined
          ? undefined
          : { ...this.endureFrame, shadowFrameState: this.shadows.frameState, resolvedShadowFrameState: this.shadows.resolvedFrameState },
      () => {
        if (!this.destroyed) this.loop.requestFrame("tileAvailable");
      },
      this.shadows.resources,
    );
    this.endureWorld.setModelTilesReflectionEncoder((pass, mirrorPV, mirrorEye, waterClipZ, cameraEye, metersPerUnit) => {
      this.models.modelTiles.encodeReflection(pass, mirrorPV, mirrorEye, waterClipZ, cameraEye, metersPerUnit);
    });
    this.engine.register(this.endureWorld);
    // The labels: the names painted on the map in the world pass, and the
    // screen labels, decided on the CPU after the buildings' rise (the roofs
    // they stand on) and drawn in the overlay.
    // Their atlases are still loading: the subsystems join the engine as
    // they arrive, before any tile lands (`ready`).
    // The glyphs' metrics first: the names are laid out by them, and the tile grid's texts.
    const metricsRead = atlasMetricsLoading.then((metrics) => {
      // The names' glyphs are the system's atlas's where the map draws with it.
      this.atlasEmTexels = this.glyphAtlas === undefined ? metrics.emTexels : { bold: SYSTEM_GLYPH_EM_TEXELS, thin: SYSTEM_GLYPH_EM_TEXELS };
      this.tileGridAtlas = metrics.tileGrid;
      if (!this.destroyed) this.loop.requestFrame("externalStateChanged");
    });
    const labelsAttached = labelGpuLoading === undefined ? undefined : Promise.all([labelGpuLoading, metricsRead]).then(([labelGpu]) => this.attachLabels(labelGpu));
    const pinsAttached = pinsLoading.then((pins) => this.attachPins(pins));
    this.ready = Promise.all([tilesReady, metricsRead, labelsAttached, pinsAttached]).then(() => undefined);
    this.ready.catch(() => undefined);
    // The tile grid, in the overlay over the map's names and under the
    // pins. An export's map shows none: the grid is a tool of the screen.
    this.tileGridRuntime = new ImmersiveMapTileGridRuntime({
      controller: options.offscreen === undefined ? (options.tileGrid ?? null) : null,
      pipeline: { device, colorFormat: gpu.colorFormat, clipDistances: gpu.capabilities.clipDistances, cameraBuffer: this.cameraBuffer, globeBuffer: this.globeBuffer },
      atlas: () => this.tileGridAtlas,
      labelAtlasTexture: () => this.labelGpu?.boldAtlas,
      settings: () => this.settings.tileGrid,
      frame: () => this.tileGridFrame,
      requestFrame: () => {
        if (!this.destroyed) this.loop.requestFrame("externalStateChanged");
      },
    });
    this.engine.register(this.tileGridRuntime.subsystem);
    this.postProcessing = new PostProcessingSubsystem(device, gpu.colorFormat, () => this.engine.postProcessingInput);
    this.engine.register(this.postProcessing);
    this.frameSetup = {
      availability: {
        renderSurfaceMode: "flat",
        labelsEnabled: false,
        pinsEnabled: false,
        debugOverlayEnabled: false,
        starfieldEnabled: !settings.scene.space.isTransparent,
        sceneModelsEnabled: false,
        appLayersEnabled: false,
        tileGridEnabled: false,
      },
      clearColor: { r: 0, g: 0, b: 0, a: 0 },
      sampleCount,
      fxaa: planRenderFrameOutput(settings.postProcessing.fxaaEnabled, sampleCount).includesPostProcessingPass,
    };

    // The render loop, the camera and the gestures (the Swift view's runtime graph).
    const offscreen = options.offscreen;
    this.loop = new RenderLoopDriver({
      configuration: settings.renderLoop,
      renderFrame: (now) => this.drawFrame(now),
      // An export's map draws when the export asks: its loop is told of the
      // requests and never scheduled.
      ...(offscreen === undefined
        ? {}
        : { scheduler: { requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined }, now: offscreen.now, onFrameRequested: offscreen.onFrameRequested }),
    });
    this.controlZones = new ControlZones(settings.camera.controlZones, settings.controls.isHidden);
    this.camera = options.cameraController ?? new ImmersiveMapCameraController();
    this.cameraRuntimes = createImmersiveMapCameraRuntimes({
      settings,
      initialCameraPosition: options.camera === undefined ? null : cameraPositionFromOption(options.camera),
      cameraController: this.camera,
      render: this.loop,
      controls: this.controlZones,
      viewportSize: () => (offscreen === undefined ? [canvas.clientWidth, canvas.clientHeight] : [offscreen.width / offscreen.pixelsPerPoint, offscreen.height / offscreen.pixelsPerPoint]),
      ...(offscreen === undefined ? {} : { now: offscreen.now }),
    });
    this.camera.attachProjectionHost(this.cameraRuntimes.cameraRuntime, {
      project: (coord, altitudeMeters) => this.projectCoordinate(coord, altitudeMeters),
      unproject: (point) => this.unprojectPoint(point),
    });
    this.controlZones.attach(this.cameraRuntimes);
    const cameraControls = options.cameraControls === true ? {} : options.cameraControls === false ? undefined : options.cameraControls;
    if (cameraControls !== undefined && cameraControls.isEnabled !== false && offscreen === undefined) {
      this.cameraControlPanel = new ImmersiveMapCameraControlPanel({
        container: options.container,
        camera: this.camera,
        ...(options.camera === undefined ? {} : { initialCameraPosition: cameraPositionFromOption(options.camera) }),
        maximumPitch: cameraControls.maximumPitch ?? settings.camera.maximumPitch,
      });
      // Hidden with the controls, and shown again in place (`ControlsSettings.isHidden`).
      this.cameraControlPanel.setEnabled(!settings.controls.isHidden);
    }
    this.gestures = new MapGestureController({
      surface: canvas,
      host: this.cameraRuntimes,
      controlZones: this.controlZones,
      onTap: (point) => this.handleMapTap({ x: point[0], y: point[1] }),
      isTapClaimed: (kind) => this.selectionHandler.isClaimed(kind),
      onClaimedTap: (kind, point) => this.handleClaimedTap(kind, { x: point[0], y: point[1] }),
      hasLongPressListeners: () => this.longPressListeners.size > 0,
      onLongPress: (point) => this.handleLongPress({ x: point[0], y: point[1] }),
    });
    this.selectionHandler = new ImmersiveMapSelectionHandler(
      {
        get contentsScale(): number {
          return canvas.clientWidth > 0 ? canvas.width / canvas.clientWidth : devicePixelRatio;
        },
        requestFrame: () => this.requestFrame(),
      },
      this.selectableFeatures,
    );
    this.selectionHandler.syncController(options.selection ?? null);

    // The pins: the renderer over the controller (the Swift
    // `ImmersiveMapPinRuntime`), drawn in the overlay over the labels, and
    // the first of the features a tap asks.
    // Their pipelines are still compiling (`attachPins`): the controller takes the app's pins meanwhile.
    this.pins = options.pins ?? new ImmersiveMapPinsController();
    this.pins.setChangeHandler(() => {
      if (this.destroyed) return;
      this.selectionHandler.handleFeatureDidChange();
      this.loop.requestFrame("externalStateChanged");
    }, this);
    this.pins.markSnapshotDirty();
    const pins = this.pins;
    this.pinSelection = new PinSelection({ pin: (id) => pins.pin(id), updatePinSelection: (id, isSelected) => pins.update(id, { isSelected }) });
    this.pinSelection.tapAction = (event) => {
      for (const listener of this.pinTapListeners) listener(event);
    };
    this.selectableFeatures.unshift(this.pinSelection);
    this.pickDataProviders.push(() => this.pinsRenderer?.selectionSnapshot.withFrameIndex(this.frameNumber) ?? null);
    // The layers, after the pins: a pin over a shape takes the tap first.
    // The scene models after the pins and before the layers, as the Swift graph orders them.
    this.models.selection.tapAction = (event) => {
      for (const listener of this.sceneModelTapListeners) listener(event);
    };
    this.selectableFeatures.push(this.models.selection);
    this.pickDataProviders.push(() => this.models.pickData());
    this.selectableFeatures.push(this.layerRuntime.selection);
    this.pickDataProviders.push(() => this.layerRuntime.pickData());
    // The grid lies on the ground under everything else: the last a tap asks.
    this.selectableFeatures.push(this.tileGridRuntime.selection);
    this.pickDataProviders.push(() => this.tileGridRuntime.pickData());

    this.startTiles(workers);

    // The drawable follows the canvas's size in device pixels.
    this.resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      [canvas.width, canvas.height] = drawableSize(entry, devicePixelRatio);
      this.controlZones.layout(canvas.clientWidth, canvas.clientHeight);
      this.loop.requestFrame();
    });
    // An export's canvas keeps the export's size: a detached element reports a zero box.
    if (options.offscreen === undefined) observeDrawableSize(this.resizeObserver, canvas);
    // Any click/touch on the canvas resets the 10-second idle pause timer.
    canvas.addEventListener("pointerdown", () => {
      if (!this.destroyed) this.loop.noteUserActivity();
    }, { signal: this.abort.signal, passive: true });
    // A hidden page parks the loop immediately (0 fps), and showing it again resumes what accumulated.
    document.addEventListener("visibilitychange", () => this.loop.setParked(document.hidden), { signal: this.abort.signal });
    this.loop.setParked(document.hidden);
    // A load that failed waits out a pause that grows with each failure, up to a minute offline:
    // the network coming back ends the pauses of the loads that failed for want of it. It only
    // hastens a retry. Nothing is held back while the browser says it is offline, which it also
    // says of a tile server on the same machine.
    globalThis.addEventListener?.("online", () => this.networkDidReturn(), { signal: this.abort.signal });
    void device.lost.then((info) => {
      if (this.destroyed) return;
      console.error(`ImmersiveMap lost its WebGPU device: ${info.message}`);
      this.loop.stop();
      options.onDeviceLost?.({ reason: info.reason ?? "unknown", message: info.message });
    });
    this.endureHost = {
      requestFrame: () => {
        if (!this.destroyed) this.loop.requestFrame("externalStateChanged");
      },
      syncEngineEnvironment: (env) => {
        if (this.destroyed) return;
        if (options.onEndureEnvironmentSync !== undefined) {
          options.onEndureEnvironmentSync(env);
        } else {
          this.applyLiveSettings(applyEndureEnvironmentToSettings(this.settings, env));
        }
      },
      syncHiddenBuildings: (hiddenIds, coveredTiles) => {
        this.models.state.appHiddenOsmIds = hiddenIds;
        this.models.state.proceduralCoveredTiles = coveredTiles;
      },
      syncEndureTreeSuppression: (coveredZ15Tiles, sparseFootprints) => {
        this.models.state.setEndureTreeSuppression(coveredZ15Tiles, sparseFootprints);
      },
      syncContinuousRendering: (active) => {
        if (!this.destroyed) this.loop.setContinuousRendering(active);
      },
      syncAmbientRendering: (active) => {
        if (!this.destroyed) this.loop.setAmbientRendering(active);
      },
      pick: (screenX, screenY) => this.endureWorld.pick(screenX, screenY),
      pickMvtRoutes: (screenX, screenY, radiusPx) => this.endureWorld.pickMvtRoutes(screenX, screenY, radiusPx),
      setStylePreset: async (preset) => {
        if (this.destroyed) return;
        if (options.onEndureStylePreset !== undefined) {
          await options.onEndureStylePreset(preset);
        } else {
          this.applyLiveSettings(ImmersiveMapSettings.of(endureStyleBytes(preset)));
        }
      },
      getGpuBytes: () => this.endureWorld.getGpuBytes(),
      getGpuStats: () => this.endureWorld.getGpuStats(),
      getBuildingAndWaterGpuBytes: () => this.endureWorld.getBuildingAndWaterGpuBytes(),
      debugGroundContactError: () => this.endureWorld.debugGroundContactError(),
      isPipelinesReady: () => this.isEndurePipelinesReady(),
      whenPipelinesReady: () => this.whenEndurePipelinesReady(),
      onBeforeFrame: (cb) => this.loop.onBeforeFrame(cb),
    };
    this.endure.attachHost(this.endureHost);
    if (options.tourVideoRecorder) this.tourVideoRecorder = options.tourVideoRecorder;
    this.loop.requestFrame();
  }

  /** The tiles: the loader over the workers, the store whose residents hold the GPU tiles, the working set over both. */
  /** The labels' GPU resources, loaded: the names painted on the map and the screen labels are drawn from here on. */
  private attachLabels(labelGpu: LabelGpu): void {
    if (this.destroyed) {
      labelGpu.destroy();
      return;
    }
    const settings = this.settings;
    this.labelGpu = labelGpu;
    // On the relief the road names' paths are cut at the flattening's grid, as the roads are.
    const flattensFrom = settings.tiles.groundRelief.isEnabled ? resolvedGroundFlatteningFromTileZoom(settings.tiles) : null;
    this.labelPrepare = new BaseLabelPrepare(settings.data.labels, (zoom) =>
      flattensFrom === null || zoom < flattensFrom ? undefined : 4096 / groundFlatteningGrid(settings.tiles.groundFlattening, zoom),
    );
    this.engine.register(new SurfaceLabelSubsystem(labelGpu, () => this.surfaceLabelFrame));
    const labelInput = (): LabelFrameInput | undefined =>
      this.labelInput === undefined ? undefined : { ...this.labelInput, roofs: this.buildings.roofs, roofsSignature: this.buildings.roofsSignature };
    this.engine.register(new ScreenLabelSubsystem(labelGpu, this.labelPrepare, labelInput, () => this.labelDraw));
    this.loop.requestFrame("externalStateChanged");
  }

  /** The pins' GPU resources, loaded: the pins the controller holds are drawn from here on. */
  private attachPins(pins: PinResources): void {
    if (this.destroyed) {
      pins.gpu.destroy();
      return;
    }
    this.pinsGpu = pins.gpu;
    this.pinShape = pins.shape;
    this.pinsRenderer = new PinsRenderer(this.settings.pins, this.settings.data.labels.base, pins.gpu, pins.shape);
    this.engine.register(new PinRenderSubsystem(() => this.pinsRenderer!, () => this.pins, () => this.pinFrame));
    this.pins.markSnapshotDirty();
    this.selectionHandler.handleFeatureDidChange();
    this.loop.requestFrame("externalStateChanged");
  }

  private startTiles(workers: WorkerTilePipeline): void {
    // A tile lands once what draws it is there.
    workers.landing = this.ready;
    const network = this.settings.tiles.network;
    this.loader = new TileLoader<DownloadHandle>(workers, {
      maxConcurrentFetches: network.maxConcurrentFetches,
      adaptivePacing: true,
      pendingRequestQueueCapacity: network.pendingRequestQueueCapacity,
      maxConcurrentPrepares: this.settings.tiles.parsing.maximumConcurrentParses,
      maxConcurrentDiskLoads: defaultMaxConcurrentDiskLoads,
    });
    this.loader.onFrameNeeded = () => this.loop.requestFrame("tileRetryDue");
    workers.onParsed = (tile, timings) => this.parseTimes.set(tileKey(tile), timings.parse);
    workers.materialize = (tile, prepared) => this.materialize(tile, prepared);
    const glyphAtlas = this.glyphAtlas;
    if (glyphAtlas !== undefined) {
      glyphAtlas.draw = (glyphs) => workers.drawGlyphs(glyphs);
    }
    this.store = new TileWorkingSetStore<MapTile>({
      byteSize: (resident) => resident.gpu.byteLength,
      trace: (event) => {
        if (event.kind === "release" || event.kind === "removeAll" || (event.kind === "insert" && event.replaced)) this.storeReleased = true;
      },
    });
    this.workingSet = new TileWorkingSet<MapTile>({
      store: this.store,
      loader: this.loader,
      terrainDemand: this.relief?.store,
      treesMinimumTileZoom: TreeCoveragePlanner.minimumSourceZoom(this.settings),
    });
    this.buildingTiles.connect(workers, this.settings);
    workers.onArchiveDepth = (maxZoom) => {
      if (this.destroyed || !this.archiveDepths.observe(maxZoom, this.archiveRevision)) return;
      const next = this.settings.resolvingArchiveDepth(maxZoom);
      // Only a depth that moves the planning rebuilds anything, as the Swift
      // settings planner decides: a first session that read the depth it
      // assumed keeps its workers.
      // The map applies the depth as settings, which the planner reads.
      if (this.onArchiveDepthChange !== undefined) this.onArchiveDepthChange(next);
      else if (resolvedMaximumZoomLevel(next.tiles) === resolvedMaximumZoomLevel(this.settings.tiles)) this.currentSettings = next;
      else this.rebuildTiles(next);
    };
  }

  /**
   * The archive turned out deeper or shallower than the depth the map was
   * planned by: the coverage, the parse (the trees' deepest zoom, the
   * ground flattening) and the disk cache's namespace all follow it, so the
   * workers and every tile are rebuilt under the corrected settings, as the
   * Swift host re-applies its settings on `TileArchiveDepths.didChange`.
   * The map takes this path too for a settings change that only the tile
   * workers read (`resolveSettingsRebuild`): the style's prepared part, the
   * parse, the cache and the overview, live settings applied with it.
   *
   * Nothing goes blank meanwhile. The new workers start while the old ones
   * keep the map going (on a tablet a worker takes a second or more to
   * start), then the two swap at once: the old loads stop with their
   * workers, and the tiles the map holds stay drawn as stale stand-ins
   * (`TileWorkingSetStore.insertStale`), each until its replacement lands.
   * The terrain stays: the style does not change it.
   */
  rebuildTiles(settings: ImmersiveMapSettings): void {
    this.currentSettings = settings;
    const previous = this.rebuilding ?? Promise.resolve();
    this.rebuilding = previous.then(async () => {
      if (this.destroyed) return;
      const workers = makeWorkerPipeline(this.settings, this.glyphs, this.workerCount);
      try {
        await workers.ready;
      } catch (error) {
        workers.destroy();
        console.error(`ImmersiveMap could not restart its tile workers: ${String(error)}`);
        return;
      }
      if (this.destroyed) {
        workers.destroy();
        return;
      }
      const kept = [...this.store.residentTiles().values()];
      this.loader.cancelAll();
      this.workers.destroy();
      // The labels let go of the tiles too: every one is made again.
      this.labelPrepare?.reset();
      this.labelInput = undefined;
      this.surfaceLabelFrame = undefined;
      this.parseTimes.clear();
      this.workers = workers;
      this.startTiles(workers);
      // The new store starts with the old tiles, stale: drawn where they were, asked for again.
      for (const resident of kept) this.store.insertStale(resident);
      this.loop.requestFrame("externalStateChanged");
    });
  }

  /**
   * @internal Settings the plan applies in place (`resolveSettingsRebuild`
   * said `live`), the Swift `RenderFrameEngine.applySettings` with the
   * host's runtimes: the camera and its animations, the render loop, the
   * control zones and the camera panel, the frame's pass plan (the
   * starfield behind a transparent space, FXAA), and the next frame reads
   * everything else off the settings.
   */
  applyLiveSettings(settings: ImmersiveMapSettings): void {
    if (this.destroyed) return;
    this.currentSettings = settings;
    const { cameraRuntime, cameraAnimationRuntime } = this.cameraRuntimes;
    cameraRuntime.updateSettings(settings);
    cameraAnimationRuntime.updateSettings();
    this.loop.applyConfiguration(settings.renderLoop);
    this.controlZones.applyControlZones(settings.camera.controlZones, settings.controls.isHidden);
    this.cameraControlPanel?.setEnabled(!settings.controls.isHidden);
    this.frameSetup.availability.starfieldEnabled = !settings.scene.space.isTransparent;
    this.engine.setTransparent(settings.scene.space.isTransparent);
    this.frameSetup.fxaa = planRenderFrameOutput(settings.postProcessing.fxaaEnabled, this.frameSetup.sampleCount).includesPostProcessingPass;
    this.relief?.applySettings(settings);
    this.labelPrepare?.adopt(settings.data.labels);
    this.adoptPinSettings(settings);
    this.models.applySettings(settings);
    this.buildingTiles.applySettings(settings);
    this.adoptRasterization(settings.tiles.rasterization);
    if (settings.data.labels.isEnabled) this.labelsFadedOut = false;
    this.loop.requestFrame("externalStateChanged");
  }

  /**
   * Pin settings other than the shape, applied to the open map: the pins
   * are drawn by a new renderer over the same pipelines, their atlases made
   * again at the new sizes on the next pin. A change of shape builds the
   * pipelines again (`resolveSettingsRebuild`).
   */
  private adoptPinSettings(settings: ImmersiveMapSettings): void {
    const gpu = this.pinsGpu;
    const renderer = this.pinsRenderer;
    if (gpu === undefined || renderer === undefined || this.pinShape === undefined || renderer.settings === settings.pins) return;
    if (deepEqual(renderer.settings, settings.pins)) return;
    gpu.resetAtlases();
    this.pinsRenderer = new PinsRenderer(settings.pins, settings.data.labels.base, gpu, this.pinShape);
    this.pins.markSnapshotDirty();
    this.selectionHandler.handleFeatureDidChange();
  }

  /**
   * Rasterization settings applied to the open map: the raster tiles' draws
   * compile again for the new sampling while the tiles draw on with the
   * last, and the two swap once the new ones are compiled. The textures
   * drawn stay.
   */
  private adoptRasterization(rasterization: ImmersiveMapSettings["tiles"]["rasterization"]): void {
    if (deepEqual(rasterization, this.rasterization)) return;
    this.rasterization = rasterization;
    const pipeline = this.resampleRaster(rasterization);
    void pipeline.ready.then(
      () => {
        // A later change, or the map gone, wins over this one.
        if (this.destroyed || this.rasterization !== rasterization) return;
        this.rasterTiles.replacePipeline(pipeline);
        this.loop.requestFrame("externalStateChanged");
      },
      (error: unknown) => console.error(`ImmersiveMap could not sample its raster tiles anew: ${String(error)}`),
    );
  }

  /** @internal Where a renderer built in this one's place opens its camera (the Swift `cameraPositionForRendererRecreation`). */
  cameraPositionForRecreation(): ImmersiveMapCameraPosition | null {
    const runtime = this.cameraRuntimes.cameraRuntime;
    return runtime.cameraPositionForRendererRecreation() ?? runtime.currentCameraPosition();
  }

  /** The loader's observer while the debug panel shows: the tile status, and the tile trace while one records. */
  private debugLoaderObserver(hooks: ImmersiveMapDebugFrameHooks): TileLoaderStatusObserver {
    if (!hooks.tileTraceRecorder.isRecording) return hooks.tileLoadingStatus;
    if (this.tracingObserver?.recorder !== hooks.tileTraceRecorder) this.tracingObserver = { recorder: hooks.tileTraceRecorder, observer: new TileTraceLoaderObserver(hooks.tileTraceRecorder, hooks.tileLoadingStatus) };
    return this.tracingObserver.observer;
  }

  /** The label prepare's boxes and road label tiles for the debug report, the boxes turned to the projector's space (y up). */
  private debugLabelReport(drawHeight: number): Pick<DebugFrameReport, "labelBoxes" | "activeRoadLabelTiles"> {
    const prepare = this.labelPrepare;
    const controls = this.debugHooks?.controls.snapshot();
    if (prepare === undefined || controls === undefined) return {};
    const toBox = (box: LabelDebugBox): DebugLabelBox => ({
      center: [(box.minX + box.maxX) * 0.5, drawHeight - (box.minY + box.maxY) * 0.5],
      halfSize: [(box.maxX - box.minX) * 0.5, (box.maxY - box.minY) * 0.5],
      isVisible: box.isVisible,
    });
    const boxes = prepare.debugBoxes === undefined ? undefined : prepare.lastDebugBoxes;
    return {
      ...(boxes === undefined ? {} : { labelBoxes: { boxes: boxes.boxes.map(toBox), roadBoxes: boxes.roadBoxes.map(toBox) } }),
      ...(controls.roadLabelTilesEnabled ? { activeRoadLabelTiles: prepare.activeRoadLabelTiles } : {}),
    };
  }

  /** @internal The debug panel's surface switch: the camera's animations end, and the globe and the flat map trade places. */
  switchRenderModeForDebug(): void {
    this.cameraRuntimes.cameraAnimationRuntime.cancelAnimations();
    this.cameraRuntimes.cameraRuntime.switchRenderMode();
  }

  // MARK: Public API

  /** The settings the map runs by: the ones it was built with, the archive's depth resolved. */
  get settings(): ImmersiveMapSettings {
    return this.currentSettings;
  }

  /** Where the camera is now. */
  get view(): MapView {
    const position = this.cameraRuntimes.cameraRuntime.currentCameraPosition();
    return position === null ? { center: [0, 0], zoom: 0, bearing: 0, pitch: 0 } : viewFromCameraPosition(position);
  }

  /** Puts the camera there at once: what the view leaves out stays as it is. `camera.fly` animates instead. */
  set view(view: Partial<MapView>) {
    const runtime = this.cameraRuntimes.cameraRuntime;
    const current = runtime.currentCameraPosition();
    const position: ImmersiveMapCameraPosition = cameraPositionFromOption(view, current ?? undefined);
    runtime.setCameraPosition(position);
    // Setting the view is a jump: an app that sets it every frame drives the
    // camera, and the loop keeps the interaction rate for a grace period, as
    // `ImmersiveMapCameraController.jump` does (the Swift externalCameraDrive).
    runtime.noteExternalCameraDrive();
  }

  /** Every drawn frame. Returns the function that stops the listening. */
  onFrame(listener: (event: FrameEvent) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  /** Every tile that lands on the GPU. Returns the function that stops the listening. */
  onTileLoaded(listener: (event: TileLoadedEvent) => void): () => void {
    this.tileListeners.add(listener);
    return () => this.tileListeners.delete(listener);
  }

  /**
   * The country around the point the camera looks at, mountains or a plain,
   * read off the relief's own heights, whenever it changes
   * (`ImmersiveMapTerrainSurroundings`): `null` while the map is off the
   * terrain. Returns the function that stops the listening.
   */
  onTerrainSurroundingsChange(listener: (surroundings: ImmersiveMapTerrainSurroundings | null) => void): () => void {
    this.surroundingsListeners.add(listener);
    return () => this.surroundingsListeners.delete(listener);
  }

  /** The reading of the last frame, `null` off the terrain. */
  get terrainSurroundings(): ImmersiveMapTerrainSurroundings | null {
    return this.lastSurroundings;
  }

  /**
   * The terrain height in metres at `(longitude, latitude)` in degrees,
   * bilinearly sampled from the finest loaded relief tile covering the point.
   * Returns `undefined` if relief is disabled or no tile covers the coordinate yet.
   */
  elevation(longitude: number, latitude: number): number | undefined {
    return this.relief?.elevation(longitude, latitude);
  }

  /** Every terrain tile that lands in the relief store. Returns the function that stops the listening. */
  onReliefLoaded(listener: () => void): () => void {
    this.reliefLoadedListeners.add(listener);
    return () => this.reliefLoadedListeners.delete(listener);
  }

  private publishTerrainSurroundings(surroundings: ImmersiveMapTerrainSurroundings | null): void {
    if (terrainSurroundingsEqual(surroundings, this.lastSurroundings)) return;
    this.lastSurroundings = surroundings;
    for (const listener of this.surroundingsListeners) listener(surroundings);
  }

  /**
   * The selection controller the map reports to and takes commands from,
   * null for none: without one a tap selects nothing, and the tap events
   * (`onPinTap`, `onLayerTap`) still arrive.
   */
  get selection(): ImmersiveMapSelectionController | null {
    return this.selectionHandler.selectionController;
  }

  set selection(controller: ImmersiveMapSelectionController | null) {
    this.selectionHandler.syncController(controller);
  }

  /**
   * A tap on the map, in CSS pixels of the canvas: the selectable features
   * first (the Swift `ImmersiveMapTapHandler`), and when none takes it, the
   * camera's background tap. A tap on a control zone never reaches here.
   */
  /**
   * Every tap on a pin, also on one already selected, with or without a
   * selection controller. Returns the function that stops the listening.
   */
  onPinTap(listener: (event: ImmersiveMapPinTapEvent) => void): () => void {
    this.pinTapListeners.add(listener);
    return () => this.pinTapListeners.delete(listener);
  }

  /**
   * Every tap on a shape of a layer the map shows (`ImmersiveMapLayerTapEvent`),
   * also on one already selected, with or without a selection controller.
   * While one listens, the shapes of the drawn layers are kept for the taps.
   * Returns the function that stops the listening.
   */
  onLayerTap(listener: (event: ImmersiveMapLayerTapEvent) => void): () => void {
    return this.layerRuntime.onLayerTap(listener);
  }

  /** The app's 3D models at coordinates (`ImmersiveMapSceneModelsController`): `map.sceneModels.set([...])`. */
  get sceneModels(): ImmersiveMapSceneModelsController {
    return this.models.controller;
  }

  /**
   * Every tap on a scene model (`ImmersiveMapSceneModelTapEvent`), also on
   * one already selected, with or without a selection controller. Returns
   * the function that stops the listening.
   */
  onSceneModelTap(listener: (event: ImmersiveMapSceneModelTapEvent) => void): () => void {
    this.sceneModelTapListeners.add(listener);
    return () => this.sceneModelTapListeners.delete(listener);
  }

  /**
   * Fires on a 500ms touch long-press (or unclaimed secondary mouse click) with
   * both the geographic `{ lng, lat }` and CSS pixel `{ x, y }`. Returns the
   * unsubscribe function.
   */
  onLongPress(listener: (event: ImmersiveMapLongPressEvent) => void): () => void {
    this.longPressListeners.add(listener);
    return () => this.longPressListeners.delete(listener);
  }

  /**
   * Projects geographic `{ lng, lat, altitudeMeters? }` (degrees, optional
   * metres above ground surface) to CSS pixels `{ x, y }` (top-left origin).
   */
  projectCoordinate(
    coord: { readonly lng: number; readonly lat: number; readonly altitudeMeters?: number },
    altitudeMeters?: number,
  ): { readonly x: number; readonly y: number } | null {
    const resolved = this.currentProjectionConstants();
    if (resolved === null) return null;
    return projectCoordinateToCssPixels(
      coord,
      altitudeMeters,
      resolved.constants,
      resolved.scale,
      this.tileState.relief,
      this.sceneModelFrame?.tileZoomLevel,
    );
  }

  /** Unprojects CSS pixels `{ x, y }` (top-left origin) to geographic `{ lng, lat }` (degrees). */
  unprojectPoint(point: { readonly x: number; readonly y: number }): { readonly lng: number; readonly lat: number } | null {
    const resolved = this.currentProjectionConstants();
    if (resolved === null) return null;
    const drawHeight = resolved.constants.viewport[1];
    const pixel: [number, number] = [point.x * resolved.scale, drawHeight - point.y * resolved.scale];
    const placed = GeoScreenPlaceMath.place(pixel, resolved.constants);
    if (placed === undefined) return null;
    const coord = LayerPickMath.coordinateOfWorld(placed.world);
    if (!Number.isFinite(coord.longitude) || !Number.isFinite(coord.latitude)) return null;
    return { lng: coord.longitude, lat: coord.latitude };
  }

  private currentProjectionConstants(): { readonly constants: GeoScreenProjectionFrameConstants; readonly scale: number } | null {
    const { width, height } = this.canvas;
    if (!(width > 0) || !(height > 0)) return null;
    const { cameraRuntime } = this.cameraRuntimes;
    const renderCamera = cameraRuntime.renderCamera;
    if (renderCamera === null) return null;
    const presentation = cameraRuntime.presentationStateResolver.resolve(renderCamera.currentCameraState());
    const cameraFrame = renderCamera.makeFrameState(width, height, presentation.presentationState.transition);
    if (cameraFrame === null) return null;
    const scale = this.offscreen !== undefined
      ? this.offscreen.pixelsPerPoint
      : this.canvas.clientWidth > 0
        ? width / this.canvas.clientWidth
        : devicePixelRatio;
    const constants = new GeoScreenProjectionFrameConstants(
      width,
      height,
      { matrix: cameraFrame.cameraMatrices.projectionView, eye: cameraFrame.cameraEye },
      presentation,
    );
    return { constants, scale: Math.max(scale, 0.5) };
  }

  private handleLongPress(point: ImmersiveMapScreenPoint): void {
    if (this.longPressListeners.size === 0) return;
    const coordinate = this.unprojectPoint(point);
    if (coordinate === null) return;
    const event: ImmersiveMapLongPressEvent = { coordinate, point: { x: point.x, y: point.y } };
    for (const listener of [...this.longPressListeners]) listener(event);
  }

  private handleMapTap(point: ImmersiveMapScreenPoint): void {
    if (this.selectionHandler.handleMapTap(point) === "background") this.cameraRuntimes.cameraRuntime.notifyMapBackgroundTap();
  }

  /** A double tap or a secondary tap a feature has claimed (the tile grid, by its settings). */
  private handleClaimedTap(kind: "double" | "secondary", point: ImmersiveMapScreenPoint): void {
    this.selectionHandler.handleMapTap(point, kind);
  }

  /**
   * The app's handle on the tile grid, null for none: attaching one shows
   * the grid, and null takes it away (`ImmersiveMapTileGridController`).
   */
  get tileGrid(): ImmersiveMapTileGridController | null {
    return this.tileGridRuntime.tileGridController;
  }

  set tileGrid(controller: ImmersiveMapTileGridController | null) {
    if (this.offscreen === undefined) this.tileGridRuntime.attach(controller);
  }

  /**
   * The recorder whose tour exports draw this map (the Swift
   * `tourVideoRecorder(_:)` modifier): the export takes the map's settings,
   * camera, pins, layers and annotations as they are when it starts, and
   * renders offscreen while this map stays interactive. Null detaches it.
   */
  get tourVideoRecorder(): ImmersiveMapTourVideoRecorder | null {
    return this.attachedTourVideoRecorder;
  }

  set tourVideoRecorder(recorder: ImmersiveMapTourVideoRecorder | null) {
    if (recorder === this.attachedTourVideoRecorder) return;
    this.attachedTourVideoRecorder?.detachRuntime(this);
    this.attachedTourVideoRecorder = recorder;
    recorder?.attachRuntime(this, {
      currentSettings: () => this.settings,
      currentCameraPosition: () => this.cameraRuntimes.cameraRuntime.currentCameraPosition(),
      currentPinsController: () => this.pins,
      currentLayersController: () => this.layers,
      currentAnnotationContent: () => this.annotations.exportContent(),
    });
  }

  /**
   * A still of this map, a PNG unless `options.type` says otherwise (the
   * Swift `ImmersiveMapStillRecorder` handed this map's settings, camera,
   * pins and layers): rendered offscreen at the configuration's size and
   * scale once the scene settled, while this map stays as it is. The camera
   * is this map's unless `options.camera` names another.
   */
  captureStill(options: Omit<ImmersiveMapStillCaptureOptions, "settings" | "pins" | "layers" | "sceneModels"> & ImmersiveMapStillEncoding = {}): Promise<Blob> {
    const camera = options.camera ?? this.cameraRuntimes.cameraRuntime.currentCameraPosition() ?? undefined;
    return new ImmersiveMapStillRecorder().capture({
      ...options,
      settings: this.settings,
      pins: this.pins,
      layers: this.layers,
      sceneModels: this.models.controller.models(),
      ...(camera === undefined ? {} : { camera }),
    });
  }

  /**
   * @internal One frame of an export's map at `time` seconds of its scene
   * clock: what the frame left to settle, `undefined` when it could not draw
   * (the camera not ready). The frame is in the canvas until the task ends.
   */
  renderOffscreenFrame(time: number): OffscreenFrameReport | undefined {
    this.offscreenReport = undefined;
    if (this.destroyed || this.offscreen === undefined) return undefined;
    this.loop.invokeBeforeFrame(time);
    if (!this.drawFrame(time)) return undefined;
    return this.offscreenReport;
  }

  /** @internal The camera an export drives (`TourVideoTimelineDriver`), with the presentation its constraints come from. */
  get exportCamera(): { readonly renderCamera: FrameCameraStateResolver | null; readonly presentationStateResolver: MapPresentationStateController; readonly runtime: ImmersiveMapCameraRuntime } {
    const runtime = this.cameraRuntimes.cameraRuntime;
    return { renderCamera: runtime.renderCamera, presentationStateResolver: runtime.presentationStateResolver, runtime };
  }

  /** Asks for one frame, for state the map cannot see change. */
  requestFrame(): void {
    if (!this.destroyed) this.loop.requestFrame("externalStateChanged");
  }

  /** Alias for `requestFrame()`: wakes the render loop and resets the 10-second idle pause timer. */
  requestRender(): void {
    this.requestFrame();
  }

  /** Lightweight render-loop pacing and resident GPU memory/resource counters (`0` after `destroy()`). */
  getRenderStats(): ImmersiveMapRenderStats {
    if (this.destroyed) {
      return {
        frameCount: this.frameNumber,
        renderTier: "paused",
        targetFramesPerSecond: 0,
        isLoopRunning: false,
        isParked: true,
        isIdlePaused: false,
        gpuMemoryBytes: 0,
        endureGpuBytes: 0,
        tileGpuBytes: 0,
        bufferCount: 0,
        textureCount: 0,
        tileCount: 0,
        listenerCount: 0,
      };
    }
    let tileGpuBytes = 0;
    for (const tile of this.gpuTiles.values()) tileGpuBytes += tile.gpu.byteLength;
    const endureGpuBytes = this.endureWorld.getGpuBytes();
    const endureCounts = this.endureWorld.getGpuResourceCounts();
    // 4 frame uniform buffers + palette buffer + starfield/horizon buffers + frameEngine + tile buffers + Endure buffers
    const bufferCount = 4 + 1 + 4 + this.engine.bufferCount + this.gpuTiles.size + endureCounts.bufferCount;
    const textureCount = this.engine.textureCount + endureCounts.textureCount;
    const tileCount = this.gpuTiles.size + endureCounts.tileCount;
    // visibilitychange + online + pointerdown + 9 gesture listeners on canvas
    const listenerCount = 3 + 9;
    return {
      frameCount: this.frameNumber,
      renderTier: this.loop.pacing.renderTier,
      targetFramesPerSecond: this.loop.pacing.targetFramesPerSecond,
      isLoopRunning: this.loop.isRunning,
      isParked: this.loop.pacing.isParkedState,
      isIdlePaused: this.loop.pacing.isIdlePaused,
      gpuMemoryBytes: tileGpuBytes + endureGpuBytes,
      endureGpuBytes,
      tileGpuBytes,
      bufferCount,
      textureCount,
      tileCount,
      listenerCount,
    };
  }

  /** True once all Endure WebGPU render pipelines have finished async prewarming. */
  isEndurePipelinesReady(): boolean {
    return !this.destroyed && this.endureWorld.isEndurePipelinesReady();
  }

  /** Resolves once all Endure WebGPU render pipelines have finished async prewarming. */
  whenEndurePipelinesReady(): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    return this.endureWorld.whenEndurePipelinesReady();
  }

  /**
   * @internal Destroys the active WebGPU device without marking the renderer destroyed,
   * exercising the real `device.lost` -> `loop.stop()` -> `onDeviceLost` path for testing.
   */
  debugTriggerDeviceLoss(): boolean {
    if (this.destroyed) return false;
    this.gpu.device.destroy();
    return true;
  }

  /** Alias for `destroy()`. */
  dispose(): void {
    this.destroy();
  }

  /** Tears everything down: the loop, the listeners, the workers, the GPU resources and the canvas. */
  /** The network is back after being away: the tiles, the terrain, the models and the buildings that failed without it are asked again. */
  private networkDidReturn(): void {
    if (this.destroyed) return;
    // The loader is made once the workers are: an event before that finds nothing waiting.
    (this.loader as TileLoader<DownloadHandle> | undefined)?.networkDidReturn();
    this.relief?.store.networkDidReturn();
    (this.models as ImmersiveMapModelRuntime | undefined)?.networkDidReturn();
    (this.buildingTiles as BuildingTilesRuntime | undefined)?.networkDidReturn();
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cameraControlPanel?.destroy();
    this.attachedTourVideoRecorder?.detachRuntime(this);
    this.loop.destroy();
    this.abort.abort();
    this.resizeObserver.disconnect();
    this.gestures.detach();
    this.controlZones.attach(null);
    this.cameraRuntimes.cameraAnimationRuntime.cancelAnimations();
    this.cameraRuntimes.cameraRuntime.detachController();
    this.frameListeners.clear();
    this.tileListeners.clear();
    this.surroundingsListeners.clear();
    this.reliefLoadedListeners.clear();
    this.selectionHandler.syncController(null);
    this.pins.clearChangeHandler(this);
    this.pinTapListeners.clear();
    this.pinsGpu?.destroy();
    this.relief?.destroy();
    this.reliefCasters?.destroy();
    this.occlusionGpu?.destroy();
    this.reliefGpu.destroy();
    this.loader.cancelAll();
    this.workingSet.evict();
    this.workers.destroy();
    for (const tile of this.gpuTiles.values()) this.destroyTile(tile);
    this.gpuTiles.clear();
    this.parseTimes.clear();
    this.tileState = { ...this.tileState, placements: [] };
    this.frameBindGroupState = undefined;
    this.cameraBuffer.destroy();
    this.overviewFadeBuffer.destroy();
    this.groundFogBuffer.destroy();
    this.globeBuffer.destroy();
    this.palette.destroy();
    this.shadows.destroy();
    this.buildings.destroy();
    this.buildingTiles.destroy();
    this.standingFrame.destroy();
    this.trees.destroy();
    this.treeModels.destroy();
    this.starfield.destroy();
    this.horizon.destroy();
    this.rasterTiles.destroy();
    this.placementStencil.destroy();
    this.globeCaps.destroy();
    this.labelPrepare?.reset();
    this.labelGpu?.destroy();
    this.glyphAtlas?.destroy();
    this.layerRuntime.destroy();
    this.tileGridRuntime.destroy();
    this.endure.attachHost(null);
    this.endureWorld.destroy();
    this.models.destroy();
    this.sceneModelTapListeners.clear();
    this.longPressListeners.clear();
    this.selectableFeatures.length = 0;
    this.pickDataProviders.length = 0;
    this.endureFrame = undefined;
    this.sceneModelFrame = undefined;
    this.modelTileFrame = undefined;
    this.labelInput = undefined;
    this.labelDraw = undefined;
    this.surfaceLabelFrame = undefined;
    this.pinFrame = undefined;
    this.layerFrame = undefined;
    this.tileGridFrame = undefined;
    this.sceneState = undefined;
    this.lastSurroundings = null;
    this.engine.destroy();
    // A canvas the map keeps is handed to the next renderer's device.
    if (!this.ownsCanvas) this.engine.unconfigure();
    this.gpu.device.destroy();
    if (this.ownsAnnotations) this.annotations.destroy();
    this.attributionBadge.destroy();
    if (this.ownsCanvas) this.canvas.remove();
  }

  // MARK: Frame

  /**
   * One frame, the Swift `RenderFrameEngine.renderFrame`: the camera
   * animations advance, the presentation resolves from the camera state, the
   * frame's camera from the presentation's transition, then the coverage,
   * the working set (the demand, the loads, the placements), the frame
   * uniforms, and the engine encodes and submits the passes.
   */
  private drawFrame(now: number): boolean {
    if (this.destroyed) return false;
    const cpuStart = performance.now();
    const { width, height } = this.canvas;
    // Nothing to draw into: the resize asks for the next frame.
    if (width === 0 || height === 0) return true;
    const { cameraRuntime, cameraAnimationRuntime } = this.cameraRuntimes;
    cameraAnimationRuntime.advanceAnimationsIfNeeded(now);
    const renderCamera = cameraRuntime.renderCamera;
    if (renderCamera === null) return false;
    // The presentation depends on the camera state alone, and the camera's
    // pose on the presentation's phase (the globe proximity), so the
    // presentation resolves first.
    const presentation = cameraRuntime.presentationStateResolver.resolve(renderCamera.currentCameraState());
    const transition = presentation.presentationState.transition;
    const cameraFrame = renderCamera.makeFrameState(width, height, transition);
    if (cameraFrame === null) return false;
    this.frameNumber += 1;
    const settings = this.settings;
    const deltaTime = this.lastFrameTime === undefined ? undefined : Math.max(0, now - this.lastFrameTime);
    this.lastFrameTime = now;
    const cameraJumped = renderCamera.cameraJumpCount !== this.lastCameraJumpCount;
    this.lastCameraJumpCount = renderCamera.cameraJumpCount;
    // The animated zoom: the camera's followed over a few frames, or snapped
    // to a camera set outright (the Swift `RenderFrameEngine.collectInput`).
    const animatedZoom = this.animatedZoom.advance(cameraFrame.mapCameraState.zoom, deltaTime ?? 0, settings.camera.animatedZoomHalfLife, cameraJumped);
    this.reliefGpu.beginFrame();
    // The debug panel's drags (`DebugOverlayControlState`): the ring rules,
    // the relief's shading, occlusion and shadows, the labels' opacity.
    // Without a panel they are the settings' own.
    const debugHooks = this.debugHooks;
    const debugControls = debugHooks?.controls.snapshot();
    const debugActive = debugHooks?.isActive ?? false;
    if (debugHooks !== undefined) this.loader.statusObserver = debugActive ? this.debugLoaderObserver(debugHooks) : undefined;

    // The ground relief before the coverage, in the Swift engine's order:
    // the welds, the rise at the planning zoom, the world scale, the light,
    // the occlusion and the shadows, then the heights the coverage reaches
    // over, as the last frame's datum left them.
    const relief = this.relief;
    const renderMapSize = presentation.flatRenderState.renderMapSize;
    const center = cameraFrame.mapCameraState.centerWorldMercator;
    if (relief !== undefined) {
      if (this.followedCamera !== renderCamera) {
        this.followedCamera = renderCamera;
        renderCamera.setTerrainFollow(
          relief.state.makeTerrainFollow(
            (zoom) => TileCoverageZoomPolicy.resolve(zoom, "flat", resolvedMaximumZoomLevel(settings.tiles)).baseZoom,
            settings.presentation.globeRadiusScale,
            () => renderCamera.currentCameraState().zoom,
          ),
        );
      }
      relief.startFrame({
        planningZoom: cameraFrame.planningZoom,
        centerWorldMercator: center,
        deltaTime,
        cameraJumped,
        renderMapSize,
        cameraEye: cameraFrame.cameraEye,
        lightDirection: settings.scene.light.direction,
        renderSurfaceMode: presentation.renderSurfaceMode,
        debug:
          debugHooks === undefined
            ? undefined
            : {
                hillshadeFade: debugHooks.controls.hillshadeFade(),
                hillshadeAmounts: debugHooks.controls.hillshadeAmounts(),
                occlusion: debugHooks.controls.terrainOcclusion(),
                occlusionDebugView: debugHooks.controls.terrainOcclusionDebugView(),
                castsShadows: debugHooks.controls.reliefCastsShadows(),
              },
      });
    }
    const reliefHeights = relief?.coverageHeights(presentation.renderSurfaceMode);
    const visibleContent = this.visibility.resolve({
      cameraFrameState: cameraFrame,
      resolvedPresentation: presentation,
      tiles: settings.tiles,
      reliefHeights,
      // The ring rules are the debug panel's: an edited rule re-runs the coverage like a camera change would.
      ...(debugControls === undefined ? {} : { ruleSets: debugControls.ringRuleSets }),
    });
    // The relief is drawn from under the point the camera looks at: the
    // terrain there is the frame's datum. Settled here, every feature of the
    // frame reads this one relief.
    const reliefFrame: GroundReliefFrame | undefined = relief?.settleFrame({
      renderSurfaceMode: presentation.renderSurfaceMode,
      tileZoomLevel: visibleContent.tileZoomLevel,
      flatRingBands: visibleContent.flatRingBands,
      centerWorldMercator: center,
      planningZoom: cameraFrame.planningZoom,
      deltaTime,
    });
    const placement: TilePlacementState<MapTile> = this.workingSet.update({
      visibleContent,
      renderSurfaceMode: presentation.renderSurfaceMode,
      transition,
      presentation: settings.presentation,
      reliefActive: reliefFrame?.isActive ?? false,
      cameraPose: {
        centerMercator: center,
        zoom: cameraFrame.mapCameraState.zoom,
        bearing: cameraFrame.mapCameraState.bearing,
        pitch: cameraFrame.mapCameraState.pitch,
        width: Math.max(1, width / (this.offscreen?.pixelsPerPoint ?? devicePixelRatio)),
        height: Math.max(1, height / (this.offscreen?.pixelsPerPoint ?? devicePixelRatio)),
      },
      frameIndex: this.frameNumber,
    });
    // The tiles the frame shows, for the debug panel's tile list.
    if (debugActive) this.debugHooks!.tileLoadingStatus.recordDisplayedTiles(placement.placeTilesContext.tilePlacements.map((placeTile) => placeTile.resident.tile));
    const globe = presentation.globeRenderState.globeUniform;
    this.tileState = {
      placements: placement.placeTilesContext.tilePlacements,
      renderSurfaceMode: presentation.renderSurfaceMode,
      flatRenderState: presentation.flatRenderState,
      globe,
      relief: reliefFrame,
    };
    this.standingState = {
      visibleTiles: visibleContent.visibleTiles,
      centerWorldMercator: center,
      groundPlacements: placement.placeTilesContext.tilePlacements,
      treePlacements: placement.treePlaceTilesContext.tilePlacements,
      renderSurfaceMode: presentation.renderSurfaceMode,
      flatRenderState: presentation.flatRenderState,
      timeSeconds: now,
      projectionView: cameraFrame.cameraMatrices.projectionView,
      relief: reliefFrame,
    };

    const projectionView = cameraFrame.cameraMatrices.projectionView;
    const pixelsPerPoint = this.offscreen?.pixelsPerPoint ?? devicePixelRatio;
    writeGpuCameraUniform(this.cameraStaging, 0, projectionView, cameraFrame.cameraEye);
    // The point-locked road widths are stated at the ground under the centre
    // of the screen: on the relief the terrain there, else the plane.
    const reliefCentreDepth = relief?.centreGroundDepth(projectionView, center, visibleContent.tileZoomLevel, renderMapSize);
    writeOverviewFade(this.overviewFadeStaging, pixelsPerPoint, cameraFrame.planningZoom, width, height, projectionView, reliefCentreDepth);
    const { queue } = this.gpu.device;
    queue.writeBuffer(this.cameraBuffer, 0, this.cameraStaging);
    queue.writeBuffer(this.overviewFadeBuffer, 0, this.overviewFadeStaging);
    // Only the sphere's shaders read the globe uniform: a flat frame leaves it as it was.
    this.globeConstants = presentation.renderSurfaceMode !== "flat" ? this.writeGlobeUniform(presentation, projectionView) : undefined;
    // The style's colours follow the planning zoom, and nothing of the surface.
    this.palette.write(settings.data.mapStyle, cameraFrame.planningZoom);
    this.baseColors = themeBaseColors(settings.data.mapStyle.theme, cameraFrame.planningZoom);
    this.pinFrame = { cameraUniform: { matrix: projectionView, eye: cameraFrame.cameraEye }, presentation, screenMatrix: cameraFrame.cameraMatrices.screen, timeSeconds: now };
    this.layerFrame = layerFrameOf(presentation, cameraFrame, reliefFrame?.isActive ?? false);
    this.tileGridFrame = tileGridFrameOf(presentation, cameraFrame);
    this.sceneModelFrame = {
      drawWidth: width,
      drawHeight: height,
      projectionView: cameraFrame.cameraMatrices.projectionView,
      cameraEye: cameraFrame.cameraEye,
      presentation,
      timeSeconds: now,
      frameIndex: this.frameNumber,
      relief: reliefFrame,
      tileZoomLevel: visibleContent.tileZoomLevel,
    };
    const modelCenterLatDeg = (ImmersiveMapProjection.latitudeFromNormalizedWorldY(center[1]) * 180) / Math.PI;
    const modelCenterLonDeg = (ImmersiveMapProjection.longitudeFromNormalizedWorldX(center[0]) * 180) / Math.PI;
    this.modelTileFrame = {
      renderSurfaceMode: presentation.renderSurfaceMode,
      planningZoom: cameraFrame.planningZoom,
      visibleTiles: visibleContent.visibleTiles,
      tileZoomLevel: visibleContent.tileZoomLevel,
      flatRenderState: presentation.flatRenderState,
      projectionView: cameraFrame.cameraMatrices.projectionView,
      timeSeconds: now,
      centerLatDeg: modelCenterLatDeg,
      centerLonDeg: modelCenterLonDeg,
      nightFactor: this.endure.environment.night,
      relief: reliefFrame,
      groundPlacements: placement.placeTilesContext.tilePlacements,
    };
    this.endureFrame = {
      renderSurfaceMode: presentation.renderSurfaceMode,
      flatRenderState: presentation.flatRenderState,
      presentation,
      projectionView: cameraFrame.cameraMatrices.projectionView,
      view: cameraFrame.cameraMatrices.view,
      cameraEye: cameraFrame.cameraEye,
      cameraBearing: cameraFrame.mapCameraState.bearing,
      cameraPitch: cameraFrame.mapCameraState.pitch,
      centerWorldMercator: visibleContent.centerWorldMercator,
      drawWidth: width,
      drawHeight: height,
      cssWidth: this.offscreen === undefined ? (this.canvas.clientWidth || width / pixelsPerPoint) : this.offscreen.width / pixelsPerPoint,
      cssHeight: this.offscreen === undefined ? (this.canvas.clientHeight || height / pixelsPerPoint) : this.offscreen.height / pixelsPerPoint,
      pixelsPerPoint,
      planningZoom: cameraFrame.planningZoom,
      visibleTiles: visibleContent.visibleTiles,
      groundPlacements: placement.placeTilesContext.tilePlacements,
      timeSeconds: now,
      tileZoomLevel: visibleContent.tileZoomLevel,
      relief: reliefFrame,
      elevation: (lng, lat) => this.elevation(lng, lat),
      sceneModelsPickData: () => this.models.sceneModels.selectionSnapshot,
      modelTilesPickData: () => this.models.modelTiles.pickSnapshot(),
      modelFootprints: () => this.models.state.modelFootprints,
    };
    this.prepareLabelFrame(now, cameraFrame, presentation, placement.placeTilesContext.tilePlacements, visibleContent, pixelsPerPoint);

    const endurePost = this.endureWorld.postProcessSetup(presentation.renderSurfaceMode === "flat");
    const setup: FrameSetup = {
      ...this.frameSetup,
      availability: { ...this.frameSetup.availability, renderSurfaceMode: presentation.renderSurfaceMode },
      clearColor: frameClearColor(transition, settings.presentation, settings.scene.space, cameraFrame.planningZoom, this.baseColors.map),
      ...(endurePost === undefined ? {} : { endurePost }),
      // The road names hide behind the buildings from their zoom on, on the
      // flat map: the overlay tests them against the world's depth.
      keepsSceneDepth:
        this.labelGpu !== undefined &&
        presentation.renderSurfaceMode === "flat" &&
        settings.data.labels.road.hidesBehindBuildingsFromZoom !== null &&
        cameraFrame.planningZoom >= settings.data.labels.road.hidesBehindBuildingsFromZoom,
    };
    this.sceneState = {
      settings,
      cameraFrame,
      presentation,
      mapColor: this.baseColors.map,
      timeSeconds: now,
      groundRelief: reliefFrame === undefined ? undefined : { isActive: reliefFrame.isActive, datumMetres: reliefFrame.datumMetres },
      mountainousness: relief?.terrainSurroundings?.mountainousness ?? 0,
      animatedZoom,
    };
    GroundFogUniform.write(this.groundFogStaging, 0, GroundFogUniform.resolveFrame(this.sceneState));
    // Carry night factor in GroundFog.startSoftness.w (unused padding) for major-road night emissive.
    this.groundFogStaging[15] = Math.max(0, Math.min(1, this.endure.environment.night));
    queue.writeBuffer(this.groundFogBuffer, 0, this.groundFogStaging);
    GroundFogUniform.write(this.buildingFogStaging, 0, GroundFogUniform.resolveFrame(this.sceneState, true));
    queue.writeBuffer(this.standingFrame.buildingFogBuffer, 0, this.buildingFogStaging);

    // The light's windows before the subsystems update, the gate after
    // them (the buildings say what casts), as the Swift engine resolves them.
    this.shadows.resolveFrame({
      renderSurfaceMode: presentation.renderSurfaceMode,
      projectionView,
      cameraEye: cameraFrame.cameraEye,
      centerWorldMercator: cameraFrame.mapCameraState.centerWorldMercator,
      flatRenderPan: presentation.flatRenderState.pan,
      renderMapSize: presentation.flatRenderState.renderMapSize,
      // The relief's heights as the coverage reads them: the window reaches
      // the valleys and the summits.
      groundHeights: reliefHeights === undefined ? undefined : [reliefHeights.lowerBound, reliefHeights.upperBound],
      // The strength and the coverages read the zoom the eye sees, so a zoom gesture plays them.
      zoom: animatedZoom,
      scene: settings.scene,
    });
    this.shadows.prepareTextures(width, height);
    setup.planShadowPasses = () => {
      const endureSentinel = this.endureWorld.staticShadowCasterSentinel;
      const modelCasters =
        endureSentinel === null ? this.models.state.staticShadowCasters : [...this.models.state.staticShadowCasters, endureSentinel];
      return this.shadows.plan({
        buildingPlacements: this.buildings.casters,
        buildingRiseSignature: this.buildings.shadowRiseSignature,
        modelCasters,
        hasMovingModelCasters: this.models.state.hasMovingShadowCasters || this.endureWorld.hasDynamicShadowCasters,
        terrain: reliefFrame?.shadowSignature,
        projectionView,
        drawWidth: width,
        drawHeight: height,
      });
    };
    const frameBindGroup = this.tileFrameBindGroup();
    this.engine.frame(setup, width, height, (frameNumber) => ({
      frameNumber,
      drawWidth: width,
      drawHeight: height,
      pixelsPerPoint,
      planningZoom: cameraFrame.planningZoom,
      frameBindGroup,
      paletteRevision: this.palette.revision,
      paletteColors: this.palette.colors,
      drawParameters: this.engine.drawParameters,
      sceneDepth: this.engine.sceneDepth,
    }));
    this.destroyReleasedTiles();
    // What the features drew is what a tap is tested against.
    if (this.pickDataProviders.length > 0) {
      const pickData: SelectionPickData[] = [];
      for (const provider of this.pickDataProviders) {
        const data = provider();
        if (data !== null) pickData.push(data);
      }
      this.selectionHandler.updatePickData(pickData);
    }
    // The buildings and the trees rising out of the ground keep the frames coming.
    this.loop.setRenderingActivity("extrusionRise", this.buildings.isRising || this.trees.isRising);
    // The label fades run the loop at their own cadence until they settle.
    if (this.labelPrepare !== undefined) this.loop.setRenderingActivity("labelFade", this.labelPrepare.hasActiveFadeAnimations);
    // A pin that moves, breathes, fades, is pushed or waits for its picture keeps the frames coming.
    this.loop.setRenderingActivity("pinAnimation", this.pinsRenderer?.hasActiveAnimations ?? false);
    // The flights that ended reach the app's controller, and a model moving, a model tile rising or being written keeps the frames coming.
    this.models.frameDrawn();
    this.endure.publishModelArchiveReplacedOsmIds(this.models.state.modelArchiveReplacedOsmIds());
    this.loop.setRenderingActivity("sceneModelAnimation", this.models.isAnimating);
    // The animated zoom settling on the camera's, and the relief rising out
    // of the plane or collapsing into it, keep the frames coming.
    this.loop.setRenderingActivity("animatedZoom", this.animatedZoom.isSettling || (relief?.state.isTransitioning ?? false));
    this.publishTerrainSurroundings(relief?.terrainSurroundings ?? null);
    // The page's overlays follow what this frame drew: the badge's credits
    // at the camera's zoom, the annotations at the frame's projection.
    this.attributionBadge.sync(settings, presentation.semanticWorldState.cameraState.zoom);
    this.annotations.frameDrawn(width, height, { matrix: projectionView, eye: cameraFrame.cameraEye }, presentation, this.frameNumber);
    if (this.offscreen !== undefined) {
      // What an export waits for before it takes the frame (the Swift export's counters and activity state).
      this.offscreenReport = {
        drawn: true,
        requestedTiles: placement.requestedTilesCount,
        pendingTerrainTiles: relief?.state.pendingTerrainTileCount ?? 0,
        pendingLayerMeshes: this.layerRuntime.subsystem.pendingCount,
        pendingSceneModelMeshes: this.models.pendingCount,
        pendingBuildingTiles: this.buildings.pendingCount,
        labelFadeActive: this.labelPrepare?.hasActiveFadeAnimations ?? false,
        pinAnimationActive: this.pinsRenderer?.hasActiveAnimations ?? false,
        extrusionRiseActive: this.buildings.isRising || this.trees.isRising,
        animatedZoomActive: this.animatedZoom.isSettling || (relief?.state.isTransitioning ?? false),
        projection: new GeoScreenProjectionFrameConstants(width, height, { matrix: new Float64Array(projectionView), eye: [...cameraFrame.cameraEye] }, presentation),
      };
    }

    // The debug panel reads the frame it is in step with, one to one.
    if (debugActive) {
      this.debugHooks!.frameDrawn({
        frameIndex: this.frameNumber,
        drawWidth: width,
        drawHeight: height,
        pixelsPerPoint,
        mapCameraState: cameraFrame.mapCameraState,
        planningZoom: cameraFrame.planningZoom,
        animatedZoom,
        cameraEye: cameraFrame.cameraEye,
        projectionView,
        renderSurfaceMode: presentation.renderSurfaceMode,
        transition,
        flatRenderState: presentation.flatRenderState,
        projection: new GeoScreenProjectionFrameConstants(width, height, { matrix: projectionView, eye: cameraFrame.cameraEye }, presentation),
        tileZoomLevel: visibleContent.tileZoomLevel,
        flatRingBands: visibleContent.flatRingBands,
        placements: placement.placeTilesContext.tilePlacements,
        reliefFrame,
        terrainSurroundings: relief?.terrainSurroundings ?? undefined,
        terrainFollowReport: renderCamera.lastTerrainFollowReport ?? undefined,
        timings: { frameDeltaSeconds: deltaTime, cpuMilliseconds: performance.now() - cpuStart, gpuMilliseconds: this.engine.gpuMilliseconds, drawCount: this.engine.drawParameters.recordCount },
        tiles: { visible: placement.visibleTilesCount, ready: placement.readyTilesCount, requested: placement.requestedTilesCount, rendered: placement.renderedTilesCount },
        pending: { terrainTiles: relief?.state.pendingTerrainTileCount ?? 0, layerMeshes: this.layerRuntime.subsystem.pendingCount, sceneModelMeshes: this.models.pendingCount, buildingTiles: this.buildings.pendingCount },
        ...this.debugLabelReport(height),
      });
    }

    if (this.frameListeners.size > 0) {
      const event = makeFrameEvent({
        frameNumber: this.frameNumber,
        cpuStart,
        cpuEnd: performance.now(),
        gpuMilliseconds: this.engine.gpuMilliseconds,
        draws: this.engine.drawParameters.recordCount,
        placement,
        transition,
        pendingTerrainTiles: relief?.state.pendingTerrainTileCount ?? 0,
        pendingLayerMeshes: this.layerRuntime.subsystem.pendingCount,
        pendingSceneModelMeshes: this.models.pendingCount,
        pendingBuildingTiles: this.buildings.pendingCount,
        drawnAppLayers: this.layerRuntime.subsystem.drawnLayerCount,
        drawnTileGridTiles: this.tileGridRuntime.subsystem.drawnTileCount,
      });
      for (const listener of this.frameListeners) listener(event);
    }
    return true;
  }

  /**
   * The tile pipelines' frame group: the camera, the overview fade, the
   * ground fog, the globe, and the ground's shadows (the frame's shadow
   * uniform and the ground shadow mask), built again when a shadow texture
   * was made again.
   */
  private tileFrameBindGroup(): GPUBindGroup {
    const resources = this.shadows.resources;
    const generation = resources.generation;
    if (this.frameBindGroupState?.generation !== generation) {
      this.frameBindGroupState = {
        generation,
        group: this.gpu.device.createBindGroup({
          label: "tile frame",
          layout: this.pipelines.frameLayout,
          entries: [
            { binding: 0, resource: { buffer: this.cameraBuffer } },
            { binding: 1, resource: { buffer: this.overviewFadeBuffer } },
            { binding: 2, resource: { buffer: this.groundFogBuffer } },
            { binding: 3, resource: { buffer: this.globeBuffer } },
            { binding: 4, resource: { buffer: resources.shadowUniformBuffer } },
            { binding: 5, resource: resources.groundShadowMaskView },
            { binding: 6, resource: resources.maskSampler },
            // The shadow map's windows, which the relief samples at its raised points.
            { binding: 7, resource: resources.shadowMapView },
            { binding: 8, resource: resources.comparisonSampler },
            // The frame's palette.
            { binding: 9, resource: { buffer: this.palette.buffer } },
          ],
        }),
      };
    }
    return this.frameBindGroupState.group;
  }

  /**
   * The globe's frame uniform: the composed sphere matrices under the
   * camera matrix the GPU draws with, the sun (its strength at the camera's
   * own zoom, faded out as the unroll starts, by the semantic transition),
   * and the handover of the globe's look to the plane's (the air's curve
   * at the geometry's transition, as the Swift globe drawer reads it).
   */
  private writeGlobeUniform(presentation: ResolvedPresentationState, projectionView: Mat4): GlobeFrameConstants {
    const settings = this.settings;
    const globe = presentation.globeRenderState.globeUniform;
    mat4Multiply(this.gpuCameraMatrix, RenderCamera.gpuClipDepthAdjustment, projectionView);
    const light = GlobeLight.resolve(
      settings.scene.globeLight,
      GlobeSunDirection.sunWorldDirection(settings.scene.globeLight, globe),
      presentation.renderSurfaceMode,
      presentation.presentationState.transition,
      presentation.semanticWorldState.cameraState.zoom,
    );
    const constants = GlobeFrameConstants.make(globe, this.gpuCameraMatrix);
    writeGlobeFrameUniform(this.globeStaging, {
      globe,
      constants,
      light,
      handover: airHandover(settings.presentation, globe.transition),
    });
    this.gpu.device.queue.writeBuffer(this.globeBuffer, 0, this.globeStaging);
    return constants;
  }

  /**
   * What the label subsystems read of this frame: the placements, the
   * camera, the surface and the globe, the time the fades advance by, the
   * colours' handover to the plane (the semantic transition's air, as the
   * Swift `FrameContext.groundHandover`) and the label opacity at the
   * planning zoom. The buildings' rise is added when the labels update,
   * after the buildings (`labelInput` in the constructor).
   */
  private prepareLabelFrame(
    now: number,
    cameraFrame: CameraFrameState,
    presentation: ResolvedPresentationState,
    placements: readonly PlaceTile<MapTile>[],
    visibleContent: VisibleContentState,
    pixelsPerPoint: number,
  ): void {
    if (this.labelPrepare === undefined) return;
    const settings = this.settings;
    // Labels off (`LabelSettings.isEnabled`): the surface's go at once, the
    // screen's fade out, and once they have faded the label work stops
    // until the labels show again. The tiles keep their text.
    const hidden = !settings.data.labels.isEnabled;
    if (hidden && this.labelsFadedOut) {
      this.labelInput = undefined;
      this.labelDraw = undefined;
      this.surfaceLabelFrame = undefined;
      return;
    }
    // Faded out once a frame has placed them hidden and no fade runs since.
    this.labelsFadedOut = hidden && this.labelsPlacedHidden && !this.labelPrepare.hasActiveFadeAnimations;
    this.labelsPlacedHidden = hidden;
    // The style's curves, or the debug panel's over them.
    const labelOpacity = labelOpacityFrame(this.debugHooks?.controls.labelOpacity() ?? settings.data.mapStyle.theme.labelOpacity, cameraFrame.planningZoom);
    const globe = presentation.globeRenderState.globeUniform;
    const constants = this.globeConstants;
    // The debug panel's reach over the settings', its boxes and its trace.
    const debugHooks = this.debugHooks;
    let debugReach: LabelFrameInput["debugReach"];
    if (debugHooks !== undefined) {
      const controls = debugHooks.controls.snapshot();
      debugReach = {
        distanceRules: controls.labelDistanceRules,
        localDetailMaximumDistanceMeters: controls.localLabelMaximumDistanceMeters,
        perspectiveMinimumScale: controls.labelPerspectiveMinimumScale,
      };
      const wantsBoxes = debugHooks.isActive && (controls.baseLabelBoundsEnabled || controls.roadLabelBoundsEnabled);
      this.labelPrepare.debugBoxes = wantsBoxes ? { base: controls.baseLabelBoundsEnabled, road: controls.roadLabelBoundsEnabled } : undefined;
      this.labelPrepare.traceRecorder = debugHooks.baseLabelTraceRecorder;
    }
    this.labelInput = {
      frameIndex: this.frameNumber,
      debugReach,
      placements,
      renderSurfaceMode: presentation.renderSurfaceMode,
      screenSpaceProjectionMode: presentation.screenSpaceProjectionMode,
      projectionView: cameraFrame.cameraMatrices.projectionView,
      cameraEye: cameraFrame.cameraEye,
      cameraState: cameraFrame.mapCameraState,
      drawWidth: cameraFrame.drawWidth,
      drawHeight: cameraFrame.drawHeight,
      planningZoom: cameraFrame.planningZoom,
      pixelsPerPoint,
      // The render loop's clock is in seconds.
      timeSeconds: now,
      flatRenderState: presentation.flatRenderState,
      globe,
      globeConstants: constants === undefined ? undefined : { sphereWorld: constants.sphereWorld, mapSize: constants.mapSize, panMercatorY: constants.panMercatorY },
      centerWorldMercator: visibleContent.centerWorldMercator,
      tileZoomLevel: visibleContent.tileZoomLevel,
      relief: this.tileState.relief,
    };
    this.labelDraw = {
      screenMatrix: cameraFrame.cameraMatrices.screen,
      labelOpacity,
      roadScene: { projectionView: cameraFrame.cameraMatrices.projectionView, eye: [cameraFrame.cameraEye[0], cameraFrame.cameraEye[1], cameraFrame.cameraEye[2]], viewport: [this.canvas.width, this.canvas.height] },
    };
    const normalization = presentation.renderNormalizationState;
    this.surfaceLabelFrame = {
      placements,
      renderSurfaceMode: presentation.renderSurfaceMode,
      flatRenderState: presentation.flatRenderState,
      globe,
      tileWorldSize: normalization.flatRenderMapSize / normalization.zoomScale,
      labelOpacity,
      atlasEmTexels: this.atlasEmTexels,
    };
    if (hidden) this.surfaceLabelFrame = undefined;
  }

  // MARK: Tiles

  /** A prepared tile into GPU state and into the store, on the main thread (the loader's materialize stage). */
  private materialize(tile: Tile, prepared: PreparedTilePayload): "materialized" | "imageUnreadable" | "allocationOrStoreFailed" {
    if (this.destroyed) return "allocationOrStoreFailed";
    // The tile's glyphs held and its vertices at them, or the glyphs still
    // to be drawn: the tile is uploaded either way, and nothing waits.
    const glyphs = this.glyphAtlas?.place(prepared);
    const key = tileKey(tile);
    const parseMilliseconds = this.parseTimes.get(key);
    this.parseTimes.delete(key);
    const resident = makeMapTile(this.gpu.device, this.pipelines.stylesLayout, tile, prepared.arena, prepared.meta);
    if (resident === undefined) {
      if (glyphs?.lease !== undefined) this.glyphAtlas?.release(glyphs.lease);
      else void glyphs?.pending.then(({ lease }) => this.glyphAtlas?.release(lease));
      return "imageUnreadable";
    }
    if (glyphs?.lease !== undefined) {
      this.tileGlyphs.set(resident, glyphs.lease);
    } else if (glyphs !== undefined) {
      // The tile draws at once with its text not ready: its labels come when its glyphs are in.
      resident.isTextReady = false;
      void glyphs.pending.then(({ lease, vertices }) => this.finishTileText(resident, lease, vertices));
    }
    this.store.insert(resident);
    const replaced = this.gpuTiles.get(key);
    this.gpuTiles.set(key, resident);
    // The tile it replaces may have been drawn by the last frame: WebGPU keeps it alive until that work completes.
    if (replaced !== undefined) this.destroyTile(replaced);
    this.loop.requestFrame("tileAvailable");
    if (this.tileListeners.size > 0) {
      const event: TileLoadedEvent = { tile, gpuBytes: resident.gpu.byteLength, parseMilliseconds };
      for (const listener of this.tileListeners) listener(event);
    }
    return "materialized";
  }

  /**
   * Destroys the buffers of the tiles the store let go of. After the frame's
   * submit: a tile released by this frame's demand was drawn by the last
   * one at most, and a destroyed buffer lives on until the GPU work that
   * reads it completes.
   */
  private destroyReleasedTiles(): void {
    if (!this.storeReleased) return;
    this.storeReleased = false;
    const residents = this.store.residentTiles();
    for (const [key, tile] of this.gpuTiles) {
      if (residents.get(key) === tile) continue;
      this.destroyTile(tile);
      this.gpuTiles.delete(key);
    }
  }

  /**
   * The glyphs a tile waited for are drawn: its label vertices, placed,
   * are written over the ones it was uploaded with, and its labels are
   * offered to the frames from now on. A tile that went meanwhile has
   * nothing to place and gives its glyphs back.
   */
  private finishTileText(tile: MapTile, lease: SystemGlyphLease, vertices: readonly PlacedLabelVertices[]): void {
    if (this.destroyed || this.goneTiles.has(tile)) {
      this.glyphAtlas?.release(lease);
      return;
    }
    for (const placed of vertices) this.gpu.device.queue.writeBuffer(tile.gpu.buffer, placed.byteOffset, placed.bytes);
    this.tileGlyphs.set(tile, lease);
    tile.isTextReady = true;
    this.loop.requestFrame("tileAvailable");
  }

  /** A tile that goes: its buffer, and its hold of its glyphs in the atlas. */
  private destroyTile(tile: MapTile): void {
    tile.gpu.buffer.destroy();
    this.goneTiles.add(tile);
    const glyphs = this.tileGlyphs.get(tile);
    if (glyphs === undefined) return;
    this.tileGlyphs.delete(tile);
    this.glyphAtlas?.release(glyphs);
  }
}

/** Minimal relief frame surface needed to lift a projected coordinate onto active terrain. */
export interface ReliefProjectionFrame {
  readonly isActive: boolean;
  readonly datumMetres: number;
  readonly strength: number;
  readonly worldUnitsPerMetre: number;
  readonly cameraTerrainZoom: number;
  terrainZoom(forTargetZoom: number): number;
  elevation(point: Vec2, terrainZoom: number): number | undefined;
}

const projectClipScratch = [0, 0, 0, 0];

/**
 * Projects geographic `{ lng, lat, altitudeMeters? }` (degrees, metres above
 * surface) through `constants.cameraUniform.matrix` to canvas CSS pixels
 * `{ x, y }` (top-left origin, `+x` right, `+y` down), applying the exact same
 * relief surface lift and local-up altitude offset as `SceneModelAnchorMath`.
 */
export function projectCoordinateToCssPixels(
  coord: { readonly lng: number; readonly lat: number; readonly altitudeMeters?: number },
  altitudeMeters: number | undefined,
  constants: GeoScreenProjectionFrameConstants,
  scale: number,
  relief?: ReliefProjectionFrame,
  tileZoomLevel?: number,
): { readonly x: number; readonly y: number } | null {
  const basis = GeoProjectionBasis.fromCoordinate({ latitude: coord.lat, longitude: coord.lng });
  const frame = GeoSurfaceFrameMath.resolve(basis, constants);
  if (!frame.passesHorizonGate) return null;

  const rawAlt = altitudeMeters ?? coord.altitudeMeters ?? 0;
  const alt = Number.isFinite(rawAlt) ? rawAlt : 0;
  let wx = frame.worldPosition[0];
  let wy = frame.worldPosition[1];
  let wz = frame.worldPosition[2];

  // Match `SceneModelAnchorMath.resolveAnchor`: on the flat map with active
  // ground relief, lift the base point onto the drawn terrain surface first,
  // then offset along local up by `altitudeMeters * frame.unitsPerMeter`.
  if (relief !== undefined && relief.isActive && constants.mode === "flat") {
    const point: Vec2 = [
      ImmersiveMapProjection.wrapNormalizedWorldX(basis.normalizedWorldX),
      ImmersiveMapProjection.clampNormalizedWorldY((1.0 - basis.mercatorYNormalized) * 0.5),
    ];
    const terrainZoom = tileZoomLevel !== undefined ? relief.terrainZoom(tileZoomLevel) : relief.cameraTerrainZoom;
    const elevM = relief.elevation(point, terrainZoom) ?? relief.elevation(point, relief.cameraTerrainZoom);
    if (elevM !== undefined) {
      wz += (elevM - relief.datumMetres) * relief.strength * relief.worldUnitsPerMetre;
    }
  }
  if (alt !== 0) {
    const lift = alt * frame.unitsPerMeter;
    wx += frame.up[0] * lift;
    wy += frame.up[1] * lift;
    wz += frame.up[2] * lift;
  }

  mat4TransformInto(projectClipScratch, constants.cameraUniform.matrix, wx, wy, wz, 1.0);
  const w = projectClipScratch[3]!;
  if (!(w > 0.0)) return null;
  const posX = ((projectClipScratch[0]! / w) * 0.5 + 0.5) * constants.viewport[0];
  const posY = ((projectClipScratch[1]! / w) * 0.5 + 0.5) * constants.viewport[1];
  if (!Number.isFinite(posX) || !Number.isFinite(posY)) return null;
  return {
    x: posX / scale,
    y: (constants.viewport[1] - posY) / scale,
  };
}

/**
 * The drawable's size in device pixels. The device-pixel content box is exact
 * where the browser reports it, but an emulated device scale (headless
 * Chrome's `deviceScaleFactor`) reports it in CSS pixels: a box that differs
 * from the CSS size times the ratio by more than rounding is not trusted.
 */
export function drawableSize(entry: Pick<ResizeObserverEntry, "contentRect" | "devicePixelContentBoxSize">, ratio: number): [number, number] {
  const width = Math.max(1, Math.round(entry.contentRect.width * ratio));
  const height = Math.max(1, Math.round(entry.contentRect.height * ratio));
  const box = entry.devicePixelContentBoxSize?.[0];
  if (box && Math.abs(box.inlineSize - width) <= 2 && Math.abs(box.blockSize - height) <= 2) return [Math.max(1, box.inlineSize), Math.max(1, box.blockSize)];
  return [width, height];
}

/**
 * Watches the canvas's size, by its device-pixel content box where the
 * browser has it. WebKit does not know that box and throws on it: there the
 * content box is watched, and `drawableSize` takes its CSS size times the
 * device pixel ratio.
 */
export function observeDrawableSize(observer: Pick<ResizeObserver, "observe">, canvas: Element): void {
  try {
    observer.observe(canvas, { box: "device-pixel-content-box" });
  } catch {
    observer.observe(canvas, { box: "content-box" });
  }
}

/** The tile pipelines' context of a device. */
function pipelineContextOf(gpu: GpuContext, sampleCount: number): { device: GPUDevice; colorFormat: GPUTextureFormat; depthStencilFormat: GPUTextureFormat; sampleCount: number } {
  return { device: gpu.device, colorFormat: gpu.colorFormat, depthStencilFormat: gpu.depthStencilFormat, sampleCount };
}

/** The tile workers for the settings: the tile source, the overview, the disk cache and the parser's configuration. */
function makeWorkerPipeline(settings: ImmersiveMapSettings, glyphs: readonly number[] | Promise<readonly number[]>, count: number): WorkerTilePipeline {
  const sourceRevision = tileSourceRevision(settings.tiles.network, location.href);
  const overview = resolvedOverviewSource(settings.tiles.overview, location.href);
  const cache = settings.tiles.cache;
  const setup = (known: readonly number[]): WorkerSetup => {
    const parse = tileParserConfig(settings, known);
    return {
      glyphs: settings.data.labels.isPrepared ? parse.glyphSource : "baked",
      cache: cache.preparedTileCacheEnabled
        ? {
            namespace: preparedTileCacheNamespace(settings, sourceRevision, parse, overview.revision),
            byteQuota: cache.preparedDiskCacheSizeInBytes,
            timeToLive: cache.preparedDiskTimeToLive,
            sourceRevision,
          }
        : undefined,
      parse,
    };
  };
  return new WorkerTilePipeline(
    {
      archive: workerTileSource(settings.tiles.network, location.href),
      requestHeaders: { ...settings.tiles.network.tileRequestHeaders },
      overviewEnabled: settings.tiles.overview.isEnabled,
      overviewURL: overview.archive,
      cacheEnabled: cache.preparedTileCacheEnabled,
    },
    glyphs instanceof Promise ? glyphs.then(setup) : setup(glyphs),
    count,
  );
}
