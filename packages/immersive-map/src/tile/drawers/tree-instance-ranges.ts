// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import {
  type ArchiveModelFootprint,
  footprintContainsMercatorXY,
  footprintOverlapsMercatorRect,
} from "../../render/core/scene-model-frame-state.ts";
import { quarterCount, quartersAll } from "../tile-quarters.ts";

/**
 * Which of a tile's trees draw this frame, a port of the Swift
 * `TreeDrawer.Item.instanceRanges`: the first `share` of each quarter run of
 * `starts` that `quarters` draws, a quarter at a time and never joined (each
 * is thinned on its own), at least one tree of a run that has any. A
 * quarter's trees are sorted by priority, so a prefix thins them evenly.
 * Without quarter starts the tile's trees are one run, drawn only by a whole
 * tile. `count` is the tile's trees. The ranges are half-open `[start, end)`.
 */
export function treeInstanceRanges(count: number, starts: readonly number[], quarters: number, share: number): [number, number][] {
  const runs: [number, number][] = [];
  if (starts.length === quarterCount + 1) {
    for (let quarter = 0; quarter < quarterCount; quarter++) {
      if ((quarters & (1 << quarter)) !== 0) runs.push([starts[quarter]!, starts[quarter + 1]!]);
    }
  } else if (quarters === quartersAll) {
    runs.push([0, count]);
  }
  const ranges: [number, number][] = [];
  for (const [start, end] of runs) {
    const length = end - start;
    if (length <= 0) continue;
    const drawn = Math.min(length, Math.max(Math.ceil(Math.fround(length * Math.fround(share))), 1));
    ranges.push([start, start + drawn]);
  }
  return ranges;
}
const TREE_INSTANCE_STRIDE_BYTES = 16;

/** Filtered tree instances for a tile whose trees partially or fully overlap archive model footprints. */
export interface FilteredTreeInstances {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly count: number;
  readonly quarterStarts: readonly number[];
}

/**
 * Filters a tile's raw 16-byte `TreeInstance` records (`x_f32, y_f32, height_f32, packed_u32`
 * in tile coordinates `0..4096`, X east, Y north), suppressing any tree whose normalized Web
 * Mercator position falls inside any overlapping `ArchiveModelFootprint`. Preserves quarter
 * boundaries and per-quarter priority ordering.
 *
 * Returns `null` when zero trees are suppressed (fast path: draw directly from the tile arena
 * with zero allocation, automatically restoring all trees when model tiles unload).
 */
