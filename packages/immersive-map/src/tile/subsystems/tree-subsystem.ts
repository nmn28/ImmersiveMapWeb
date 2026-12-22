// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The trees of the flat map's woods and parks, a port of the Swift
 * `TreeRenderSubsystem` and `TreeDrawer`: the engine's tree models
 * (`TreeModelStore`), instanced over each tile's trees (the arena's tree
 * instances, placed by the parser), opaque into the world pass with the
 * buildings. Which model a tile's trees are drawn from follows the land it
 * is in (`TreeZones`), and a tile two kinds share draws once for each. The
 * trees draw from the map's tiles (`TreeCoveragePlanner`), off the ground
 * the frame's buildings stand on (`TreeBuildingClearance`), from the camera
 * zoom the settings name (`TreeSettings.minimumZoom`), and rise out of the
 * ground with the buildings (`ExtrusionRise`). Below
 * `TreeSettings.fullDensityZoom` a tile draws a prefix of each quarter's
 * trees, which are sorted by priority, so the trees thin evenly and a far
 * zoom's trees are among a near zoom's.
 *
 * Their shadows are not the shadow map's: each tree's model is laid flat on
 * the ground along the sun's rays and drawn into the ground shadow mask,
 * which the ground and the roads read, with the shadow map's strength and
 * fade, and not at all on a frame without the mask's pass. Registered after
 * the mask's subsystem, whose triangle its shadows go over, and after the
 * buildings', whose roofs it reads.
 *
 * A draw's tile rides in a dynamic uniform offset (`TREE_TILE_SLOT_BYTES` a
 * slot, a slot a tile and kind), so its instance index is its tree's: the
 * instances are an instance-stepped vertex buffer at the tile's tree span.
 */

import type { BuildingRoofCoverage } from "../../buildings/building-coverage.ts";
import type { SceneLightSettings, TreeSettings } from "../../configuration/scene-settings.ts";
import { ImmersiveMapProjection } from "../../geo/immersive-map-projection.ts";
import type { RenderLayer } from "../../render/core/render-layer.ts";
import type { ArchiveModelFootprint, SceneModelFrameState } from "../../render/core/scene-model-frame-state.ts";

const EMPTY_COVERED_TILES: ReadonlySet<string> = new Set();
const EMPTY_FOOTPRINTS: readonly ArchiveModelFootprint[] = [];
import type { FrameContext, RenderSubsystem } from "../../render/frame-engine.ts";
import type { ImmersiveMapTreePalette, TreeKind } from "../../style/theme.ts";
import { ExtrusionRise } from "../../utils/extrusion-rise.ts";
import { TileSourceStencilPriority } from "../drawers/depth-rank.ts";
import { filterTreeInstancesWithEndureSuppression, treeInstanceRanges } from "../drawers/tree-instance-ranges.ts";
import { visibleTileKey, type VisibleTile } from "../placement/place-tile.ts";
import { type StandingPipelines, TREE_INSTANCE_STRIDE, TREE_TILE_SLOT_BYTES, TreeFrameUniformLayout, TreeTileUniformLayout, writeTreeFrameUniform, writeTreeTileUniform } from "../pipelines/standing-pipelines.ts";
import type { GpuTile } from "../store/tile-gpu.ts";
import { treeInstances } from "../store/tree-instances.ts";
import { type StandingTrees, TreeBuildingClearance } from "../trees/tree-building-clearance.ts";
import { TreeModelContents } from "../trees/tree-model.ts";
import type { TreeModelMesh, TreeModelStore } from "../trees/tree-model-store.ts";
import { treeStands } from "../trees/tree-zones.ts";
import { visibleQuarters } from "../visibility/quarter-frustum.ts";
import { squaresOverlap, standingCeiling, type StandingFrame, type StandingFrameState } from "./standing-frame.ts";

interface CachedFilteredTrees {
  readonly filtered: boolean;
  readonly bytes: Uint8Array<ArrayBuffer> | null;
  readonly buffer: GPUBuffer | null;
  readonly count: number;
  readonly quarterStarts: readonly number[];
}

/** One tile's trees of one kind. */
interface TreeItem {
  readonly placeIn: VisibleTile;
  readonly kind: TreeKind;
  readonly share: number;
  readonly mesh: TreeModelMesh;
  /** The trees that stand: the tile's own, or the ones off the buildings and archive model footprints. */
  readonly standing: StandingTrees;
  /** Half-open runs of the tile's trees this frame. */
  readonly ranges: [number, number][];
  readonly riseScale: number;
}

