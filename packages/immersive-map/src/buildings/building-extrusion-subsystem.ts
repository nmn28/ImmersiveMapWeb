// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The map's buildings from zoom 13 on, a port of the Swift
 * `BuildingExtrusionRenderSubsystem` and `BuildingExtrusionDrawer`: opaque
 * geometry straight into the world pass, before the ground, which then fails
 * its depth test under them, and the same geometry depth-only from the
 * light's camera into each window of the shadow map whose pass runs. Each
 * frame it names the building tiles in view, takes the ones the store has on
 * the GPU and what stands in for the rest (`placeBuildingTiles`): each tile
 * in its own square and never two over one ground, so nothing keeps tiles
 * apart per pixel, and a building casts once a window. A map without a
 * source of buildings draws none.
 *
 * The buildings a drawn model stands in for
 * (`SceneModelFrameState.drawnModelIDs`) are left out of both the world pass
 * and the shadow casters of the same frame, and their tile still draws in
 * one call a run, from a working index buffer without them
 * (`HiddenBuildingIndexBuffers`, filled by a compute pass in `prepareGPU`).
 * Until its model draws a building stands as any other, so there is never a
 * frame with neither and none with both.
 *
 * The buildings stand from a camera zoom on
 * (`ExtrusionSettings.buildingsMinimumZoom`). Each tile's grow out of the
 * flat map from the frame they first stand in (`ExtrusionRise`), their
 * shadows with them in steps (`riseShadowSteps`), and a tile taking over from
 * the tiles that drew there keeps their height. Short of that zoom, in tiles
 * coarser than the ones that rise, and under a style that raises no
 * building, they lie flat on the ground and cast nothing.
 *
 * A placement draws one call for every run of consecutive quarters it draws
 * (`BuildingPlacement.quarters`). The world pass leaves out the quarters out
 * of the camera's view, and each window's casters the quarters outside the
 * window's square in the light's view (`visibleQuarters`, neither in Swift),
 * and the far window's casters the quarters inside its caster hole
 * (`ShadowCasterPassPlan.hole`). A pass that only adds casters over its kept
 * slice draws those alone (`ShadowCasterPassPlan.added`), and a pass that
 * clears the region the casters that left covered draws every caster over
 * that region. On the ground relief each building stands level at the
 * terrain's height under its anchor (`BuildingReliefLifts`,
 * tile-extruded.wgsl `kExtrudedRelief`), its tile's lifts bound at group 3.
 *
 * It updates before the model tiles, whose models take the height of the
 * buildings they come in over (`standing`), and before the labels and the
 * trees, which read the roofs.
 */

import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { type Mat4, mat4Multiply } from "../math/matrix.ts";
import type { RenderLayer } from "../render/core/render-layer.ts";
import type { SceneModelFrameState } from "../render/core/scene-model-frame-state.ts";
import type { FrameContext, RenderSubsystem } from "../render/frame-engine.ts";
import { ShadowCascadeAtlas } from "../shadows/shadow-cascade-atlas.ts";
import { ShadowFrameState } from "../shadows/shadow-frame-state.ts";
import { type ShadowCasterKeyPlacement, type ShadowCasterPassPlan, ShadowMapReuseController } from "../shadows/shadow-map-reuse-controller.ts";
import type { ExtrusionSettings } from "../configuration/scene-settings.ts";
import type { StandingBuildings } from "../scene-models/model-tiles/model-tile-render-subsystem.ts";
import { TileSourceStencilPriority } from "../tile/drawers/depth-rank.ts";
import type { VersionedTileStore } from "../tile/loading/versioned/versioned-tile-store.ts";
import { visibleTileKey, type VisibleTile } from "../tile/placement/place-tile.ts";
import { BUILDING_LIFT_UNIFORM_BYTES, type StandingPipelines } from "../tile/pipelines/standing-pipelines.ts";
import { squaresOverlap, standingCeiling, type StandingFrame, type StandingFrameState } from "../tile/subsystems/standing-frame.ts";
import { quarterRuns } from "../tile/tile-quarters.ts";
import { type Tile, tileKey } from "../tile/tile.ts";
import { quartersOutsideDisc, visibleQuarters } from "../tile/visibility/quarter-frustum.ts";
import { TileDemandPriorityMath } from "../tile/visibility/tile-demand-priority-math.ts";
import { ExtrusionRise } from "../utils/extrusion-rise.ts";
import { BuildingRoofCoverage, coarsestRaisedZoom, placeBuildingTiles, wantedBuildingTiles } from "./building-coverage.ts";
import { BuildingIndexCopier } from "./building-index-copier.ts";
import { type BuildingLifts, BuildingReliefLifts } from "./building-relief-lifts.ts";
import type { BuildingTile } from "./building-tile.ts";
import { HiddenBuildingIndexBuffers, type HiddenBuildingIndices } from "./hidden-building-index-buffers.ts";

