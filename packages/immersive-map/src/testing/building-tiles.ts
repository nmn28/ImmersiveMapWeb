// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// For the tests: building tiles of their own, written as MVT and parsed by
// the workers' Wasm, which a test runs in its own thread.

import { readFile } from "node:fs/promises";
import type { PreparedBuildingTile } from "../buildings/building-tile-format.ts";
import { tileParserConfig } from "../tile/loading/tile-parser-config.ts";
import type { Tile } from "../tile/tile.ts";
import { initSync, TileParser } from "../wasm/worker_wasm/worker_wasm.js";
import { daySettings } from "./day-settings.ts";

/** A square building of a tile, its corner and side in the tile's 4096 units, y down. */
export interface TestBuilding {
  readonly id: number;
  readonly at: readonly [number, number];
  readonly side: number;
  readonly height: number;
  readonly model?: string;
}

function varint(value: number): number[] {
  const bytes: number[] = [];
  for (let rest = value; ; rest = Math.floor(rest / 128)) {
    if (rest < 128) return [...bytes, rest];
    bytes.push((rest % 128) | 128);
  }
}
const zigzag = (value: number): number => (value < 0 ? -value * 2 - 1 : value * 2);
const field = (number: number, bytes: readonly number[]): number[] => [...varint(number * 8 + 2), ...varint(bytes.length), ...bytes];
const text = (value: string): number[] => [...new TextEncoder().encode(value)];
const integer = (number: number, value: number): number[] => [...varint(number * 8), ...varint(value)];

/** A tile of one layer, `buildings`, of these buildings. */
export function buildingMvt(buildings: readonly TestBuilding[]): Uint8Array<ArrayBuffer> {
  const keys = ["kind", "height", "model"];
  const values: number[][] = [];
  const value = (bytes: number[]): number => values.push(bytes) - 1;
  const features = buildings.map(({ id, at: [x, y], side, height, model }) => {
    const tags = [0, value(field(1, text("building"))), 1, value(integer(4, height))];
    if (model !== undefined) tags.push(2, value(field(1, text(model))));
    // Clockwise with y down: an exterior ring.
    const geometry = [9, zigzag(x), zigzag(y), 26, zigzag(side), 0, 0, zigzag(side), zigzag(-side), 0, 15];
    return [...integer(1, id), ...field(2, tags.flatMap(varint)), ...integer(3, 3), ...field(4, geometry.flatMap(varint))];
  });
  const layer = [...integer(15, 2), ...field(1, text("buildings")), ...features.flatMap((f) => field(2, f)), ...keys.flatMap((k) => field(3, text(k))), ...values.flatMap((v) => field(4, v)), ...integer(5, 4096)];
  return Uint8Array.from(field(3, layer));
}

/** The workers' parser on the day's style. `npm run build:wasm` writes the module. */
export async function makeTestParser(): Promise<TileParser> {
  initSync({ module: await readFile(new URL("../wasm/worker_wasm/worker_wasm_bg.wasm", import.meta.url)) });
  return new TileParser(JSON.stringify(tileParserConfig(daySettings, [])));
}

export function prepareBuildings(parser: TileParser, tile: Tile, buildings: readonly TestBuilding[]): PreparedBuildingTile {
  const parsed = parser.parseBuildings(buildingMvt(buildings), tile.z, tile.x, tile.y)!;
  const prepared = { arena: parsed.takeArena().slice().buffer as ArrayBuffer, meta: JSON.parse(parsed.meta), roofs: parsed.takeRoofs().slice() as Uint8Array<ArrayBuffer> };
  parsed.free();
  return prepared;
}
