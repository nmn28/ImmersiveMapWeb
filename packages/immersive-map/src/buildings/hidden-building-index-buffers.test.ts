// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";
import type { BuildingIndexLayout } from "../wasm/frame_wasm/frame_wasm.js";
import { HiddenBuildingIndexBuffers, type HiddenBuildingIndices, type HiddenBuildingOwner, type WorkingLayout } from "./hidden-building-index-buffers.ts";

/**
 * Swift `HiddenBuildingIndexBuffersTests`: the working index buffer a tile's
 * buildings draw from while models stand in for some of them. Which indices
 * are left out is the core's (`BuildingTileContents.withoutModels`, read in
 * building-tile.test.ts): here it is a tile of three buildings, 3, 6 and 3
 * indices long, with the models a, b and c.
 */

const ranges: Record<string, [number, number]> = { a: [0, 3], b: [3, 9], c: [9, 12] };

class FakeTile implements HiddenBuildingOwner {
  isDestroyed = false;
  asked = 0;
  freed = 0;
  readonly contents = {
    withoutModels: (models: string[]): BuildingIndexLayout | undefined => {
      this.asked++;
      if (!models.some((id) => id in ranges)) return undefined;
      const runs: number[] = [];
      let written = 0;
      for (const [id, [start, end]] of Object.entries(ranges)) {
        if (models.includes(id)) continue;
        runs.push(written, start, end - start, 0);
        written += end - start;
      }
      return { runs: Uint32Array.from(runs), indexCount: written, quarterStarts: new Uint32Array(0), free: () => void this.freed++ } as unknown as BuildingIndexLayout;
    },
  };
}

interface FakeBuffer {
  readonly layout: WorkingLayout;
  destroyed: boolean;
}

function makeBuffers() {
  const made: FakeBuffer[] = [];
  const buffers = new HiddenBuildingIndexBuffers<FakeTile>((_owner, layout) => {
    const buffer = {
      layout,
      destroyed: false,
      destroy() {
        this.destroyed = true;
      },
    };
    made.push(buffer);
    return buffer as unknown as GPUBuffer;
  });
  const hiding = (tile: FakeTile, models: string[]): HiddenBuildingIndices => {
    buffers.update(new Set(models));
    return buffers.indices(tile);
  };
  return { buffers, made, hiding };
}

/** The indices a working buffer holds, through the copy's runs. */
function kept(indices: HiddenBuildingIndices): { buffer: FakeBuffer; indices: number[] } {
  if (indices.kind !== "working") throw new Error(`expected a working buffer, got ${indices.kind}`);
  const buffer = indices.buffer as unknown as FakeBuffer;
  const { runs } = buffer.layout;
  const out: number[] = [];
  for (let i = 0; i < runs.length; i += 4) for (let k = 0; k < runs[i + 2]!; k++) out.push(runs[i + 1]! + k);
  expect(out.length).toBe(indices.indexCount);
  return { buffer, indices: out };
}

describe("HiddenBuildingIndexBuffers", () => {
  it("draws the tile's own indices with nothing of it hidden", () => {
    const { hiding } = makeBuffers();
    const tile = new FakeTile();
    expect(hiding(tile, []).kind).toBe("whole");
    expect(tile.asked).toBe(0);
    // A model of another tile changes nothing here.
    expect(hiding(tile, ["elsewhere"]).kind).toBe("whole");
  });

  it("leaves a hidden building out of the working buffer", () => {
    const { hiding } = makeBuffers();
    const tile = new FakeTile();
    expect(kept(hiding(tile, ["b"])).indices).toEqual([0, 1, 2, 9, 10, 11]);
    expect(kept(hiding(tile, ["a", "c"])).indices).toEqual([3, 4, 5, 6, 7, 8]);
  });

  it("draws nothing of a tile with every building hidden", () => {
    expect(makeBuffers().hiding(new FakeTile(), ["a", "b", "c"]).kind).toBe("none");
  });

  it("builds the working buffer once, and asks the tile once for the same models", () => {
    const { made, hiding } = makeBuffers();
    const tile = new FakeTile();
    const first = kept(hiding(tile, ["b"])).buffer;
    expect(kept(hiding(tile, ["b"])).buffer).toBe(first);
    expect([made.length, tile.asked, tile.freed]).toEqual([1, 1, 1]);
  });

  it("gives the building back when its model goes, and keeps the buffer for its return", () => {
    const { hiding } = makeBuffers();
    const tile = new FakeTile();
    const first = kept(hiding(tile, ["b"])).buffer;
    expect(hiding(tile, []).kind).toBe("whole");
    expect(kept(hiding(tile, ["b"])).buffer).toBe(first);
  });

  it("keeps the working buffer through a change elsewhere", () => {
    const { hiding } = makeBuffers();
    const tile = new FakeTile();
    const first = kept(hiding(tile, ["b"])).buffer;
    expect(kept(hiding(tile, ["b", "elsewhere"])).buffer).toBe(first);
    const rebuilt = kept(hiding(tile, ["b", "c", "elsewhere"]));
    // A change in this tile's buildings builds the buffer again, and the old one goes.
    expect(rebuilt.buffer).not.toBe(first);
    expect(first.destroyed).toBe(true);
    expect(rebuilt.indices).toEqual([0, 1, 2]);
  });

  it("drops the working buffers of released tiles on a sweep", () => {
    const { buffers, made } = makeBuffers();
    const tiles = Array.from({ length: HiddenBuildingIndexBuffers.minimumSweepEntryCount + 1 }, () => new FakeTile());
    buffers.update(new Set(["b"]));
    for (const [index, tile] of tiles.entries()) {
      tile.isDestroyed = index > 0;
      buffers.indices(tile);
    }
    expect(made.filter((b) => b.destroyed).length).toBe(tiles.length - 1);
    expect(made[0]!.destroyed).toBe(false);
  });

  it("hides buildings by OSM feature IDs via withoutModelsAndFeatureIds (D-03)", () => {
    const featureRanges: Record<string, [number, number]> = { "308145178": [3, 9] };
    const tile: HiddenBuildingOwner = {
      isDestroyed: false,
      contents: {
        withoutModels: () => undefined,
        withoutModelsAndFeatureIds: (_models, featureIds) => {
          const idSet = new Set([...featureIds].map((id) => id.toString()));
          if (!idSet.has("308145178")) return undefined;
          const runs = Uint32Array.from([0, 0, 3, 0, 3, 9, 3, 0]);
          return { runs, indexCount: 6, quarterStarts: new Uint32Array(0), free: () => undefined } as unknown as BuildingIndexLayout;
        },
      },
    };
    const buffers = new HiddenBuildingIndexBuffers<HiddenBuildingOwner>((_owner, layout) => ({ layout, destroyed: false, destroy() {} }) as unknown as GPUBuffer);
    buffers.update(new Set(), new Set([308145178n]));
    expect(kept(buffers.indices(tile)).indices).toEqual([0, 1, 2, 9, 10, 11]);
    buffers.update(new Set(), new Set());
    expect(buffers.indices(tile).kind).toBe("whole");
    expect(Object.keys(featureRanges)).toHaveLength(1);
  });
});
