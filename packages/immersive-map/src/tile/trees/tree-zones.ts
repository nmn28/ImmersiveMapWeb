// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * Which trees a tile stands (the Swift `TreeZones`): the package's table of
 * the land's zones, read by the core's own reader in the frame's Wasm. The
 * kind is the tile's, so nothing of it is parsed or cached, and a tile on
 * the tropics' edge of a zone shares its trees between two kinds, each drawn
 * from its own model with the share the shader sorts the trees by.
 */

import { TreeZones as WasmTreeZones } from "../../wasm/frame_wasm/frame_wasm.js";
import { type TreeKind, treeKinds } from "../../style/theme.ts";
import type { Tile } from "../tile.ts";

/** The table shipped in the package. */
export const bundledTreeZonesURL = new URL("../../../assets/tree_zones.imtz", import.meta.url).href;

/** One kind of a tile's trees, and which of them are of it, as the shader takes it: 0 all, 1 and 2 the two sides of a shared tile. */
export interface TreeStand {
  readonly kind: TreeKind;
  readonly share: number;
}

/** What a tile stands where the table is not in. */
const broadleafAlone: readonly TreeStand[] = Object.freeze([Object.freeze({ kind: "broadleaf", share: 0 } as const)]);

export class TreeZones {
  private readonly byTile = new Map<string, readonly TreeStand[]>();

  private constructor(private readonly table: WasmTreeZones) {}

  /** The table of `bytes`, `undefined` when they are not a whole one. */
  static read(bytes: Uint8Array): TreeZones | undefined {
    const table = WasmTreeZones.read(bytes);
    return table === undefined ? undefined : new TreeZones(table);
  }

  /** The kinds a tile's trees are of. */
  stands(tile: Tile): readonly TreeStand[] {
    const key = `${tile.z}/${tile.x}/${tile.y}`;
    let stands = this.byTile.get(key);
    if (stands === undefined) {
      const pairs = this.table.stands(tile.z, tile.x, tile.y);
      const read: TreeStand[] = [];
      for (let i = 0; i + 1 < pairs.length; i += 2) read.push({ kind: treeKinds[pairs[i]!]!, share: pairs[i + 1]! });
      stands = read;
      // A session that has crossed this many tiles has long left the first ones.
      if (this.byTile.size >= 4096) this.byTile.clear();
      this.byTile.set(key, stands);
    }
    return stands;
  }

  destroy(): void {
    this.table.free();
  }
}

/** The kinds of a tile's trees, the broadleaf alone while the table is on its way or could not be read. */
export function treeStands(zones: TreeZones | undefined, tile: Tile): readonly TreeStand[] {
  return zones?.stands(tile) ?? broadleafAlone;
}
