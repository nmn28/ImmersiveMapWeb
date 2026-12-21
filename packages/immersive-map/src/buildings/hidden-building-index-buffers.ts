// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The index buffers the buildings draw from while models stand in for some
 * of them, a port of the Swift `HiddenBuildingIndexBuffers`.
 *
 * A building names the model that stands in for it, and a tile knows where
 * the buildings of each model lie in its indices. The tile's own buffer
 * cannot change: the building comes back when its model goes, and the frames
 * in flight still read it. So a tile with hidden buildings gets a working
 * buffer of its own, a copy of its indices without their ranges
 * (`BuildingTileContents.withoutModels`), and draws that, in one call again.
 * The vertices are shared, only indices are copied, and only for the tiles
 * that hold a hidden building.
 *
 * WebGPU reads no buffer back on the CPU, so the copy is a compute pass
 * (`BuildingIndexCopier`, encoded before the frame's passes) reading the
 * tile's buffer as storage and writing the working one, 16-bit indices two
 * to a word. Swift copies on the CPU. A drawn index needs no alignment in
 * WebGPU (the draw takes a first index), so the quarters of a working buffer
 * follow one another.
 *
 * A working buffer is built in the frame the drawn models change and kept
 * for as long as its tile lives. With no model drawn the tile draws its own
 * indices, and the working buffer waits: the same models drawn again cost
 * nothing. The world pass and the shadow casters draw the same tiles and
 * share the buffers.
 */

import type { BuildingIndexLayout } from "../wasm/frame_wasm/frame_wasm.js";

/** What a tile's buildings draw from this frame. */
export type HiddenBuildingIndices =
  /** The tile's own indices, whole: it holds no hidden building. */
  | { readonly kind: "whole" }
  /** The working buffer, from its start, and where each quarter starts in it, the count last (empty for a tile kept whole). */
  | { readonly kind: "working"; readonly buffer: GPUBuffer; readonly indexCount: number; readonly quarterStarts: readonly number[] }
  /** Nothing: every building of the tile is hidden. */
  | { readonly kind: "none" };

/** The copy that fills a working buffer: four words a run, the first index written, the first index read, the count and a zero (building-index-copy.wgsl). */
export interface WorkingLayout {
  readonly runs: Uint32Array;
  readonly indexCount: number;
}

/** A tile whose buildings an entry answers for. */
export interface HiddenBuildingOwner {
  readonly isDestroyed: boolean;
  readonly contents: {
    withoutModels(models: string[]): BuildingIndexLayout | undefined;
    withoutModelsAndFeatureIds?(models: string[], featureIds: BigUint64Array): BuildingIndexLayout | undefined;
  };
}

interface Entry {
  /** The drawn models the entry was last checked against. */
  generation: number;
  /** The runs the working buffer holds, `undefined` for a tile that draws whole. */
  runs: Uint32Array | undefined;
  indices: HiddenBuildingIndices;
}

const whole: HiddenBuildingIndices = { kind: "whole" };
const none: HiddenBuildingIndices = { kind: "none" };

export class HiddenBuildingIndexBuffers<Owner extends HiddenBuildingOwner> {
  /** The fewest entries worth a sweep for the ones of released tiles. */
  static readonly minimumSweepEntryCount = 64;
  private sweepEntryCount = HiddenBuildingIndexBuffers.minimumSweepEntryCount;
  private models: ReadonlySet<string> = new Set();
  /** `models` as the tiles are asked with it. */
  private modelList: string[] = [];
  private featureIdsRef: ReadonlySet<bigint | number> | undefined;
  private featureIds: Set<bigint> = new Set();
  private featureIdArray: BigUint64Array = new BigUint64Array(0);
  private isHidingNothing = true;
  /** Moves on when the drawn models or hidden feature IDs change: an entry of an older generation is checked again before it answers. */
  private generation = 0;
  private readonly entries = new Map<Owner, Entry>();

  /** `makeWorkingBuffer` makes the buffer of a layout, its copy queued. */
  constructor(private readonly makeWorkingBuffer: (owner: Owner, layout: WorkingLayout) => GPUBuffer) {}

  /**
   * Takes the models and optional OSM/feature IDs the frame leaves out. Called
   * once a frame before the tiles ask: the comparison is the only work a
   * frame with the same hidden sets does here. With nothing hidden the last
   * sets are kept, and the working buffers with them, for their return.
   */
  update(models: ReadonlySet<string>, featureIds?: ReadonlySet<bigint | number>): void {
    const hasFeatureIds = featureIds !== undefined && featureIds.size > 0;
    this.isHidingNothing = models.size === 0 && !hasFeatureIds;
    if (this.isHidingNothing) return;
    if (models === this.models && featureIds === this.featureIdsRef) return;

    let changed = false;
    if (models !== this.models) {
      const sameModels = models.size === this.models.size && [...models].every((id) => this.models.has(id));
      this.models = models;
      if (!sameModels) {
        this.modelList = [...models];
        changed = true;
      }
    }
    if (featureIds !== this.featureIdsRef) {
      this.featureIdsRef = featureIds;
      const nextIds = new Set<bigint>();
      if (featureIds !== undefined) {
        for (const id of featureIds) {
          if (typeof id === "bigint") {
            if (id > 0n) nextIds.add(id);
          } else if (Number.isSafeInteger(id) && id > 0) {
            nextIds.add(BigInt(id));
          }
        }
      }
      const sameFeatureIds = nextIds.size === this.featureIds.size && [...nextIds].every((id) => this.featureIds.has(id));
      if (!sameFeatureIds) {
        this.featureIds = nextIds;
        this.featureIdArray = BigUint64Array.from(nextIds);
        changed = true;
      }
    }
    if (changed) {
      this.generation++;
    }
  }

  /** What `owner`'s tile draws its buildings from, the ones of the last `update`'s models and feature IDs left out. */
  indices(owner: Owner): HiddenBuildingIndices {
    if (this.isHidingNothing) return whole;
    const entry = this.entries.get(owner);
    if (entry !== undefined && entry.generation === this.generation) return entry.indices;
    const layout =
      this.featureIdArray.length > 0 && owner.contents.withoutModelsAndFeatureIds !== undefined
        ? owner.contents.withoutModelsAndFeatureIds(this.modelList, this.featureIdArray)
        : this.modelList.length > 0
          ? owner.contents.withoutModels(this.modelList)
          : undefined;
    const runs = layout?.runs;
    if (entry !== undefined && sameRuns(entry.runs, runs)) {
      // Another set of models that takes the same buildings out of this
      // tile: its working buffer stands.
      entry.generation = this.generation;
      layout?.free();
      return entry.indices;
    }
    if (entry?.indices.kind === "working") entry.indices.buffer.destroy();
    let indices = whole;
    if (layout !== undefined) {
      const { indexCount } = layout;
      indices = indexCount === 0 ? none : { kind: "working", buffer: this.makeWorkingBuffer(owner, { runs: runs!, indexCount }), indexCount, quarterStarts: [...layout.quarterStarts] };
      layout.free();
    }
    this.entries.set(owner, { generation: this.generation, runs, indices });
    this.sweepIfNeeded();
    return indices;
  }

  /** Destroys every working buffer. */
  destroy(): void {
    for (const entry of this.entries.values()) if (entry.indices.kind === "working") entry.indices.buffer.destroy();
    this.entries.clear();
  }

  /** Drops the entries of released tiles, and their working buffers with them, once the entries have doubled since the last sweep. */
  private sweepIfNeeded(): void {
    if (this.entries.size <= this.sweepEntryCount) return;
    for (const [owner, entry] of this.entries) {
      if (!owner.isDestroyed) continue;
      if (entry.indices.kind === "working") entry.indices.buffer.destroy();
      this.entries.delete(owner);
    }
    this.sweepEntryCount = Math.max(HiddenBuildingIndexBuffers.minimumSweepEntryCount, this.entries.size * 2);
  }
}

function sameRuns(a: Uint32Array | undefined, b: Uint32Array | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.length === b.length && a.every((value, i) => value === b[i]);
}
