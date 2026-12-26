// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Draws the models of the model archive (`ImmersiveMapSettings.modelArchive`),
 * a port of the Swift `ModelTileRenderSubsystem` and `ModelTileDrawer`: each
 * frame it names the model tiles in and around the view
 * (`wantedModelTiles`), takes the ones the store has on the GPU, and draws
 * each in the scene models' layer and in the shadow casters'. A tile's
 * models are one mesh in the tile's space, so a tile is one draw under the
 * matrix the map's own buildings of that tile take, and the models lie on
 * the flat map as the buildings do. Like the buildings, they draw on the
 * flat map only.
 *
 * The archive holds the models at up to three levels of detail, each in
 * the tiles of one zoom (`ModelTileDetail`), and a frame shows one: the
 * camera zoom's, by the zooms of `ModelArchiveSettings`, read from the
 * frame's settings so a change applies live. Which tiles draw while the
 * camera crosses from one level to the next is the planner's answer
 * (`planModelTiles`): the level on screen stays until the next one is
 * loaded over the same ground.
 *
 * A tile draws from the models' zoom on (`ModelArchiveSettings.minimumZoom`),
 * coming up out of the ground whole (`ExtrusionRise`); a tile taking over
 * the ground of standing models, another level's, or of standing buildings
 * keeps their height. The ids of the models of a drawn tile go into the
 * frame (`SceneModelFrameState.drawnModelIDs`), and the buildings' drawer
 * leaves out the buildings that name them, in the same frame. The models of
 * a tile not yet loaded are not there, and their buildings stand.
 *
 * Updates after the scene models' subsystem, which starts the frame's
 * model state over, and after the buildings', whose height the models
 * coming in over them take. Each drawn tile casts into
 * the shadow map as a static caster, one key a tile and world copy in the
 * map's caster set: the shadow map renders again when the set changes. Not
 * in Swift, both for the GPU budget (a tile of the Kremlin is over a
 * million triangles): a tile casts once it has risen, not while it rises,
 * and the far window leaves out the tiles inside its caster hole, as it
 * leaves out the buildings' quarters there (`ShadowCasterPassPlan.hole`).
 *
 * Also not in Swift, for the same budget: the world pass draws only the
 * models of a tile in view whose outline holds a sample
 * (`visibleModelRuns`), and of a standing tile only the triangles that
 * draw a sample, culled on the GPU each frame the camera moves
 * (`ModelTileTriangleCuller`). Neither changes a pixel. The shadow casters
 * draw their tiles whole.
 */

import { CAMERA_UNIFORM_BYTE_LENGTH, writeCameraUniform } from "../../camera/camera-uniform.ts";
import { Frustum } from "../../camera/frustum.ts";
import { mat4Invert } from "../../math/mat4-invert.ts";
import { type Mat4, mat4Multiply } from "../../math/matrix.ts";
import type { RenderLayer } from "../../render/core/render-layer.ts";
import {
  type ArchiveModelFootprint,
  archiveModelFootprintFromTileBounds,
  ReplacedBuildings,
  type SceneModelFrameState,
} from "../../render/core/scene-model-frame-state.ts";
import type { FrameContext, RenderSubsystem } from "../../render/frame-engine.ts";
import { ShadowCascadeAtlas, type ShadowCascadeSlot } from "../../shadows/shadow-cascade-atlas.ts";
import { ShadowFrameState } from "../../shadows/shadow-frame-state.ts";
import { type ShadowCasterKeyPlacement, ShadowMapReuseController } from "../../shadows/shadow-map-reuse-controller.ts";
import { TileSourceStencilPriority } from "../../tile/drawers/depth-rank.ts";
import type { VersionedTileStore } from "../../tile/loading/versioned/versioned-tile-store.ts";
import { type PlaceTile, type ResidentTile, type VisibleTile, visibleTileKey } from "../../tile/placement/place-tile.ts";
import type { GroundReliefFrame } from "../../tile/relief/frame/ground-relief-frame.ts";
import { squaresOverlap, type StandingFrame } from "../../tile/subsystems/standing-frame.ts";
import { quartersAll } from "../../tile/tile-quarters.ts";
import { type Tile, tileKey, tilesShareGround } from "../../tile/tile.ts";
import { ExtrusionRise } from "../../utils/extrusion-rise.ts";
import type { FlatRenderState } from "../../presentation/resolved-presentation-state.ts";
import type { ViewMode } from "../../camera/view-mode.ts";
import { resolveEndureGroundRelief } from "../../endure/endure-relief-lifts.ts";
import { MODEL_TILE_DRAW_BYTES, modelTileWindowSeed, type ModelPipelines } from "../pipelines/model-pipelines.ts";
import type { ModelTileMesh, ModelTilePickableModel, ModelTileUploader } from "./model-tile-mesh.ts";
import type { ModelTileDetail } from "./model-tile-detail.ts";
import { modelTilePlacement, wantedModelTiles } from "./model-tile-placement.ts";
import {
  LANDMARK_MINIMUM_ZOOM,
  LANDMARK_VIEW_DISTANCE_METERS,
  landmarkHorizonTiles,
  type ModelTileDetailZooms,
  modelTileDetailAtZoom,
  modelTileZoomOfDetail,
  planModelTiles,
} from "./model-tile-planner.ts";
import { modelTileDetailZoom } from "./model-tile-detail.ts";
import { ImmersiveMapProjection } from "../../geo/immersive-map-projection.ts";
import { runTriangleCount, type SampleGrid, sampleGrid, visibleModelRuns } from "./model-tile-culling.ts";
import type { ModelTileTriangleCuller, TriangleCullJob } from "./model-tile-triangle-culler.ts";

