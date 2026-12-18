// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { arenaSlots, type ArenaSpan, type TileArenaMeta } from "./tile-gpu.ts";
import { readTreeInstances } from "./tree-instances.ts";

const counts = { glyphRunCount: 0, poiIconRunCount: 0, routeShieldRunCount: 0 };

/** A metadata whose trees are this span, every other slot empty. */
function meta(trees?: ArenaSpan): TileArenaMeta {
  const spans = arenaSlots(counts).map((slot) => (slot.kind === "treeInstances" ? trees : undefined) ?? { byteOffset: 0, byteCount: 0, elementCount: 0 });
  return { textRunCounts: counts, spans, treeQuarterStarts: [0, 1, 1, 2, 3] } as unknown as TileArenaMeta;
}

describe("readTreeInstances", () => {
  test("reads the trees of their slot", () => {
    expect(readTreeInstances(meta({ byteOffset: 1024, byteCount: 48, elementCount: 3 }))).toEqual({ byteOffset: 1024, count: 3, quarterStarts: [0, 1, 1, 2, 3] });
  });

  test("a tile without trees has none", () => {
    expect(readTreeInstances(meta())).toBeUndefined();
  });

  test("a span that is not whole trees draws nothing", () => {
    expect(readTreeInstances(meta({ byteOffset: 1024, byteCount: 40, elementCount: 3 }))).toBeUndefined();
  });

  test("the trees follow the geometry layers, no buildings between them", () => {
    expect(arenaSlots(counts).findIndex((slot) => slot.kind === "treeInstances")).toBe(110);
  });
});
