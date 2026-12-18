// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Keeps the trees out of the buildings, a port of the Swift
 * `TreeBuildingClearance`. The map's tiles plant their trees knowing nothing
 * of the buildings, which come in tiles of their own and in their own time,
 * so a frame leaves out the trees that stand under the roofs it draws
 * (`BuildingRoofCoverage.treesOffBuildings`).
 *
 * A tile with such trees draws from a copy of its instances without them,
 * made when the buildings over its ground change and kept while they stay.
 */

import type { BuildingRoofCoverage } from "../../buildings/building-coverage.ts";
import { TREE_INSTANCE_STRIDE } from "../pipelines/standing-pipelines.ts";
import type { Tile } from "../tile.ts";
import type { TreeInstances } from "../store/tree-instances.ts";

/** What the clearance reads of a map tile: the trees' bytes, as the arena has them. */
export interface TreeClearanceTile {
  readonly tile: Tile;
  readonly buffer: GPUBuffer;
  readonly trees: TreeInstances;
  readonly treeBytes: Uint8Array;
}

/** What a tile's trees draw from: the buffer, and the trees in it. */
export interface StandingTrees {
  readonly buffer: GPUBuffer;
  readonly trees: TreeInstances;
}

interface Entry {
  /** The buildings the copy was made for (`BuildingRoofCoverage.sources`). */
  readonly sources: string;
  /** The copy without the trees under the buildings, `own` for a tile with none there, `undefined` when no tree is left. */
  readonly trees: StandingTrees | "own" | undefined;
}

export class TreeBuildingClearance<Owner extends object> {
  private entries = new Map<Owner, Entry>();
  /** The entries of the frame being prepared: the tiles it leaves out let go of their copies. */
  private kept = new Map<Owner, Entry>();

  constructor(private readonly makeBuffer: (bytes: Uint8Array) => GPUBuffer) {}

  /** Starts a frame: the tiles not asked for by its end (`endFrame`) let go of their copies. */
  beginFrame(): void {
    this.kept = new Map();
  }

  /** The trees of `owner`'s tile off the buildings of `roofs`, `undefined` when none is left. */
  trees(owner: Owner, tile: TreeClearanceTile, roofs: Pick<BuildingRoofCoverage, "sources" | "treesOffBuildings">): StandingTrees | undefined {
    const own: StandingTrees = { buffer: tile.buffer, trees: tile.trees };
    const { z, x, y } = tile.tile;
    const sources = roofs.sources(z, x, y).join(",");
    if (sources === "") return own;
    let entry = this.kept.get(owner) ?? this.entries.get(owner);
    if (entry?.sources !== sources) {
      if (entry !== undefined) release(entry);
      entry = { sources, trees: this.clear(tile, roofs) };
      this.entries.delete(owner);
    }
    this.kept.set(owner, entry);
    return entry.trees === "own" ? own : entry.trees;
  }

  endFrame(): void {
    for (const [owner, entry] of this.entries) if (!this.kept.has(owner)) release(entry);
    this.entries = this.kept;
  }

  destroy(): void {
    this.beginFrame();
    this.endFrame();
  }

  private clear({ tile, trees, treeBytes }: TreeClearanceTile, roofs: Pick<BuildingRoofCoverage, "treesOffBuildings">): Entry["trees"] {
    const cleared = roofs.treesOffBuildings(tile.z, tile.x, tile.y, treeBytes, Uint32Array.from(trees.quarterStarts));
    if (cleared === undefined) return "own";
    const bytes = cleared.instances;
    const quarterStarts = [...cleared.quarterStarts];
    cleared.free();
    if (bytes.byteLength === 0) return undefined;
    return { buffer: this.makeBuffer(bytes), trees: { byteOffset: 0, count: bytes.byteLength / TREE_INSTANCE_STRIDE, quarterStarts } };
  }
}

function release(entry: Entry): void {
  if (typeof entry.trees === "object") entry.trees.buffer.destroy();
}