export class TreeSubsystem implements RenderSubsystem {
  readonly name = "Trees";
  readonly layers: readonly RenderLayer[] = ["groundShadowMask", "buildingExtrusion"];
  private readonly rise = new ExtrusionRise<VisibleTile>(visibleTileKey);
  private readonly clearance: TreeBuildingClearance<GpuTile>;
  private items: TreeItem[] = [];
  private level = 0;
  /** The camera's zoom of the frame being prepared, which the palettes are read at. */
  private zoom = 0;
  private tileStaging = new Float32Array((TREE_TILE_SLOT_BYTES / 4) * 16);
  private tileBuffer: GPUBuffer;
  private tileGroup: GPUBindGroup;
  private readonly frameStaging = new Float32Array(TreeFrameUniformLayout.byteLength / 4);
  private readonly filteredTrees = new Map<GpuTile, CachedFilteredTrees>();
  private filteredTreesVersion = -1;
  private filteredTreesEndureVersion = -1;

  constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: StandingPipelines,
    private readonly frame: StandingFrame,
    private readonly modelStore: TreeModelStore,
    /** The trees' settings and the rise's seconds, read each frame so a change applies to the open map. */
    private readonly treeSettings: () => TreeSettings,
    private readonly riseSeconds: () => number,
    private readonly light: () => SceneLightSettings,
    private readonly palette: (kind: TreeKind) => ImmersiveMapTreePalette,
    private readonly state: () => StandingFrameState,
    /** The roofs of the buildings the frame draws (`BuildingExtrusionSubsystem.roofs`). */
    private readonly roofs: BuildingRoofCoverage,
    private readonly modelState?: SceneModelFrameState,
    private readonly isTileLive?: (gpu: GpuTile) => boolean,
  ) {
    [this.tileBuffer, this.tileGroup] = this.makeTileBuffer(16);
    this.clearance = new TreeBuildingClearance((bytes) => {
      const buffer = device.createBuffer({ label: "trees off the buildings", size: bytes.byteLength, usage: GPUBufferUsage.VERTEX, mappedAtCreation: true });
      new Uint8Array(buffer.getMappedRange()).set(bytes);
      buffer.unmap();
      return buffer;
    });
  }

  /** Total built-in tree instances scheduled for drawing in the last frame (after archive-model footprint suppression). */
  get drawnTreeCount(): number {
    let total = 0;
    for (const item of this.items) {
      for (const [start, end] of item.ranges) total += end - start;
    }
    return total;
  }

  /** Whether a tile's trees are still rising and the frames have to keep coming. */
  get isRising(): boolean {
    return this.rise.isAnimating;
  }

  update(context: FrameContext): void {
    const { treePlacements, renderSurfaceMode, timeSeconds } = this.state();
    const zoom = context.planningZoom;
    this.zoom = zoom;
    const settings = this.treeSettings();
    const isRaised = settings.isEnabled && renderSurfaceMode === "flat" && zoom >= settings.minimumZoom;
    const drawn = isRaised ? treePlacements.filter((p) => treeInstances(p.resident.gpu) !== undefined) : [];
    this.rise.advance(
      drawn.map((p) => p.placeIn),
      timeSeconds,
      this.riseSeconds(),
      squaresOverlap,
    );
    // All of a tile's trees from the full-density zoom, halving with every zoom below it.
    const share = Math.min(1, 2 ** (zoom - settings.fullDensityZoom));
    this.level = zoom >= settings.nearDetailZoom ? 0 : 1;
    this.items = [];
    const footprints = this.modelState?.modelFootprints ?? [];
    const footprintsVersion = this.modelState?.footprintsVersion ?? 0;
    const endureCoveredZ15 = this.modelState?.endureTreeCoveredZ15Tiles ?? EMPTY_COVERED_TILES;
    const endureSparseFootprints = this.modelState?.endureTreeSparseFootprints ?? EMPTY_FOOTPRINTS;
    const endureTreeVersion = this.modelState?.endureTreeSuppressionVersion ?? 0;
    if (footprintsVersion !== this.filteredTreesVersion || endureTreeVersion !== this.filteredTreesEndureVersion) {
      this.clearFilteredTrees();
      this.clearance.destroy();
      this.filteredTreesVersion = footprintsVersion;
      this.filteredTreesEndureVersion = endureTreeVersion;
    } else if (this.isTileLive !== undefined && this.filteredTrees.size > 0) {
      for (const [gpu, entry] of this.filteredTrees) {
        if (!this.isTileLive(gpu)) {
          entry.buffer?.destroy();
          this.filteredTrees.delete(gpu);
        }
      }
    }
    const { flatRenderState, projectionView } = this.state();
    const ceiling = standingCeiling(flatRenderState.renderMapSize);
    const { meshes, zones } = this.modelStore;
    this.clearance.beginFrame();
    for (const placement of drawn) {
      const riseScale = this.rise.heightScale(placement.placeIn, timeSeconds);
      if (riseScale <= 0) continue;
      const { tile, gpu } = placement.resident;
      // G3 O(1) fast path: skip whole z >= 15 tile covered by dense Endure CHM trees (`>= 30` trees).
      if (this.modelState?.isEndureTreeTileCovered(tile.z, tile.x, tile.y) === true) continue;
      // The kinds whose models have landed. A kind without its model is not drawn, and the others are.
      const stands = treeStands(zones, tile).filter((stand) => meshes.has(stand.kind));
      if (stands.length === 0) continue;

      const rawTrees = treeInstances(gpu)!;
      let clearanceInput = { tile, buffer: gpu.buffer, trees: rawTrees, treeBytes: gpu.treeBytes };
      const instanceBytes = rawTrees.instanceBytes ?? (gpu.treeBytes.byteLength > 0 ? gpu.treeBytes : undefined);
      const needsFilter = footprints.length > 0 || (tile.z >= 15 && endureSparseFootprints.length > 0);
      if (needsFilter && instanceBytes !== undefined) {
        let cached = this.filteredTrees.get(gpu);
        if (cached === undefined) {
          const result = filterTreeInstancesWithEndureSuppression(
            tile.z,
            tile.x,
            tile.y,
            instanceBytes,
            rawTrees.count,
            rawTrees.quarterStarts,
            footprints,
            endureCoveredZ15,
            endureSparseFootprints,
          );
          if (result !== null) {
            let buffer: GPUBuffer | null = null;
            if (result.count > 0) {
              buffer = this.device.createBuffer({
                label: "filtered tile trees",
                size: Math.max(TREE_INSTANCE_STRIDE, result.bytes.byteLength),
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
                mappedAtCreation: true,
              });
              new Uint8Array(buffer.getMappedRange(), 0, result.bytes.byteLength).set(result.bytes);
              buffer.unmap();
            }
            cached = { filtered: true, bytes: result.bytes, buffer, count: result.count, quarterStarts: result.quarterStarts };
          } else {
            cached = { filtered: false, bytes: null, buffer: null, count: rawTrees.count, quarterStarts: rawTrees.quarterStarts };
          }
          this.filteredTrees.set(gpu, cached);
        }
        if (cached.filtered) {
          if (cached.count === 0 || cached.buffer === null || cached.bytes === null) continue;
          clearanceInput = {
            tile,
            buffer: cached.buffer,
            trees: { byteOffset: 0, count: cached.count, quarterStarts: cached.quarterStarts },
            treeBytes: cached.bytes,
          };
        }
      }

      const standing = this.clearance.trees(gpu, clearanceInput, this.roofs);
      if (standing === undefined) continue;
      const { trees } = standing;
      // Only the quarters in the camera's view (`visibleQuarters`, not in Swift).
      const [ox, oy, size] = ImmersiveMapProjection.flatTileOriginAndSize(tile.x, tile.y, tile.z, placement.placeIn.worldWrap, flatRenderState.pan, flatRenderState.renderMapSize);
      const quarters = visibleQuarters(projectionView, ox, oy, size, ceiling, placement.quarters, trees.quarterStarts.length === 5);
      if (quarters === 0) continue;
      const ranges = treeInstanceRanges(trees.count, trees.quarterStarts, quarters, share);
      if (ranges.length === 0) continue;
      for (const stand of stands) this.items.push({ placeIn: placement.placeIn, ...stand, mesh: meshes.get(stand.kind)!, standing, ranges, riseScale });
    }
    this.clearance.endFrame();
    // One model bound once for every tile that stands it.
    this.items.sort((a, b) => (a.kind === b.kind ? 0 : a.kind < b.kind ? -1 : 1));
  }

  /** The draws' uniforms and the trees' frame, once a frame. */
  prepareGPU(): void {
    if (this.items.length === 0) return;
    const { flatRenderState } = this.state();
    const slotFloats = TREE_TILE_SLOT_BYTES / 4;
    if (this.items.length * slotFloats > this.tileStaging.length) {
      const slots = 2 ** Math.ceil(Math.log2(this.items.length));
      this.tileBuffer.destroy();
      [this.tileBuffer, this.tileGroup] = this.makeTileBuffer(slots);
      this.tileStaging = new Float32Array(slots * slotFloats);
    }
    const floats = this.tileStaging;
    const integers = new Uint32Array(floats.buffer);
    this.items.forEach((item, slot) => {
      const { tile, worldWrap } = item.placeIn;
      const [ox, oy, size] = ImmersiveMapProjection.flatTileOriginAndSize(tile.x, tile.y, tile.z, worldWrap, flatRenderState.pan, flatRenderState.renderMapSize);
      writeTreeTileUniform(floats, integers, slot * TREE_TILE_SLOT_BYTES, {
        origin: [ox, oy],
        size,
        riseScale: item.riseScale,
        share: item.share,
        heightMetres: item.mesh.contents.heightMetres,
        palette: this.palette(item.kind),
        zoom: this.zoom,
      });
    });
    this.device.queue.writeBuffer(this.tileBuffer, 0, floats, 0, this.items.length * slotFloats);
    writeTreeFrameUniform(this.frameStaging, this.light().direction);
    this.device.queue.writeBuffer(this.frame.treeFrameBuffer, 0, this.frameStaging);
  }

  encode(layer: RenderLayer, pass: GPURenderPassEncoder): void {
    const isShadow = layer === "groundShadowMask";
    if ((!isShadow && layer !== "buildingExtrusion") || this.state().renderSurfaceMode !== "flat" || this.items.length === 0) return;
    pass.setPipeline(isShadow ? this.pipelines.treeShadow : this.pipelines.tree);
    pass.setBindGroup(0, this.frame.bindGroup());
    let bound: TreeModelMesh | undefined;
    let indexCount = 0;
    this.items.forEach(({ placeIn, mesh, standing: { buffer, trees }, ranges }, slot) => {
      if (mesh !== bound) {
        bound = mesh;
        const { levels } = mesh.contents;
        const level = levels[Math.min(this.level, levels.length - 1)]!;
        indexCount = level.indexCount;
        pass.setVertexBuffer(0, mesh.buffer, level.vertexOffset, level.vertexCount * TreeModelContents.vertexStride);
        pass.setIndexBuffer(mesh.buffer, "uint16", level.indexOffset, indexCount * TreeModelContents.indexStride);
      }
      pass.setBindGroup(1, this.tileGroup, [slot * TREE_TILE_SLOT_BYTES]);
      pass.setVertexBuffer(1, buffer, trees.byteOffset, trees.count * TREE_INSTANCE_STRIDE);
      // The mask's pass has no stencil.
      if (!isShadow) pass.setStencilReference(TileSourceStencilPriority.reference(placeIn.tile.z) | TileSourceStencilPriority.surfaceMaskBit);
      for (const [start, end] of ranges) pass.drawIndexed(indexCount, end - start, 0, 0, start);
    });
  }

  destroy(): void {
    this.clearFilteredTrees();
    this.clearance.destroy();
    this.tileBuffer.destroy();
  }

  private clearFilteredTrees(): void {
    for (const entry of this.filteredTrees.values()) entry.buffer?.destroy();
    this.filteredTrees.clear();
  }

  private makeTileBuffer(slots: number): [GPUBuffer, GPUBindGroup] {
    const buffer = this.device.createBuffer({ label: "tree tiles", size: slots * TREE_TILE_SLOT_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const group = this.device.createBindGroup({
      label: "tree tiles",
      layout: this.pipelines.treeTileLayout,
      entries: [{ binding: 0, resource: { buffer, size: TreeTileUniformLayout.byteLength } }],
    });
    return [buffer, group];
  }
}