export function filterTreeInstancesAgainstFootprints(
  tileZ: number,
  tileX: number,
  tileY: number,
  instanceBytes: Uint8Array,
  count: number,
  quarterStarts: readonly number[],
  footprints: readonly ArchiveModelFootprint[],
): FilteredTreeInstances | null {
  if (footprints.length === 0 || count <= 0 || tileZ < 0 || tileZ > 24 || tileX < 0 || tileY < 0) {
    return null;
  }
  const stride = TREE_INSTANCE_STRIDE_BYTES;
  const total = Math.min(count, Math.floor(instanceBytes.byteLength / stride));
  if (total === 0) return null;

  const tilesPerAxis = 2 ** tileZ;
  const tileMinX = tileX / tilesPerAxis;
  const tileMaxX = (tileX + 1) / tilesPerAxis;
  const tileMinY = tileY / tilesPerAxis;
  const tileMaxY = (tileY + 1) / tilesPerAxis;

  const overlapping: ArchiveModelFootprint[] = [];
  for (const fp of footprints) {
    if (footprintOverlapsMercatorRect(fp, tileMinX, tileMinY, tileMaxX, tileMaxY)) {
      overlapping.push(fp);
    }
  }
  if (overlapping.length === 0) return null;

  // 16x16 tile-local spatial grid so checking sparse Endure tree footprints & archive models
  // stays O(1) per upstream tree even on full 4000-tree tiles.
  const GRID_DIM = 16;
  const grid: number[][] = Array.from({ length: GRID_DIM * GRID_DIM }, () => []);
  const invTileSpan = tilesPerAxis;
  for (let fpIdx = 0; fpIdx < overlapping.length; fpIdx++) {
    const fp = overlapping[fpIdx]!;
    const cMinX = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((fp.minX - tileMinX) * invTileSpan * GRID_DIM)));
    const cMaxX = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((fp.maxX - tileMinX) * invTileSpan * GRID_DIM)));
    const cMinY = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((fp.minY - tileMinY) * invTileSpan * GRID_DIM)));
    const cMaxY = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((fp.maxY - tileMinY) * invTileSpan * GRID_DIM)));
    for (let cy = cMinY; cy <= cMaxY; cy++) {
      const row = cy * GRID_DIM;
      for (let cx = cMinX; cx <= cMaxX; cx++) {
        grid[row + cx]!.push(fpIdx);
      }
    }
  }

  const view = new DataView(instanceBytes.buffer, instanceBytes.byteOffset, instanceBytes.byteLength);
  const isSuppressed = (idx: number): boolean => {
    const base = idx * stride;
    const tx = view.getFloat32(base, true);
    const ty = view.getFloat32(base + 4, true);
    const nx = (tileX + tx / 4096) / tilesPerAxis;
    const ny = (tileY + 1 - ty / 4096) / tilesPerAxis;
    const cx = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((nx - tileMinX) * invTileSpan * GRID_DIM)));
    const cy = Math.max(0, Math.min(GRID_DIM - 1, Math.floor((ny - tileMinY) * invTileSpan * GRID_DIM)));
    const cell = grid[cy * GRID_DIM + cx]!;
    for (let i = 0; i < cell.length; i++) {
      if (footprintContainsMercatorXY(overlapping[cell[i]!]!, nx, ny)) return true;
    }
    return false;
  };

  // Fast check: if no tree in this tile is suppressed, avoid allocating a filtered buffer.
  let anySuppressed = false;
  for (let idx = 0; idx < total; idx++) {
    if (isSuppressed(idx)) {
      anySuppressed = true;
      break;
    }
  }
  if (!anySuppressed) return null;

  const byQuarters = quarterStarts.length === quarterCount + 1;
  const outBuf = new ArrayBuffer(total * stride);
  const outBytes = new Uint8Array(outBuf);
  let keptCount = 0;
  const outQuarters: number[] = [];

  const copyTree = (idx: number): void => {
    const srcStart = idx * stride;
    outBytes.set(instanceBytes.subarray(srcStart, srcStart + stride), keptCount * stride);
    keptCount += 1;
  };

  if (byQuarters) {
    outQuarters.push(0);
    for (let q = 0; q < quarterCount; q++) {
      const start = Math.min(quarterStarts[q]!, total);
      const end = Math.min(quarterStarts[q + 1]!, total);
      for (let idx = start; idx < end; idx++) {
        if (!isSuppressed(idx)) copyTree(idx);
      }
      outQuarters.push(keptCount);
    }
  } else {
    for (let idx = 0; idx < total; idx++) {
      if (!isSuppressed(idx)) copyTree(idx);
    }
  }

  return {
    bytes: new Uint8Array(outBuf, 0, keptCount * stride),
    count: keptCount,
    quarterStarts: outQuarters,
  };
}

/**
 * Applies both archive-model footprint suppression (all zooms) and G3 selective Endure-tree
 * suppression (`tileZ >= 15` only: O(1) whole-tile suppression for dense CHM-covered z15 tiles,
 * plus `8.0 m` 16x16-grid spatial suppression for sparse Endure tree placements).
 *
 * Returns `null` when zero trees are suppressed (fast path: draw directly from the tile arena).
 */
export function filterTreeInstancesWithEndureSuppression(
  tileZ: number,
  tileX: number,
  tileY: number,
  instanceBytes: Uint8Array,
  count: number,
  quarterStarts: readonly number[],
  archiveFootprints: readonly ArchiveModelFootprint[],
  endureCoveredZ15Tiles: ReadonlySet<string>,
  endureSparseFootprints: readonly ArchiveModelFootprint[],
): FilteredTreeInstances | null {
  if (count <= 0 || tileZ < 0 || tileZ > 24 || tileX < 0 || tileY < 0) return null;
  if (tileZ >= 15 && endureCoveredZ15Tiles.size > 0) {
    const shift = tileZ - 15;
    if (shift < 31 && endureCoveredZ15Tiles.has(`15/${tileX >>> shift}/${tileY >>> shift}`)) {
      return {
        bytes: new Uint8Array(new ArrayBuffer(0)),
        count: 0,
        quarterStarts: quarterStarts.length === quarterCount + 1 ? [0, 0, 0, 0, 0] : [],
      };
    }
  }
  const applySparse = tileZ >= 15 && endureSparseFootprints.length > 0;
  if (!applySparse) {
    return filterTreeInstancesAgainstFootprints(
      tileZ,
      tileX,
      tileY,
      instanceBytes,
      count,
      quarterStarts,
      archiveFootprints,
    );
  }
  if (archiveFootprints.length === 0) {
    return filterTreeInstancesAgainstFootprints(
      tileZ,
      tileX,
      tileY,
      instanceBytes,
      count,
      quarterStarts,
      endureSparseFootprints,
    );
  }
  return filterTreeInstancesAgainstFootprints(
    tileZ,
    tileX,
    tileY,
    instanceBytes,
    count,
    quarterStarts,
    [...archiveFootprints, ...endureSparseFootprints],
  );
}
