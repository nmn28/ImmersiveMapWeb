// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { expect, test } from "vitest";
import { TreeBuildingClearance } from "./tree-building-clearance.ts";

type Roofs = Parameters<TreeBuildingClearance<object>["trees"]>[2];

/** Buffers that remember their trees, and roofs over the ones numbered `under`. */
function makeScene() {
  const made: { bytes: Uint8Array; destroyed: boolean }[] = [];
  const clearance = new TreeBuildingClearance<object>((bytes) => {
    const buffer = { bytes, destroyed: false, destroy: () => void (buffer.destroyed = true) };
    made.push(buffer);
    return buffer as unknown as GPUBuffer;
  });
  const roofs = (sources: number[], under: number[]): Roofs => ({
    sources: () => Uint32Array.from(sources),
    treesOffBuildings: (_z: number, _x: number, _y: number, bytes: Uint8Array | number[]) => {
      const instances = Uint8Array.from(bytes);
      if (under.length === 0) return undefined;
      const left = Array.from({ length: instances.byteLength / 16 }, (_, i) => i).filter((i) => !under.includes(i));
      return { instances: Uint8Array.from(left.flatMap((i) => [...instances.slice(i * 16, i * 16 + 16)])), quarterStarts: new Uint32Array(0), free: () => undefined } as unknown as ReturnType<Roofs["treesOffBuildings"]>;
    },
  });
  const own = {} as GPUBuffer;
  const treeBytes = Uint8Array.from({ length: 48 }, (_, i) => Math.floor(i / 16));
  const tile = { tile: { z: 15, x: 1, y: 1 }, buffer: own, trees: { byteOffset: 256, count: 3, quarterStarts: [] }, treeBytes };
  const frame = (over: Roofs, owner: object | undefined) => {
    clearance.beginFrame();
    const trees = owner === undefined ? undefined : clearance.trees(owner, tile, over);
    clearance.endFrame();
    return trees;
  };
  return { made, roofs, own, frame };
}

test("a tile's trees draw as they are with no building on one, else from a copy without the covered", () => {
  const { made, roofs, own, frame } = makeScene();
  const owner = {};
  expect(frame(roofs([], []), owner)).toMatchObject({ buffer: own, trees: { byteOffset: 256, count: 3 } });
  expect(frame(roofs([7, 15], []), owner)!.buffer).toBe(own);
  const cleared = frame(roofs([8, 15], [1]), owner)!;
  expect(cleared.trees).toEqual({ byteOffset: 0, count: 2, quarterStarts: [] });
  expect([made[0]!.bytes[0], made[0]!.bytes[16]]).toEqual([0, 2]);
  expect(frame(roofs([8, 15], [1]), owner)!.buffer, "kept while the same buildings stand").toBe(cleared.buffer);
  expect(made).toHaveLength(1);
});

test("other buildings make another copy, no tree left draws none, and a tile left behind lets go", () => {
  const { made, roofs, frame } = makeScene();
  const owner = {};
  frame(roofs([8, 15], [1]), owner);
  frame(roofs([9, 15], [2]), owner);
  expect(made.map((b) => b.destroyed)).toEqual([true, false]);
  expect(frame(roofs([10, 15], [0, 1, 2]), owner)).toBeUndefined();
  frame(roofs([8, 15], [1]), owner);
  frame(roofs([], []), undefined);
  expect(made.every((b) => b.destroyed)).toBe(true);
});