/** The caster identity of a tile drawing nothing: every building of it is hidden. */
const hiddenWhole = {};

/**
 * The share of their height the buildings lying flat draw at: off zero, since
 * the roofs' normals come out of the scaled matrix, and far under what shows.
 * A tile on its way up is kept off zero by it too.
 */
const flatHeightScale = 0.001;

/**
 * How many times the shadow map is drawn again while a tile rises: its
 * shadows grow in these steps (every 0.1 s over a rise of 0.6 s), not
 * every frame, so a frame of a rising city pays for a caster pass only now
 * and then. Not in Swift, which draws the casters again every frame of the
 * rise. A step adds over the kept shadow map the
 * tiles that rose alone (`ShadowCasterPassPlan.added`).
 */
export const riseShadowSteps = 6;

/** One building tile the frame draws. */
interface DrawnTile {
  readonly placeIn: VisibleTile;
  readonly quarters: number;
  readonly tile: BuildingTile;
  /** The share of their height the buildings draw at, kept off zero. */
  readonly heightScale: number;
  /** The same for their shadows, which rise in steps. At 0 nothing is cast. */
  readonly riseStep: number;
  /** Whether the buildings lie on the ground. */
  readonly isFlat: boolean;
  readonly lifts: GPUBindGroup | undefined;
  readonly liftsKey: BuildingLifts | undefined;
}

export class BuildingExtrusionSubsystem implements RenderSubsystem {
  readonly name = "BuildingExtrusion";
  readonly layers: readonly RenderLayer[] = ["buildingExtrusion", "shadowCasters", "farShadowCasters"];
  /** The roofs of the buildings the frame draws, what the labels and the trees read. */
  readonly roofs = new BuildingRoofCoverage();
  private readonly rise = new ExtrusionRise<VisibleTile>(visibleTileKey);
  private drawn: DrawnTile[] = [];
  /** The squares the last frame drew, for what stands in for a tile on its way (`placeBuildingTiles`). */
  private shown: VisibleTile[] = [];
  private standingTiles: StandingBuildings[] = [];
  private tiles = 0;
  private pending = 0;
  private readonly copier: BuildingIndexCopier;
  private readonly hidden: HiddenBuildingIndexBuffers<BuildingTile>;
  private readonly reliefLifts = new BuildingReliefLifts<BuildingTile>();
  /** Each tile's lifts on the GPU, by the lifts they were made from. */
  private liftGroups = new Map<BuildingLifts, { buffer: GPUBuffer; group: GPUBindGroup }>();
  private readonly liftUniform: GPUBuffer;
  private readonly liftUniformStaging = new Float32Array(BUILDING_LIFT_UNIFORM_BYTES / 4);
  /** The group of a draw with no lifts: one lift of 0 under the frame's uniform. */
  private readonly emptyLifts: GPUBindGroup;
  private readonly emptyLiftBuffer: GPUBuffer;
  /** A shadow signature of the lifts: the casters are drawn again when the buildings stand elsewhere. */
  private liftSignature = 0;
  private signature = 0;
  private readonly styleGroups = new WeakMap<BuildingTile, GPUBindGroup>();
  private readonly model: Mat4 = new Float64Array(16);
  private readonly composed: Mat4 = new Float64Array(16);
  private cachedHiddenAppRef: ReadonlySet<bigint | number> | null = null;
  private cachedHiddenReplacedRef: unknown = null;
  private cachedHiddenPrimaryRef: ReadonlySet<number> | null = null;
  private cachedHiddenFeatureIds: ReadonlySet<bigint | number> = new Set();

  constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: StandingPipelines,
    private readonly frame: StandingFrame,
    /** The extrusion settings, read each frame so a change applies to the open map. */
    private readonly extrusion: () => ExtrusionSettings,
    private readonly state: () => StandingFrameState,
    /** The source's store, asked for every frame: another source set on the open map is another store. `undefined` for a map without a source of buildings. */
    private readonly store: () => VersionedTileStore<BuildingTile> | undefined,
    private readonly models: SceneModelFrameState,
  ) {
    this.copier = new BuildingIndexCopier(device);
    this.hidden = new HiddenBuildingIndexBuffers<BuildingTile>(({ buffer, geometry }, layout) =>
      this.copier.make({ arena: buffer, firstIndex: geometry.firstIndex, indexFormat: geometry.indexFormat }, layout),
    );
    this.liftUniform = device.createBuffer({ label: "building lift", size: BUILDING_LIFT_UNIFORM_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.emptyLiftBuffer = device.createBuffer({ label: "building lifts empty", size: 4, usage: GPUBufferUsage.STORAGE });
    this.emptyLifts = this.liftGroup(this.emptyLiftBuffer);
  }

  /**
   * The tiles whose buildings stand this frame, with the step of their rise:
   * the shadow gate's casters. Read once every subsystem has updated, since
   * a tile with buildings left out for a model is another caster.
   */
  get casters(): ShadowCasterKeyPlacement[] {
    this.hidden.update(this.models.drawnModelIDs, this.hiddenFeatureIds());
    return this.drawn.filter((d) => !d.isFlat).map((d) => this.caster(d));
  }

  /** The building tiles standing this frame, and since when. */
  get standing(): readonly StandingBuildings[] {
    return this.standingTiles;
  }

  /** Another number whenever a roof is at another height or in another tile: the labels on the roofs follow it. */
  get roofsSignature(): number {
    return this.signature;
  }

  /**
   * The relief's lifts: a lift redraws the shadow map. The rise steps
   * (`riseShadowSteps`) travel in each placement's `riseStep` (`casters`),
   * so a step adds the tiles that rose over the map.
   */
  get shadowRiseSignature(): number {
    return this.liftSignature;
  }

  /** Whether a tile is still rising and the frames have to keep coming. */
  get isRising(): boolean {
    return this.rise.isAnimating;
  }

  /** The building tiles the last frame asked for. */
  get tileCount(): number {
    return this.tiles;
  }

  /** The ones of them on their way. */
  get pendingCount(): number {
    return this.pending;
  }

  update(context: FrameContext): void {
    const { groundPlacements, relief, timeSeconds } = this.state();
    const placements = this.planPlacements();
    const extrusion = this.extrusion();
    const cameraRaises = context.planningZoom >= extrusion.buildingsMinimumZoom;
    const coarsestRaised = coarsestRaisedZoom(extrusion.buildingsMinimumZoom);
    const stands = placements.map(({ tile, placeIn }) => cameraRaises && placeIn.tile.z >= coarsestRaised && !tile.isFlat);
    // A tile taking over the ground of standing buildings keeps their height.
    this.rise.advance(
      placements.filter((_, i) => stands[i]).map((p) => p.placeIn),
      timeSeconds,
      extrusion.riseSeconds,
      squaresOverlap,
    );
    this.roofs.clear();
    this.liftSignature = 0;
    // Each tile's lifts over the relief, made once a terrain.
    const lifts = this.reliefLifts.update(
      placements.map((p) => p.tile),
      groundPlacements,
      relief,
    );
    if (relief?.isActive === true && placements.length > 0) {
      this.liftUniformStaging[0] = relief.worldUnitsPerMetre;
      this.liftUniformStaging[1] = relief.datumMetres;
      this.liftUniformStaging[2] = relief.strength;
      this.device.queue.writeBuffer(this.liftUniform, 0, this.liftUniformStaging);
      this.liftSignature = relief.version * 1e-3 + relief.datumMetres * 1e-6 + relief.strength * 1e-2;
    }
    this.standingTiles = [];
    let signature = placements.length;
    this.drawn = placements.map(({ placeIn, quarters, tile }, i) => {
      const isFlat = !stands[i];
      const scale = isFlat ? 0 : this.rise.heightScale(placeIn, timeSeconds);
      const tileLifts = lifts[i];
      const { z, x, y } = tile.tile;
      this.roofs.add(z, x, y, quarters, tile.id, tile.contents, scale);
      // A hash of 31 bits: a number the labels' fingerprint holds whole.
      for (const value of [tile.id, quarters, Math.round(scale * 65536)]) signature = (Math.imul(signature, 31) + value) & 0x7fffffff;
      const since = isFlat ? undefined : this.rise.startTime(placeIn);
      if (since !== undefined) this.standingTiles.push({ placeIn, since });
      return {
        placeIn,
        quarters,
        tile,
        heightScale: Math.max(scale, flatHeightScale),
        // The shadow map follows the rise in steps, the last one the full height.
        riseStep: Math.floor(scale * riseShadowSteps) / riseShadowSteps,
        isFlat,
        lifts: tileLifts === undefined ? undefined : this.liftsOnGpu(tileLifts),
        liftsKey: tileLifts,
      };
    });
    this.signature = signature;
  }

  /** The frame's building tiles: asks the store for the ones in view, nearest first, and places what is in. */
  private planPlacements(): { placeIn: VisibleTile; quarters: number; tile: BuildingTile }[] {
    this.tiles = 0;
    this.pending = 0;
    const store = this.store();
    if (store === undefined) {
      this.shown = [];
      return [];
    }
    const { visibleTiles, centerWorldMercator, renderSurfaceMode } = this.state();
    const wanted = TileDemandPriorityMath.sortedByCameraProximity(wantedBuildingTiles(visibleTiles, renderSurfaceMode === "flat"), centerWorldMercator, renderSurfaceMode);
    const unique = new Map<string, Tile>();
    for (const { tile } of wanted) if (!unique.has(tileKey(tile))) unique.set(tileKey(tile), tile);
    const { ready, pending } = store.contents([...unique.values()]);
    this.tiles = unique.size;
    this.pending = pending.length;
    const readyByTile = new Map(ready.map((tile) => [tileKey(tile.tile), tile]));
    const placements = placeBuildingTiles(
      wanted,
      (tile) => (readyByTile.has(tileKey(tile)) ? "ready" : store.isKnownEmpty(tile) ? "empty" : "absent"),
      this.shown,
      () => store.drawableTiles(),
    ).flatMap(({ placeIn, quarters }) => {
      const tile = readyByTile.get(tileKey(placeIn.tile)) ?? store.heldContents(placeIn.tile);
      if (tile === undefined) return [];
      const effectiveQuarters = this.models.uncoveredBuildingQuarters(tile.tile, quarters);
      return effectiveQuarters === 0 ? [] : [{ placeIn, quarters: effectiveQuarters, tile }];
    });
    this.shown = placements.map((p) => p.placeIn);
    return placements;
  }

  /** What a tile's buildings cast as: a tile with buildings left out is another caster, its shadows change with them. */
  private caster({ tile, placeIn, quarters, riseStep }: DrawnTile): ShadowCasterKeyPlacement {
    const indices = this.hidden.indices(tile);
    const resident = indices.kind === "whole" ? tile : indices.kind === "working" ? indices.buffer : hiddenWhole;
    return { resident, placeIn, quarters, riseStep };
  }

  /** The working index buffers the frame draws from, made and filled before its passes. */
  prepareGPU(_context: FrameContext, encoder: GPUCommandEncoder): void {
    this.hidden.update(this.models.drawnModelIDs, this.hiddenFeatureIds());
    for (const { tile } of this.drawn) this.hidden.indices(tile);
    this.copier.encode(encoder);
  }

  /** Effective OSM/feature IDs hidden from engine extrusions (`appHiddenOsmIds` + `replacedBuildings` + `drawnModelPrimaryOsmIds`). */
  private hiddenFeatureIds(): ReadonlySet<bigint | number> {
    const app = this.models.appHiddenOsmIds;
    const replaced = this.models.replacedBuildings;
    const primary = this.models.drawnModelPrimaryOsmIds;
    if (app === this.cachedHiddenAppRef && replaced === this.cachedHiddenReplacedRef && primary === this.cachedHiddenPrimaryRef) {
      return this.cachedHiddenFeatureIds;
    }
    this.cachedHiddenAppRef = app;
    this.cachedHiddenReplacedRef = replaced;
    this.cachedHiddenPrimaryRef = primary;
    if (app.size === 0 && replaced.isEmpty && primary.size === 0) {
      this.cachedHiddenFeatureIds = app;
      return app;
    }
    if (replaced.isEmpty && primary.size === 0) {
      this.cachedHiddenFeatureIds = app;
      return app;
    }
    const merged = new Set<bigint | number>(app);
    for (const id of primary) merged.add(id);
    for (const ids of replaced.byMapTileZoom.values()) {
      for (const id of ids) merged.add(id);
    }
    for (const id of replaced.globalHiddenIds) merged.add(id);
    this.cachedHiddenFeatureIds = merged;
    return merged;
  }

  /** A tile's lifts on the GPU, made once for its lifts. */
  private liftsOnGpu(lifts: BuildingLifts): GPUBindGroup {
    let entry = this.liftGroups.get(lifts);
    if (entry === undefined) {
      const buffer = this.device.createBuffer({ label: "building lifts", size: Math.max(4, lifts.metres.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
      this.device.queue.writeBuffer(buffer, 0, lifts.metres as Float32Array<ArrayBuffer>);
      entry = { buffer, group: this.liftGroup(buffer) };
      this.liftGroups.set(lifts, entry);
    }
    return entry.group;
  }

  private liftGroup(buffer: GPUBuffer): GPUBindGroup {
    return this.device.createBindGroup({
      label: "building lifts",
      layout: this.pipelines.liftsLayout,
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: { buffer: this.liftUniform } },
      ],
    });
  }

  /** Lets go of the lifts' buffers no drawn placement reads, after the frame that may read them is submitted. */
  frameCommitted(): void {
    this.copier.frameCommitted();
    if (this.liftGroups.size === 0) return;
    const held = new Set<BuildingLifts>();
    for (const d of this.drawn) if (d.liftsKey !== undefined) held.add(d.liftsKey);
    if (held.size === this.liftGroups.size) return;
    const kept = new Map<BuildingLifts, { buffer: GPUBuffer; group: GPUBindGroup }>();
    for (const [key, entry] of this.liftGroups) {
      if (held.has(key)) kept.set(key, entry);
      else entry.buffer.destroy();
    }
    this.liftGroups = kept;
  }

  destroy(): void {
    this.roofs.free();
    this.hidden.destroy();
    this.copier.destroy();
    for (const entry of this.liftGroups.values()) entry.buffer.destroy();
    this.liftGroups.clear();
    this.liftUniform.destroy();
    this.emptyLiftBuffer.destroy();
  }

  encode(layer: RenderLayer, pass: GPURenderPassEncoder, context: FrameContext): void {
    if (this.drawn.length === 0) return;
    const slot = ShadowCascadeAtlas.slotOfCasterLayer(layer);
    if (slot !== undefined) {
      const shadows = this.frame.shadows.frameState;
      const lightProjectionView = shadows === undefined ? undefined : ShadowFrameState.lightProjectionView(shadows, slot);
      if (lightProjectionView) this.drawCasters(pass, context, lightProjectionView, ShadowFrameState.casterPass(shadows!, slot));
      return;
    }
    if (layer === "buildingExtrusion") this.drawBuildings(pass, context);
  }

  /** The buildings into the world pass, one draw a run of quarters, back faces culled. */
  private drawBuildings(pass: GPURenderPassEncoder, context: FrameContext): void {
    const { flatRenderState } = this.state();
    pass.setBindGroup(0, this.frame.bindGroup());
    // World units per metre along z for the depth cue's gradient: the tile
    // zoom cancels between the vertices' metres and the tile's matrix (the
    // style's anchor zoom of 16), so one constant serves every tile.
    const metersToWorldZ = flatRenderState.renderMapSize / (4096 * 65536);
    const instances = this.drawn.map((drawn) => {
      const record = this.writeRecord(context, drawn, drawn.heightScale, undefined);
      // The gradient darkens toward the ground, and a building lying on it is
      // no wall's foot: with no scale any height is past the gradient's end.
      context.drawParameters.f32[record.index + 16] = drawn.isFlat ? 0 : metersToWorldZ;
      return record.instance;
    });
    const draws = context.drawParameters.bindGroup(this.pipelines.drawLayout);
    pass.setBindGroup(1, draws);
    const { projectionView } = this.state();
    const ceiling = standingCeiling(flatRenderState.renderMapSize);
    let selectedRelief: boolean | undefined;
    this.drawn.forEach((drawn, i) => {
      const { tile, placeIn, lifts } = drawn;
      const indices = this.hidden.indices(tile);
      if (indices.kind === "none") return;
      const { geometry } = tile;
      const { x, y, z } = tile.tile;
      const [ox, oy, size] = ImmersiveMapProjection.flatTileOriginAndSize(x, y, z, placeIn.worldWrap, flatRenderState.pan, flatRenderState.renderMapSize);
      // On the relief the buildings stand on the terrain, so their ceiling is the frame's highest ground too.
      const quarters = lifts === undefined ? visibleQuarters(projectionView, ox, oy, size, ceiling, drawn.quarters, geometry.quarterIndexStarts.length === 5) : drawn.quarters;
      if (quarters === 0) return;
      // The relief variant with the tile's lifts for a tile whose terrain is in, the plain one for the rest.
      if ((lifts !== undefined) !== selectedRelief) {
        selectedRelief = lifts !== undefined;
        pass.setPipeline(selectedRelief ? this.pipelines.buildingRelief : this.pipelines.building);
      }
      pass.setBindGroup(3, lifts ?? this.emptyLifts);
      pass.setBindGroup(2, this.styles(tile));
      // The surface mask bit where the building lands. The priority below
      // it is not tested (the coverage never overlaps), it keeps the
      // reference shaped like every other tile pass's.
      pass.setStencilReference(TileSourceStencilPriority.reference(z) | TileSourceStencilPriority.surfaceMaskBit);
      this.drawRuns(pass, tile, indices, instances[i]!, quarters);
    });
  }

  /**
   * The same geometry depth-only from the light's camera: exactly what the
   * world pass draws, both faces. A pass over a kept slice draws the casters
   * it adds alone, and the quarters inside the pass's hole are left out.
   */
  private drawCasters(pass: GPURenderPassEncoder, context: FrameContext, lightProjectionView: Mat4, plan: ShadowCasterPassPlan | undefined): void {
    pass.setBindGroup(0, this.pipelines.emptyGroup);
    pass.setBindGroup(2, this.pipelines.emptyGroup);
    let boundDraws: GPUBindGroup | undefined;
    let selectedRelief: boolean | undefined;
    const { flatRenderState } = this.state();
    const ceiling = standingCeiling(flatRenderState.renderMapSize);
    // A pass over a kept slice draws the casters it adds alone, or every
    // caster over the region it draws again, culled by the region's camera.
    const region = plan?.region;
    const added = region === undefined ? plan?.added : undefined;
    const cullingProjectionView = region?.cullingProjectionView ?? lightProjectionView;
    const hole = plan?.hole;
    for (const drawn of this.drawn) {
      if (drawn.riseStep <= 0) continue;
      const { tile, placeIn, lifts } = drawn;
      const indices = this.hidden.indices(tile);
      if (indices.kind === "none") continue;
      if (added !== undefined && !added.has(ShadowMapReuseController.casterKey(this.caster(drawn)))) continue;
      // A caster whose box lies outside the window's square in the light's
      // view casts outside it too: the light projects along its own direction.
      const { x, y, z } = tile.tile;
      const [ox, oy, size] = ImmersiveMapProjection.flatTileOriginAndSize(x, y, z, placeIn.worldWrap, flatRenderState.pan, flatRenderState.renderMapSize);
      const byQuarters = tile.geometry.quarterIndexStarts.length === 5;
      let quarters = lifts === undefined ? visibleQuarters(cullingProjectionView, ox, oy, size, ceiling, drawn.quarters, byQuarters) : drawn.quarters;
      // The hole holds the longest shadow on the plane: a building lifted
      // by the relief may throw farther, down a slope, and always casts.
      if (hole !== undefined && lifts === undefined) quarters = quartersOutsideDisc(ox, oy, size, quarters, byQuarters, hole.x, hole.y, hole.radius);
      if (quarters === 0) continue;
      if ((lifts !== undefined) !== selectedRelief) {
        selectedRelief = lifts !== undefined;
        pass.setPipeline(selectedRelief ? this.pipelines.casterRelief : this.pipelines.caster);
      }
      pass.setBindGroup(3, lifts ?? this.emptyLifts);
      const record = this.writeRecord(context, drawn, drawn.riseStep, lightProjectionView);
      const draws = context.drawParameters.bindGroup(this.pipelines.drawLayout);
      if (draws !== boundDraws) pass.setBindGroup(1, (boundDraws = draws));
      this.drawRuns(pass, tile, indices, record.instance, quarters);
    }
  }

  /**
   * The placement's record: the tile's model matrix with the rise in its z
   * scale, the light's projection-view times it for the casters (composed
   * in double precision, the matrices' own).
   */
  private writeRecord(context: FrameContext, { placeIn }: DrawnTile, heightScale: number, lightProjectionView: Mat4 | undefined): { instance: number; index: number } {
    const { flatRenderState } = this.state();
    const { x, y, z } = placeIn.tile;
    const [ox, oy, size] = ImmersiveMapProjection.flatTileOriginAndSize(x, y, z, placeIn.worldWrap, flatRenderState.pan, flatRenderState.renderMapSize);
    const scale = size / 4096;
    const m = this.model;
    m.fill(0);
    m[0] = scale;
    m[5] = scale;
    m[10] = scale * heightScale;
    m[12] = ox;
    m[13] = oy;
    m[15] = 1;
    const matrix = lightProjectionView ? mat4Multiply(this.composed, lightProjectionView, m) : m;
    const record = context.drawParameters.allocate();
    const f = context.drawParameters.f32;
    for (let i = 0; i < 16; i++) f[record.index + i] = matrix[i]!;
    // The model's z scale: a lift in world units rises by it in the tile's units.
    f[record.index + 17] = m[10]!;
    return record;
  }

  /**
   * One draw a run of the quarters the placement draws, a whole tile in
   * one: from the tile's own indices, or from its working buffer when the
   * frame leaves some buildings out.
   */
  private drawRuns(pass: GPURenderPassEncoder, { buffer, geometry }: BuildingTile, indices: HiddenBuildingIndices, instance: number, quarters: number): void {
    pass.setVertexBuffer(0, buffer, geometry.vertexOffset, geometry.vertexByteCount);
    const working = indices.kind === "working" ? indices : undefined;
    pass.setIndexBuffer(working?.buffer ?? buffer, geometry.indexFormat);
    const indexCount = working?.indexCount ?? geometry.indexCount;
    const firstIndex = working === undefined ? geometry.firstIndex : 0;
    for (const [start, end] of quarterRuns(working?.quarterStarts ?? geometry.quarterIndexStarts, [0, indexCount], quarters)) {
      const count = Math.min(end, indexCount) - start;
      if (count > 0) pass.drawIndexed(count, 1, firstIndex + start, 0, instance);
    }
  }

  /** A tile's building styles as storage, made on its first draw. */
  private styles(tile: BuildingTile): GPUBindGroup {
    let group = this.styleGroups.get(tile);
    if (!group) {
      const { stylesOffset: offset, stylesByteCount: size } = tile.geometry;
      group = this.device.createBindGroup({
        label: "extruded styles",
        layout: this.pipelines.extrudedStylesLayout,
        entries: [{ binding: 0, resource: { buffer: tile.buffer, offset, size } }],
      });
      this.styleGroups.set(tile, group);
    }
    return group;
  }
}
