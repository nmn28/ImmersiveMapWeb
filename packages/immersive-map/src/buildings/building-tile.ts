// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * A building tile on the GPU (the Swift class of the name). One buffer holds
 * its vertices, its indices and its styles, as the core wrote them. The roofs
 * and the models' ranges stay on the CPU in the frame's Wasm
 * (`BuildingTileContents`), where the labels, the trees and the hidden
 * buildings are worked out.
 */

import { BuildingTileContents } from "../wasm/frame_wasm/frame_wasm.js";
import type { VersionedTileContents } from "../tile/loading/versioned/versioned-tile-store.ts";
import type { Tile } from "../tile/tile.ts";
import type { BuildingAnchorTile } from "./building-relief-lifts.ts";
import { type ExtrudedGeometry, type PreparedBuildingTile, readExtrudedGeometry } from "./building-tile-format.ts";

let nextId = 1;

export class BuildingTile implements VersionedTileContents, BuildingAnchorTile {
  /** Another one for each tile that landed: what tells it from a later tile of the same ground. */
  readonly id = nextId++;
  readonly buildingAnchors: Float32Array;
  readonly isFlat: boolean;
  readonly costInBytes: number;
  private destroyed = false;

  private constructor(
    readonly tile: Tile,
    readonly buffer: GPUBuffer,
    readonly geometry: ExtrudedGeometry,
    readonly contents: BuildingTileContents,
    prepared: PreparedBuildingTile,
  ) {
    this.buildingAnchors = Float32Array.from(prepared.meta.buildingAnchors.flat());
    this.isFlat = prepared.meta.isFlat;
    this.costInBytes = buffer.size;
  }

  /** The tile on the GPU, `undefined` when what the worker handed over cannot be read. */
  static make(device: GPUDevice, tile: Tile, prepared: PreparedBuildingTile): BuildingTile | undefined {
    const { arena, meta, roofs } = prepared;
    const geometry = readExtrudedGeometry(meta, arena.byteLength);
    if (geometry === undefined) return undefined;
    const featureIdRangesJson =
      meta.featureIdRanges !== undefined && Object.keys(meta.featureIdRanges).length > 0 ? JSON.stringify(meta.featureIdRanges) : undefined;
    const contents = BuildingTileContents.read(roofs, JSON.stringify(meta.modelRanges), Uint32Array.from(meta.quarterIndexStarts), geometry.indexCount, featureIdRangesJson);
    if (contents === undefined) return undefined;
    const buffer = device.createBuffer({
      label: `buildings ${tile.z}/${tile.x}/${tile.y}`,
      size: Math.ceil(arena.byteLength / 4) * 4,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.STORAGE,
      mappedAtCreation: true,
    });
    new Uint8Array(buffer.getMappedRange(), 0, arena.byteLength).set(new Uint8Array(arena));
    buffer.unmap();
    return new BuildingTile(tile, buffer, geometry, contents, prepared);
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.buffer.destroy();
    this.contents.free();
  }
}