/** What the model tiles read of the frame being drawn. */
export interface ModelTileFrameInput {
  readonly renderSurfaceMode: ViewMode;
  readonly planningZoom: number;
  /** The coverage's map tiles, finest first (`VisibleContentState.visibleTiles`). */
  readonly visibleTiles: readonly VisibleTile[];
  /** The zoom of the coverage's finest map tiles (`VisibleContentState.tileZoomLevel`). */
  readonly tileZoomLevel: number;
  readonly flatRenderState: FlatRenderState;
  readonly projectionView: Mat4;
  readonly timeSeconds: number;
  /** The building tiles standing this frame, and since when (`BuildingExtrusionSubsystem.standing`). */
  readonly standingBuildings: readonly StandingBuildings[];
  /** The light's windows before the shadow gate (`ShadowFrameRuntime.resolvedFrameState`): what the casters are culled by. */
  readonly shadowFrameState: ShadowFrameState | undefined;
  /** Camera center latitude in degrees (used to plan z14 ≥4.5 km landmark horizon tiles). */
  readonly centerLatDeg?: number;
  /** Camera center longitude in degrees (used to plan z14 ≥4.5 km landmark horizon tiles). */
  readonly centerLonDeg?: number;
  /** `[0, 1]` solar night factor for archive nocturnal darkening & `lmk_*` floodlight uplighting. */
  readonly nightFactor?: number;
  /** Active ground relief frame for lifting model tiles onto the drawn terrain surface. */
  readonly relief?: GroundReliefFrame | undefined;
  /** Active ground tile placements carrying the exact `displacement` terrain binding for each tile. */
  readonly groundPlacements?: readonly PlaceTile<ResidentTile>[] | undefined;
}

/** How the models draw, read each frame so a change of the bias or of the zooms applies live. */
export interface ModelTileDrawSettings {
  /** The zooms the models draw from and their levels of detail show from (`ModelArchiveSettings`). */
  readonly zooms: ModelTileDetailZooms;
  /** `ExtrusionSettings.riseSeconds`. */
  readonly riseSeconds: number;
  /** `modelDepthBias` at a camera zoom. */
  depthBias(zoom: number): number;
}

/** The buildings of one square of the ground, and the time they began to rise at. */
export interface StandingBuildings {
  readonly placeIn: VisibleTile;
  readonly since: number;
}

interface DrawItem {
  readonly mesh: ModelTileMesh;
  /** The stored positions into the flat world, lowered while the tile comes up out of the ground. */
  readonly model: Mat4;
  /** World-Z height of the drawn ground surface under this tile (`ModelTileDraw.groundZ`). */
  readonly groundZ: number;
  /** Deterministic 32-bit FNV-1a tile hash seed for the procedural night window mask (`ModelTileDraw.modelSeed`). */
  readonly modelSeed: number;
  /** `(ox, oy, -depth + liftWorldZ, metersPerWorldUnit)` for tile-local metre coordinates (`ModelTileDraw.tileOriginAndScale`). */
  readonly tileOriginAndScale: readonly [number, number, number, number];
  /** Whether the tile is still partly under the ground, coming up: what is below the ground is not drawn. */
  readonly isRising: boolean;
  /** True for Endure landmark draws (`lmk_*`): warm night floodlight uplight + 55% fog penetration. */
  readonly isLandmark: boolean;
  readonly caster: ShadowCasterKeyPlacement;
  /** The tile's bounds on the flat world's plane: x, y of the minimum, x, y of the maximum. */
  readonly footprint: readonly [number, number, number, number];
  /** Tile bounding-sphere center XY in render world units for reflection distance culling. */
  readonly centerXY: readonly [number, number];
  /** The world pass's triangles: runs of first triangle and count, the models in view and large enough (`visibleModelRuns`). */
  runs: readonly number[];
  /** Whether the world pass draws the tile's culled index buffer (`ModelTileTriangleCuller`), its `triangleCount` triangles, rather than the runs of the tile's own. */
  drawsCulled: boolean;
  triangleCount: number;
}

/** One drawn model tile captured for CPU ray-picking in `EndureWorldSubsystem.pick()`. */
export interface DrawnModelTilePickEntry {
  readonly tileKey: string;
  /** Tile-space (`0..4096`, Z up) to render-world matrix, including `liftWorldZ - depth`. */
  readonly modelMatrix: Mat4;
  /** Inverse of `modelMatrix` (render-world to tile space) for `SceneModelPickMath.intersectionDistance`. */
  readonly inverseModelMatrix: Mat4;
  /** When `true` (distant landmark horizon tile), only `isLandmark` models are pickable. */
  readonly landmarksOnly: boolean;
  readonly pickableModels: readonly ModelTilePickableModel[];
}

/** Snapshot of model tiles drawn in the most recent frame for CPU ray-picking. */
export interface ModelTilePickSnapshot {
  readonly tiles: readonly DrawnModelTilePickEntry[];
}

const MODEL_TILE_RECORD_FLOATS = MODEL_TILE_DRAW_BYTES / 4;

/**
 * Packs one 112-byte `ModelTileDraw` record into `f32`/`u32` views sharing the same
 * backing `ArrayBuffer` at word offset `base = recordIndex * 28`:
 * - bytes 0..64:   `model: mat4x4f`
 * - bytes 64..80:  `depthBias, nightFactor, landmarkUplight, isLandmark` (`f32 x 4`)
 * - bytes 80..96:  `groundZ: f32`, `modelSeed: u32`, `padding0: f32`, `padding1: f32`
 * - bytes 96..112: `tileOriginAndScale: vec4f` (`ox, oy, -depth + liftWorldZ, metersPerWorldUnit`)
 */
export function writeModelTileDrawRecord(
  f32: Float32Array,
  u32: Uint32Array,
  base: number,
  matrix: Mat4,
  depthBias: number,
  nightFactor = 0,
  landmarkUplight = 0,
  isLandmark = 0,
  groundZ = 0,
  modelSeed = 0,
  tileOriginAndScale: readonly [number, number, number, number] = [0, 0, 0, 1],
): void {
  for (let i = 0; i < 16; i++) f32[base + i] = matrix[i]!;
  f32[base + 16] = depthBias;
  f32[base + 17] = nightFactor;
  f32[base + 18] = landmarkUplight;
  f32[base + 19] = isLandmark;
  f32[base + 20] = groundZ;
  u32[base + 21] = modelSeed >>> 0;
  f32[base + 22] = 0;
  f32[base + 23] = 0;
  f32[base + 24] = tileOriginAndScale[0];
  f32[base + 25] = tileOriginAndScale[1];
  f32[base + 26] = tileOriginAndScale[2];
  f32[base + 27] = tileOriginAndScale[3];
}

