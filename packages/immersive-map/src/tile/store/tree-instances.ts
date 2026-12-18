// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The trees a tile stands, as its arena holds them (the Swift
 * `TileBuffers.trees` view), read from the span table once a tile and kept
 * beside it. The span is checked against the stride here: one that is not
 * whole trees (a cached arena of another format) draws nothing.
 */

import { TREE_INSTANCE_STRIDE } from "../pipelines/standing-pipelines.ts";
import { arenaSlots, type GpuTile, type TileArenaMeta } from "./tile-gpu.ts";

export interface TreeInstances {
  readonly byteOffset: number;
  readonly count: number;
  /** Where each quarter's trees start, the last the count: empty for a tile kept whole. */
  readonly quarterStarts: readonly number[];
  /** CPU copy of the raw 16-byte `TreeInstance` records for dynamic model-footprint suppression. */
  readonly instanceBytes?: Uint8Array<ArrayBuffer>;
}

/** The trees of an arena's metadata, `undefined` for a tile without any. */
export function readTreeInstances(meta: TileArenaMeta): TreeInstances | undefined {
  const trees = meta.spans[arenaSlots(meta.textRunCounts).findIndex((slot) => slot.kind === "treeInstances")];
  if (trees === undefined || trees.elementCount === 0 || trees.byteCount !== trees.elementCount * TREE_INSTANCE_STRIDE) return undefined;
  return { byteOffset: trees.byteOffset, count: trees.elementCount, quarterStarts: meta.treeQuarterStarts };
}

const cache = new WeakMap<GpuTile, { readonly trees: TreeInstances | undefined }>();

/** A GPU tile's trees, read on its first frame. */
export function treeInstances(gpu: GpuTile): TreeInstances | undefined {
  let entry = cache.get(gpu);
  if (entry === undefined) {
    const read = readTreeInstances(gpu.meta);
    const bytes = gpu.treeInstanceBytes ?? (gpu.treeBytes.byteLength > 0 ? (gpu.treeBytes as Uint8Array<ArrayBuffer>) : undefined);
    entry = {
      trees: read !== undefined && bytes !== undefined ? { ...read, instanceBytes: bytes } : read,
    };
    cache.set(gpu, entry);
  }
  return entry.trees;
}