export class ModelTileRenderSubsystem implements RenderSubsystem {
  readonly name = "ModelTiles";
  readonly layers: readonly RenderLayer[] = ["sceneModels", "shadowCasters", "farShadowCasters"];
  private readonly rise = new ExtrusionRise<VisibleTile>(visibleTileKey);
  private drawItems: DrawItem[] = [];
  private casterItems: DrawItem[] = [];
  private readonly frustum = new Frustum();
  private readonly shadowFrustum = new Frustum();
  private readonly composed: Mat4 = new Float64Array(16);
  /** The frame's camera matrix, what the triangle culling is for. */
  private projectionView: Mat4 = new Float64Array(16);
  /** The world pass's record of each draw item, written in `prepareGPU`. */
  private records: number[] = [];
  /** Dedicated 112-byte `ModelTileDraw` storage buffer, flushed once per frame before submit. */
  private recordBuffer: GPUBuffer;
  private recordGroup: GPUBindGroup;
  private recordStaging = new Float32Array(64 * MODEL_TILE_RECORD_FLOATS);
  private recordStagingU32 = new Uint32Array(this.recordStaging.buffer);
  private usedRecords = 0;
  private retiredBuffers: GPUBuffer[] = [];
  /** Lazy reflection resources — allocated only when water reflection actually qualifies. */
  private reflCameraBuffer: GPUBuffer | null = null;
  private readonly reflCameraStaging = new Float32Array(CAMERA_UNIFORM_BYTE_LENGTH / 4);
  private reflRecordBuffer: GPUBuffer | null = null;
  private reflRecordGroup: GPUBindGroup | null = null;
  private reflRecordStaging = new Float32Array(0);
  private reflRecordStagingU32 = new Uint32Array(0);
  /** The frame's depth bias, the settings' at the camera's zoom (read each frame, so a change applies live): the draws and the culling take the same. */
  private depthBias = 0;
  /** The frame's `[0, 1]` night factor for nocturnal darkening & landmark floodlight uplighting. */
  private nightFactor = 0;
  /** How many model tiles the last frame waited for (`FrameEvent.pendingSceneModelMeshes` adds them). */
  pendingCount = 0;
  /** The level of detail the last frame showed (`modelTileDetailAtZoom`). */
  private detail: ModelTileDetail | undefined;
  /** The tiles the last frame drew, which stay on screen while the tiles of another level load (`planModelTiles`). */
  private shownTiles: VisibleTile[] = [];
  /** Drawn model tiles captured each frame for CPU ray-picking (`pickSnapshot()`). */
  private lastDrawnTiles: DrawnModelTilePickEntry[] = [];
  /** The models' ids of the meshes last drawn (`modelIDs`). */
  private namedModels: {
    readonly fullMeshes: ReadonlySet<ModelTileMesh>;
    readonly landmarkMeshes: ReadonlySet<ModelTileMesh>;
    readonly ids: ReadonlySet<string>;
  } = { fullMeshes: new Set(), landmarkMeshes: new Set(), ids: new Set() };

  constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: ModelPipelines,
    private readonly frame: StandingFrame,
    /** `undefined` for a map without a model archive: the subsystem then does nothing. */
    private store: VersionedTileStore<ModelTileMesh> | undefined,
    private uploader: ModelTileUploader | undefined,
    private readonly settings: () => ModelTileDrawSettings,
    private readonly input: () => ModelTileFrameInput,
    private readonly sceneModelState: SceneModelFrameState,
    /** `undefined` draws every model of a tile in view, every triangle. */
    private readonly culler: ModelTileTriangleCuller | undefined,
    private readonly sampleCount: number,
    private horizonStore?: VersionedTileStore<ModelTileMesh> | undefined,
    private horizonUploader?: ModelTileUploader | undefined,
  ) {
    this.recordBuffer = this.makeRecordBuffer(64);
    this.recordGroup = this.makeRecordGroup();
  }

  /** Whether a tile is still rising or being written: the frames keep coming. */
  get isActive(): boolean {
    return this.rise.isAnimating || (this.uploader?.isUploading ?? false) || (this.horizonUploader?.isUploading ?? false);
  }

  /** Returns the model tiles drawn in the last frame for CPU ray-picking. */
  pickSnapshot(): ModelTilePickSnapshot {
    return { tiles: this.lastDrawnTiles };
  }

  update(context: FrameContext): void {
    this.drawItems = [];
    this.casterItems = [];
    this.lastDrawnTiles = [];
    this.records = [];
    this.usedRecords = 0;
    this.pendingCount = 0;
    const store = this.store;
    const horizonStore = this.horizonStore;
    if (store === undefined && horizonStore === undefined) {
      this.sceneModelState.setModelFootprints([]);
      return;
    }
    this.uploader?.pump();
    this.horizonUploader?.pump();
    const input = this.input();
    const settings = this.settings();
    const isNearRaised = input.renderSurfaceMode === "flat" && context.planningZoom >= settings.zooms.minimumZoom;
    const isLandmarkRaised = input.renderSurfaceMode === "flat" && context.planningZoom >= LANDMARK_MINIMUM_ZOOM;
    const detail = modelTileDetailAtZoom(context.planningZoom, this.detail, settings.zooms);
    this.detail = detail;
    const zoom = store !== undefined ? modelTileZoomOfDetail(detail, store.missingZooms) : undefined;
    // Below the models' zoom the map's base tiles are coarser than every
    // level and want none: nothing is loaded ahead.
    const baseMapZoom = isNearRaised ? input.tileZoomLevel : Number.POSITIVE_INFINITY;
    const nearWanted = isNearRaised && zoom !== undefined ? wantedModelTiles(input.visibleTiles, zoom, baseMapZoom) : [];

    this.frustum.update(input.projectionView);
    this.projectionView = input.projectionView;

    // Distant-horizon landmark ring (z14 from zoom >= 12 out to >=4.5 km), deduped against nearWanted.
    const horizonSourceStore = horizonStore ?? store;
    const horizonMissingLow = horizonSourceStore === undefined || horizonSourceStore.missingZooms.has(modelTileDetailZoom("low"));
    let horizonWanted: VisibleTile[] = [];
    if (isLandmarkRaised && !horizonMissingLow && input.centerLatDeg !== undefined && input.centerLonDeg !== undefined) {
      const centerLatRad = (input.centerLatDeg * Math.PI) / 180;
      const maxH = 900 * ImmersiveMapProjection.worldUnitsPerMeter(centerLatRad, input.flatRenderState.renderMapSize);
      const candidates = landmarkHorizonTiles(input.centerLatDeg, input.centerLonDeg, 0, nearWanted, LANDMARK_VIEW_DISTANCE_METERS);
      horizonWanted = candidates.filter((cand) => {
        const [ox, oy, size] = ImmersiveMapProjection.flatTileOriginAndSize(
          cand.tile.x,
          cand.tile.y,
          cand.tile.z,
          cand.worldWrap,
          input.flatRenderState.pan,
          input.flatRenderState.renderMapSize,
        );
        const radius = Math.hypot(size, size, maxH) * 0.5;
        return this.frustum.isSphereVisible([ox + size * 0.5, oy + size * 0.5, maxH * 0.5], radius);
      });
    }

    const drawnEntries: { readonly placeIn: VisibleTile; readonly landmarksOnly: boolean; readonly mesh: ModelTileMesh }[] = [];
    const state = this.sceneModelState;

    if (horizonStore !== undefined) {
      // Dedicated horizonStore: nearWanted -> primary store, horizonWanted -> horizonStore.
      const nearMeshesByTile = new Map<string, ModelTileMesh>();
      let nearDrawn: VisibleTile[] = [];
      if (store !== undefined) {
        const nearTiles: Tile[] = [];
        const seen = new Set<string>();
        for (const w of nearWanted) {
          const key = tileKey(w.tile);
          if (seen.has(key)) continue;
          seen.add(key);
          nearTiles.push(w.tile);
        }
        const { ready, pending } = store.contents(nearTiles);
        this.pendingCount += pending.length;
        for (const mesh of ready) nearMeshesByTile.set(tileKey(mesh.tile), mesh);
        const readyTiles = new Set(nearMeshesByTile.keys());
        const pendingTiles = new Set(pending.map(tileKey));
        const plan = planModelTiles(
          nearWanted,
          (tile) => {
            const key = tileKey(tile);
            return readyTiles.has(key) ? "ready" : pendingTiles.has(key) ? "pending" : "absent";
          },
          (tile) => {
            const mesh = store.heldContents(tile);
            if (mesh === undefined) return false;
            nearMeshesByTile.set(tileKey(tile), mesh);
            return true;
          },
          this.shownTiles,
        );
        nearDrawn = isNearRaised ? plan.drawn : [];
        this.shownTiles = nearDrawn;
      } else {
        this.shownTiles = [];
      }

      const horizonTiles: Tile[] = [];
      const seenH = new Set<string>();
      for (const w of horizonWanted) {
        const key = tileKey(w.tile);
        if (seenH.has(key)) continue;
        seenH.add(key);
        horizonTiles.push(w.tile);
      }
      const { ready: hReady, pending: hPending } = horizonStore.contents(horizonTiles);
      this.pendingCount += hPending.length;
      const horizonMeshesByTile = new Map<string, ModelTileMesh>();
      for (const mesh of hReady) horizonMeshesByTile.set(tileKey(mesh.tile), mesh);

      for (const placeIn of nearDrawn) {
        const mesh = nearMeshesByTile.get(tileKey(placeIn.tile));
        if (mesh !== undefined) drawnEntries.push({ placeIn, landmarksOnly: false, mesh });
      }
      for (const placeIn of horizonWanted) {
        if (nearDrawn.some((near) => near.worldWrap === placeIn.worldWrap && tilesShareGround(near.tile, placeIn.tile))) {
          continue;
        }
        const mesh = horizonMeshesByTile.get(tileKey(placeIn.tile));
        if (mesh !== undefined) drawnEntries.push({ placeIn, landmarksOnly: true, mesh });
      }
    } else if (store !== undefined) {
      // Single primary store serving both near-field and distant landmark horizon.
      const tiles: Tile[] = [];
      const seenTiles = new Set<string>();
      for (const w of [...nearWanted, ...horizonWanted]) {
        const key = tileKey(w.tile);
        if (seenTiles.has(key)) continue;
        seenTiles.add(key);
        tiles.push(w.tile);
      }
      const { ready, pending } = store.contents(tiles);
      this.pendingCount = pending.length;
      const meshesByTile = new Map<string, ModelTileMesh>();
      for (const mesh of ready) meshesByTile.set(tileKey(mesh.tile), mesh);
      const readyTiles = new Set(meshesByTile.keys());
      const pendingTiles = new Set(pending.map(tileKey));
      const plan = planModelTiles(
        nearWanted,
        (tile) => {
          const key = tileKey(tile);
          return readyTiles.has(key) ? "ready" : pendingTiles.has(key) ? "pending" : "absent";
        },
        (tile) => {
          const mesh = store.heldContents(tile);
          if (mesh === undefined) return false;
          meshesByTile.set(tileKey(tile), mesh);
          return true;
        },
        this.shownTiles,
      );
      const nearDrawn: VisibleTile[] = isNearRaised ? plan.drawn : [];
      this.shownTiles = nearDrawn;

      for (const placeIn of nearDrawn) {
        const mesh = meshesByTile.get(tileKey(placeIn.tile));
        if (mesh !== undefined) drawnEntries.push({ placeIn, landmarksOnly: false, mesh });
      }
      for (const placeIn of horizonWanted) {
        if (nearDrawn.some((near) => near.worldWrap === placeIn.worldWrap && tilesShareGround(near.tile, placeIn.tile))) {
          continue;
        }
        const mesh = meshesByTile.get(tileKey(placeIn.tile));
        if (mesh !== undefined) drawnEntries.push({ placeIn, landmarksOnly: true, mesh });
      }
    }

    const allDrawnTiles = drawnEntries.map((entry) => entry.placeIn);
    const time = input.timeSeconds;
    // A tile of one level of detail takes the height of the tiles of another
    // it comes in over. A model coming in over standing buildings replaces
    // them at their height, at once.
    this.rise.advance(allDrawnTiles, time, settings.riseSeconds, squaresOverlap, (tile) => {
      let since: number | undefined;
      for (const buildings of input.standingBuildings) {
        if (squaresOverlap(buildings.placeIn, tile) && (since === undefined || buildings.since < since)) since = buildings.since;
      }
      return since;
    });
    state.isRising ||= this.rise.isAnimating;
    if (drawnEntries.length === 0) {
      state.setModelFootprints([]);
      return;
    }

    const shadowState = input.shadowFrameState;
    if (shadowState !== undefined) this.shadowFrustum.update(ShadowFrameState.casterCullingProjectionView(shadowState));
    const modelFootprints: ArchiveModelFootprint[] = [];
    const primaryOsmIds = new Set<number>();
    const center: [number, number, number] = [0, 0, 0];
    const grid = sampleGrid(this.sampleCount);
    this.depthBias = settings.depthBias(context.planningZoom);
    this.nightFactor = Number.isFinite(input.nightFactor) ? Math.min(Math.max(input.nightFactor!, 0), 1) : 0;
    const culledMeshes = new Set<ModelTileMesh>();
    const namedFullTiles = new Set<ModelTileMesh>();
    const namedLandmarkTiles = new Set<ModelTileMesh>();
    const drawnFullMeshes: ModelTileMesh[] = [];
    const drawnLandmarkOnlyMeshes: ModelTileMesh[] = [];
    const replacedByZoom = new Map<number, Set<number>>();
    const addReplacedZoomId = (zoom: number, osmId: number): void => {
      let set = replacedByZoom.get(zoom);
      if (set === undefined) {
        set = new Set<number>();
        replacedByZoom.set(zoom, set);
      }
      set.add(osmId);
    };
    const addPrimaryOsmIdAcrossZooms = (tileZoom: number, osmId: number): void => {
      primaryOsmIds.add(osmId);
      addReplacedZoomId(13, osmId);
      addReplacedZoomId(14, osmId);
      addReplacedZoomId(15, osmId);
      if (tileZoom !== 13 && tileZoom !== 14 && tileZoom !== 15) {
        addReplacedZoomId(tileZoom, osmId);
      }
    };

    for (const { placeIn, landmarksOnly, mesh } of drawnEntries) {
      const hasLandmarks = mesh.landmarkModels.length > 0;
      const hasRegular = !landmarksOnly && (mesh.regularModels.length > 0 || mesh.models.length === 0);
      if (!hasRegular && !hasLandmarks) continue;

      // Drawn, in view or not: its model IDs, primary OSM IDs, and 3D footprints go into SceneModelFrameState.
      if (landmarksOnly) {
        if (!namedLandmarkTiles.has(mesh) && !namedFullTiles.has(mesh)) {
          namedLandmarkTiles.add(mesh);
          drawnLandmarkOnlyMeshes.push(mesh);
          for (const model of mesh.pickableModels) {
            if (!model.isLandmark) continue;
            if (model.primaryOsmId !== undefined) addPrimaryOsmIdAcrossZooms(mesh.tile.z, model.primaryOsmId);
            const fp = archiveModelFootprintFromTileBounds(mesh.tile.z, mesh.tile.x, mesh.tile.y, model.boundsMin, model.boundsMax);
            if (fp !== null) modelFootprints.push(fp);
          }
        }
      } else if (!namedFullTiles.has(mesh)) {
        namedFullTiles.add(mesh);
        drawnFullMeshes.push(mesh);
        for (const [zoom, ids] of mesh.replacedBuildings.byMapTileZoom) {
          for (const id of ids) addReplacedZoomId(zoom, id);
        }
        if (mesh.pickableModels.length > 0) {
          for (const model of mesh.pickableModels) {
            if (model.primaryOsmId !== undefined) addPrimaryOsmIdAcrossZooms(mesh.tile.z, model.primaryOsmId);
            const fp = archiveModelFootprintFromTileBounds(mesh.tile.z, mesh.tile.x, mesh.tile.y, model.boundsMin, model.boundsMax);
            if (fp !== null) modelFootprints.push(fp);
          }
        } else {
          const fp = archiveModelFootprintFromTileBounds(mesh.tile.z, mesh.tile.x, mesh.tile.y, mesh.boundsMinimum, mesh.boundsMaximum);
          if (fp !== null) modelFootprints.push(fp);
        }
      }
      const worldWrap = placeIn.worldWrap;
      const placement = modelTilePlacement(mesh.tile, worldWrap, input.flatRenderState);
      const heightScale = this.rise.heightScale(placeIn, time);
      const depth = (1 - heightScale) * Math.max(mesh.boundsMaximum[2], 0) * placement.scale;
      let liftWorldZ = 0;
      if (input.relief !== undefined && input.relief.isActive) {
        const ground = resolveEndureGroundRelief(mesh.tile, input.groundPlacements, input.relief, input.tileZoomLevel);
        if (ground !== undefined) {
          const cxTile = (mesh.boundsMinimum[0] + mesh.boundsMaximum[0]) * 0.5;
          const cyTile = (mesh.boundsMinimum[1] + mesh.boundsMaximum[1]) * 0.5;
          const u = Math.min(Math.max(cxTile / 4096, 0), 1);
          const v = Math.min(Math.max(1 - cyTile / 4096, 0), 1);
          const liftM = ground.metresAtTileUV(u, v);
          liftWorldZ = (liftM - input.relief.datumMetres) * input.relief.strength * input.relief.worldUnitsPerMetre;
        }
      }
      const model = new Float64Array(16);
      mat4Multiply(model, placement.modelMatrix, mesh.positionMatrix);
      model[14] = model[14]! + liftWorldZ - depth;
      const tileLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY((mesh.tile.y + 0.5) / 2 ** mesh.tile.z);
      const tileWupm = ImmersiveMapProjection.worldUnitsPerMeter(tileLatRad, input.flatRenderState.renderMapSize);
      const metersPerWorldUnit = 1 / Math.max(tileWupm, 1e-12);
      const modelSeed = modelTileWindowSeed(mesh.tile.z, mesh.tile.x, mesh.tile.y);
      const tileOriginAndScale: readonly [number, number, number, number] = [
        placement.origin[0],
        placement.origin[1],
        liftWorldZ - depth,
        metersPerWorldUnit,
      ];
      const radius = (Math.hypot(mesh.boundsMaximum[0] - mesh.boundsMinimum[0], mesh.boundsMaximum[1] - mesh.boundsMinimum[1], mesh.boundsMaximum[2] - mesh.boundsMinimum[2]) / 2) * placement.scale;
      if (!(radius > 0)) continue;
      for (let axis = 0; axis < 3; axis++) center[axis] = placement.origin[axis]! + ((mesh.boundsMinimum[axis]! + mesh.boundsMaximum[axis]!) / 2) * placement.scale;
      center[2] += liftWorldZ - depth;
      const footprint = [
        placement.origin[0] + mesh.boundsMinimum[0] * placement.scale,
        placement.origin[1] + mesh.boundsMinimum[1] * placement.scale,
        placement.origin[0] + mesh.boundsMaximum[0] * placement.scale,
        placement.origin[1] + mesh.boundsMaximum[1] * placement.scale,
      ] as const;
      const isRising = heightScale < 1;
      const casterItem: DrawItem = {
        mesh,
        model,
        groundZ: liftWorldZ,
        modelSeed,
        tileOriginAndScale,
        isRising,
        isLandmark: false,
        caster: { resident: mesh, placeIn, quarters: quartersAll },
        footprint,
        centerXY: [center[0], center[1]],
        runs: [],
        drawsCulled: false,
        triangleCount: 0,
      };
      if (!isRising && !landmarksOnly && shadowState !== undefined && this.shadowFrustum.isSphereVisible(center, radius)) {
        this.casterItems.push(casterItem);
        state.staticShadowCasters.push(casterItem.caster);
      }
      if (!this.frustum.isSphereVisible(center, radius)) continue;

      const drawCountBefore = this.drawItems.length;
      if (hasRegular) {
        const regItem: DrawItem = {
          mesh,
          model,
          groundZ: liftWorldZ,
          modelSeed,
          tileOriginAndScale,
          isRising,
          isLandmark: false,
          caster: casterItem.caster,
          footprint,
          centerXY: [center[0], center[1]],
          runs: [],
          drawsCulled: false,
          triangleCount: 0,
        };
        this.addDrawItem(regItem, input.projectionView, context, grid, culledMeshes, hasLandmarks ? mesh.regularModels : mesh.models);
      }
      if (hasLandmarks) {
        const lmkItem: DrawItem = {
          mesh,
          model,
          groundZ: liftWorldZ,
          modelSeed,
          tileOriginAndScale,
          isRising,
          isLandmark: true,
          caster: casterItem.caster,
          footprint,
          centerXY: [center[0], center[1]],
          runs: [],
          drawsCulled: false,
          triangleCount: 0,
        };
        this.addDrawItem(lmkItem, input.projectionView, context, grid, culledMeshes, mesh.landmarkModels);
      }
      if (this.drawItems.length > drawCountBefore && mesh.pickableModels.length > 0) {
        const tileModelMatrix = Float64Array.from(placement.modelMatrix);
        tileModelMatrix[14] = tileModelMatrix[14]! + liftWorldZ - depth;
        const inverseModelMatrix = new Float64Array(16);
        if (mat4Invert(inverseModelMatrix, tileModelMatrix)) {
          this.lastDrawnTiles.push({
            tileKey: tileKey(mesh.tile),
            modelMatrix: tileModelMatrix,
            inverseModelMatrix,
            landmarksOnly,
            pickableModels: mesh.pickableModels,
          });
        }
      }
    }
    state.drawnModelIDs = this.modelIDs(drawnFullMeshes, drawnLandmarkOnlyMeshes);
    state.drawnModelPrimaryOsmIds = primaryOsmIds;
    state.replacedBuildings = replacedByZoom.size > 0 ? new ReplacedBuildings(replacedByZoom) : ReplacedBuildings.none;
    state.setModelFootprints(modelFootprints);
    state.hasShadowCasters ||= this.casterItems.length > 0;
    state.hasDrawnModels ||= this.drawItems.length > 0;
  }

  /** The ids of every drawn model (full tiles contribute all modelIDs; `landmarksOnly` horizon tiles contribute ONLY landmarkModelIDs). */
  private modelIDs(fullMeshes: readonly ModelTileMesh[], landmarkOnlyMeshes: readonly ModelTileMesh[]): ReadonlySet<string> {
    const uniqueFull = new Set(fullMeshes);
    const uniqueLandmark = new Set<ModelTileMesh>();
    for (const mesh of landmarkOnlyMeshes) {
      if (!uniqueFull.has(mesh)) uniqueLandmark.add(mesh);
    }
    const last = this.namedModels;
    const same =
      uniqueFull.size === last.fullMeshes.size &&
      uniqueLandmark.size === last.landmarkMeshes.size &&
      [...uniqueFull].every((mesh) => last.fullMeshes.has(mesh)) &&
      [...uniqueLandmark].every((mesh) => last.landmarkMeshes.has(mesh));
    if (!same) {
      const ids = new Set<string>();
      for (const mesh of uniqueFull) for (const id of mesh.modelIDs) ids.add(id);
      for (const mesh of uniqueLandmark) for (const id of mesh.landmarkModelIDs) ids.add(id);
      this.namedModels = { fullMeshes: uniqueFull, landmarkMeshes: uniqueLandmark, ids };
    }
    return this.namedModels.ids;
  }

  /**
   * A tile in the world pass: the runs of its models in view and large
   * enough, and, for a standing tile, its triangles culled on the GPU into
   * its culled index buffer. A tile drawn twice in a frame (two world
   * copies in view) culls for its first copy and draws its runs for the
   * other, and a rising one draws its runs: the culled buffer is the
   * frame's for one matrix, and a rising tile is a few frames.
   */
  private addDrawItem(
    item: DrawItem,
    projectionView: Mat4,
    context: FrameContext,
    grid: SampleGrid,
    culledMeshes: Set<ModelTileMesh>,
    models: readonly { readonly firstIndex: number; readonly indexCount: number; readonly boundsMinimum: readonly [number, number, number]; readonly boundsMaximum: readonly [number, number, number] }[],
  ): void {
    const { mesh } = item;
    if (models.length === 0) {
      if (item.isLandmark) return;
      item.runs = [0, Math.floor(mesh.indexCount / 3)];
      item.triangleCount = item.runs[1]!;
    } else {
      mat4Multiply(this.composed, projectionView, item.model);
      item.runs = visibleModelRuns(models, mesh.boundsMinimum, mesh.boundsMaximum, this.composed, context.drawWidth, context.drawHeight, grid);
      item.triangleCount = runTriangleCount(item.runs);
    }
    if (item.triangleCount === 0) return;
    if (this.culler !== undefined && models === mesh.models && mesh.models.length > 0 && !item.isRising && !culledMeshes.has(mesh)) {
      culledMeshes.add(mesh);
      item.drawsCulled = true;
    }
    this.drawItems.push(item);
  }

  /** The world pass's records, written now so the culled draws name theirs, and the triangle culling. */
  prepareGPU(context: FrameContext, encoder: GPUCommandEncoder, timestamps: (label: string) => { timestampWrites?: GPUComputePassTimestampWrites }): void {
    this.reserveRecords();
    const night = this.nightFactor;
    const uplight = night > 0.01 ? night : 0;
    this.records = this.drawItems.map((item) =>
      this.writeRecord(
        item.model,
        this.depthBias,
        night,
        item.isLandmark ? uplight : 0,
        item.isLandmark ? 1 : 0,
        item.groundZ,
        item.modelSeed,
        item.tileOriginAndScale,
      ),
    );
    const culler = this.culler;
    if (culler === undefined) return;
    const jobs: TriangleCullJob[] = [];
    this.drawItems.forEach((item, i) => {
      if (item.drawsCulled) jobs.push({ mesh: item.mesh, projectionView: this.projectionView, model: item.model, depthBias: this.depthBias, runs: item.runs, triangleCount: item.triangleCount, record: this.records[i]! });
    });
    culler.encode(encoder, jobs, context.drawWidth, context.drawHeight, sampleGrid(this.sampleCount), timestamps);
  }

  /** Uploads this frame's 112-byte `ModelTileDraw` records before the frame submits. */
  flush(): void {
    if (this.usedRecords > 0) {
      this.device.queue.writeBuffer(this.recordBuffer, 0, this.recordStaging, 0, this.usedRecords * MODEL_TILE_RECORD_FLOATS);
    }
  }

  frameCommitted(): void {
    for (const buf of this.retiredBuffers) buf.destroy();
    this.retiredBuffers = [];
  }

  contributeAvailability(availability: { sceneModelsEnabled: boolean }): void {
    availability.sceneModelsEnabled ||= this.drawItems.length > 0;
  }

  encode(layer: RenderLayer, pass: GPURenderPassEncoder, _context: FrameContext): void {
    const slot = ShadowCascadeAtlas.slotOfCasterLayer(layer);
    if (slot !== undefined) {
      this.drawCasters(pass, slot);
      return;
    }
    if (layer === "sceneModels") this.drawModels(pass);
  }

  /**
   * The models in the world pass: opaque, depth tested and written, raising
   * the surface mask bit where they land, nearer in depth than they stand by
   * the bias at the camera's zoom. A tile binds its buffers and its texture
   * array once and draws its culled triangles in one indirect call, or its
   * runs of models one call each.
   */
  private drawModels(pass: GPURenderPassEncoder): void {
    if (this.drawItems.length === 0) return;
    const p = this.pipelines.pipelines;
    const records = this.records;
    pass.setBindGroup(0, this.frame.bindGroup());
    pass.setBindGroup(1, this.recordGroup);
    pass.setStencilReference(TileSourceStencilPriority.surfaceMaskBit);
    // Every standing tile under one pipeline, then the rising ones with what is below the ground dropped.
    for (const rising of [false, true]) {
      let selected = false;
      this.drawItems.forEach((item, i) => {
        if (item.isRising !== rising) return;
        if (!selected) {
          pass.setPipeline(rising ? p.modelTileClipped : p.modelTile);
          selected = true;
        }
        pass.setBindGroup(2, item.mesh.textureGroup);
        pass.setVertexBuffer(0, item.mesh.vertexBuffer);
        const culled = item.drawsCulled ? this.culler?.drawArguments(item.mesh) : undefined;
        if (culled !== undefined) {
          pass.setIndexBuffer(item.mesh.culledIndexBuffer, "uint32");
          pass.drawIndexedIndirect(culled, 0);
          return;
        }
        pass.setIndexBuffer(item.mesh.indexBuffer, "uint32");
        for (let run = 0; run < item.runs.length; run += 2) pass.drawIndexed(item.runs[run + 1]! * 3, 1, item.runs[run]! * 3, 0, records[i]!);
      });
    }
  }

  /**
   * Depth-only replay of the tiles from the light's camera, both faces, one
   * draw a tile. A pass over a kept slice draws the casters it adds alone,
   * or every caster over the region it draws again.
   */
  private drawCasters(pass: GPURenderPassEncoder, slot: ShadowCascadeSlot): void {
    const shadows = this.frame.shadows.frameState;
    const lightProjectionView = shadows === undefined ? undefined : ShadowFrameState.lightProjectionView(shadows, slot);
    if (lightProjectionView === undefined || this.casterItems.length === 0) return;
    const plan = ShadowFrameState.casterPass(shadows!, slot);
    const added = plan?.region === undefined ? plan?.added : undefined;
    const hole = plan?.hole;
    let bound = false;
    for (const item of this.casterItems) {
      if (added !== undefined && !added.has(ShadowMapReuseController.casterKey(item.caster))) continue;
      // The hole holds the longest shadow on the plane: a tile whose whole footprint lies in it casts only where the near window is read.
      if (hole !== undefined && footprintInDisc(item.footprint, hole.x, hole.y, hole.radius)) continue;
      if (!bound) {
        pass.setPipeline(this.pipelines.pipelines.modelTileCaster);
        pass.setBindGroup(0, this.pipelines.emptyGroup);
        pass.setBindGroup(1, this.recordGroup);
        bound = true;
      }
      mat4Multiply(this.composed, lightProjectionView, item.model);
      const instance = this.writeRecord(this.composed, 0, 0, 0, 0, item.groundZ, item.modelSeed, item.tileOriginAndScale);
      pass.setVertexBuffer(0, item.mesh.vertexBuffer);
      pass.setIndexBuffer(item.mesh.indexBuffer, "uint32");
      pass.drawIndexed(item.mesh.indexCount, 1, 0, 0, instance);
    }
  }

  /** One draw's 112-byte record: matrix, depth bias, nocturnal/landmark uplight, `groundZ`, `modelSeed`, and `tileOriginAndScale` (`ModelTileDraw`). */
  private writeRecord(
    matrix: Mat4,
    depthBias: number,
    nightFactor = 0,
    landmarkUplight = 0,
    isLandmark = 0,
    groundZ = 0,
    modelSeed = 0,
    tileOriginAndScale: readonly [number, number, number, number] = [0, 0, 0, 1],
  ): number {
    const instance = this.usedRecords++;
    const base = instance * MODEL_TILE_RECORD_FLOATS;
    writeModelTileDrawRecord(
      this.recordStaging,
      this.recordStagingU32,
      base,
      matrix,
      depthBias,
      nightFactor,
      landmarkUplight,
      isLandmark,
      groundZ,
      modelSeed,
      tileOriginAndScale,
    );
    return instance;
  }

  private reserveRecords(): void {
    const needed = this.drawItems.length + 2 * this.casterItems.length;
    const capacity = this.recordStaging.length / MODEL_TILE_RECORD_FLOATS;
    if (needed <= capacity) return;
    let next = capacity;
    while (next < needed) next *= 2;
    this.recordStaging = new Float32Array(next * MODEL_TILE_RECORD_FLOATS);
    this.recordStagingU32 = new Uint32Array(this.recordStaging.buffer);
    this.retiredBuffers.push(this.recordBuffer);
    this.recordBuffer = this.makeRecordBuffer(next);
    this.recordGroup = this.makeRecordGroup();
  }

  private makeRecordBuffer(records: number): GPUBuffer {
    return this.device.createBuffer({
      label: "model tile draws",
      size: records * MODEL_TILE_DRAW_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  private makeRecordGroup(): GPUBindGroup {
    return this.device.createBindGroup({
      label: "model tile draws",
      layout: this.pipelines.modelTileDrawLayout,
      entries: [{ binding: 0, resource: { buffer: this.recordBuffer } }],
    });
  }

  /**
   * Another archive in place of this one, or none: the tiles of the last
   * let go and the rise started again, the pipelines and the culling kept.
   */
  replaceArchive(store: VersionedTileStore<ModelTileMesh> | undefined, uploader: ModelTileUploader | undefined): void {
    this.uploader?.destroy();
    this.store?.destroy();
    this.store = store;
    this.uploader = uploader;
    this.drawItems = [];
    this.lastDrawnTiles = [];
    this.rise.reset();
    if (this.store === undefined && this.horizonStore === undefined) {
      this.sceneModelState.setModelFootprints([]);
    }
  }

  /** Replaces the dedicated distant-horizon landmark archive store (`settings.landmarkArchive`). */
  replaceHorizonArchive(store: VersionedTileStore<ModelTileMesh> | undefined, uploader: ModelTileUploader | undefined): void {
    this.horizonUploader?.destroy();
    this.horizonStore?.destroy();
    this.horizonStore = store;
    this.horizonUploader = uploader;
    this.drawItems = [];
    this.lastDrawnTiles = [];
    if (this.store === undefined && this.horizonStore === undefined) {
      this.sceneModelState.setModelFootprints([]);
    }
  }

  /**
   * Draws archive model tiles into the mirrored half-res planar water reflection pass,
   * clipped below `waterClipZ` and distance-culled at 3200 m (matching procedural buildings).
   * Zero cost when not called (water reflection inactive).
   */
  encodeReflection(
    pass: GPURenderPassEncoder,
    mirrorPV: ArrayLike<number>,
    mirrorEye: readonly [number, number, number],
    waterClipZ: number,
    cameraEye: readonly [number, number, number],
    metersPerUnit: number,
  ): void {
    if (this.drawItems.length === 0) return;
    const kept: DrawItem[] = [];
    for (const item of this.drawItems) {
      if (item.runs.length === 0) continue;
      const distM = Math.hypot(item.centerXY[0] - cameraEye[0], item.centerXY[1] - cameraEye[1]) * metersPerUnit;
      if (distM > 3200) continue;
      kept.push(item);
    }
    if (kept.length === 0) return;

    if (this.reflCameraBuffer === null) {
      this.reflCameraBuffer = this.device.createBuffer({
        label: "model tile reflection camera",
        size: CAMERA_UNIFORM_BYTE_LENGTH,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
    }
    writeCameraUniform(this.reflCameraStaging, 0, mirrorPV as Mat4, mirrorEye);
    this.device.queue.writeBuffer(this.reflCameraBuffer, 0, this.reflCameraStaging);

    const capacity = this.reflRecordStaging.length / MODEL_TILE_RECORD_FLOATS;
    if (this.reflRecordBuffer === null || kept.length > capacity) {
      let next = Math.max(16, capacity);
      while (next < kept.length) next *= 2;
      this.reflRecordStaging = new Float32Array(next * MODEL_TILE_RECORD_FLOATS);
      this.reflRecordStagingU32 = new Uint32Array(this.reflRecordStaging.buffer);
      if (this.reflRecordBuffer !== null) this.retiredBuffers.push(this.reflRecordBuffer);
      this.reflRecordBuffer = this.device.createBuffer({
        label: "model tile reflection draws",
        size: next * MODEL_TILE_DRAW_BYTES,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      this.reflRecordGroup = this.device.createBindGroup({
        label: "model tile reflection draws",
        layout: this.pipelines.modelTileDrawLayout,
        entries: [{ binding: 0, resource: { buffer: this.reflRecordBuffer } }],
      });
    }

    const night = this.nightFactor;
    const uplight = night > 0.01 ? night : 0;
    for (let i = 0; i < kept.length; i++) {
      const item = kept[i]!;
      writeModelTileDrawRecord(
        this.reflRecordStaging,
        this.reflRecordStagingU32,
        i * MODEL_TILE_RECORD_FLOATS,
        item.model,
        0,
        night,
        item.isLandmark ? uplight : 0,
        item.isLandmark ? 1 : 0,
        waterClipZ,
        item.modelSeed,
        item.tileOriginAndScale,
      );
    }
    this.device.queue.writeBuffer(this.reflRecordBuffer, 0, this.reflRecordStaging, 0, kept.length * MODEL_TILE_RECORD_FLOATS);

    const p = this.pipelines.pipelines;
    pass.setPipeline(p.modelTileRefl);
    pass.setBindGroup(0, this.frame.bindGroupWithCamera(this.reflCameraBuffer));
    pass.setBindGroup(1, this.reflRecordGroup!);
    for (let i = 0; i < kept.length; i++) {
      const item = kept[i]!;
      pass.setBindGroup(2, item.mesh.textureGroup);
      pass.setVertexBuffer(0, item.mesh.vertexBuffer);
      pass.setIndexBuffer(item.mesh.indexBuffer, "uint32");
      for (let run = 0; run < item.runs.length; run += 2) {
        pass.drawIndexed(item.runs[run + 1]! * 3, 1, item.runs[run]! * 3, 0, i);
      }
    }
  }

  /** Lets go of every loaded tile and restarts the rise. */
  destroy(): void {
    this.lastDrawnTiles = [];
    this.sceneModelState.setModelFootprints([]);
    this.frameCommitted();
    this.recordBuffer.destroy();
    this.reflCameraBuffer?.destroy();
    this.reflCameraBuffer = null;
    this.reflRecordBuffer?.destroy();
    this.reflRecordBuffer = null;
    this.reflRecordGroup = null;
    this.culler?.destroy();
    this.uploader?.destroy();
    this.store?.destroy();
    this.horizonUploader?.destroy();
    this.horizonStore?.destroy();
    this.rise.reset();
  }
}

/** Whether a footprint (minimum x, y, maximum x, y) lies wholly inside a disc. */
function footprintInDisc(footprint: readonly [number, number, number, number], x: number, y: number, radius: number): boolean {
  const dx = Math.max(Math.abs(footprint[0] - x), Math.abs(footprint[2] - x));
  const dy = Math.max(Math.abs(footprint[1] - y), Math.abs(footprint[3] - y));
  return dx * dx + dy * dy <= radius * radius;
}
