// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/** A building tile as a worker prepares it and the disk keeps it, read and checked by both sides. */

import { ARENA_SPAN_ALIGNMENT, type ArenaSpan, ArenaStride } from "../tile/store/tile-gpu.ts";

/** The 12-byte extruded vertex of a building tile (the Swift `ExtrudedVertexIn`). */
export const EXTRUDED_VERTEX_STRIDE = 12;

/** The metadata beside a building tile's arena, as the core writes it (`tile_parse::buildings::packing::BuildingTileMeta`). */
export interface BuildingTileMeta {
  readonly formatVersion: number;
  /** The vertices, the indices and the styles. */
  readonly spans: readonly ArenaSpan[];
  /** Where the buildings of each model lie in the indices, as [start, end) runs, by the model's id. */
  readonly modelRanges: Readonly<Record<string, readonly (readonly [number, number])[]>>;
  /** Optional map of building feature/OSM ID -> [start, end) index runs for OSM-ID suppression. */
  readonly featureIdRanges?: Readonly<Record<string, readonly (readonly [number, number])[]>>;
  /** Each building's anchor by its ordinal, x and y in the tile's render units (y up): what the relief lifts the building by. */
  readonly buildingAnchors: readonly (readonly [number, number])[];
  /** Where each quarter's indices start, the last the count: empty for a tile kept whole (`TileQuarters`). */
  readonly quarterIndexStarts: readonly number[];
  /** Whether the style raises none of the tile's buildings: they lie flat at every zoom. */
  readonly isFlat: boolean;
}

/** A building tile as a worker hands it over. */
export interface PreparedBuildingTile {
  readonly arena: ArrayBuffer;
  readonly meta: BuildingTileMeta;
  /** The roofs, as the core's `BuildingRoofs` reads them back. */
  readonly roofs: Uint8Array<ArrayBuffer>;
}

/** Where the geometry is in the tile's buffer. */
export interface ExtrudedGeometry {
  /** Byte offset and size of the vertices. */
  readonly vertexOffset: number;
  readonly vertexByteCount: number;
  /** The first index, in elements of `indexFormat`, and the count. */
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly indexFormat: GPUIndexFormat;
  /** Byte offset and size of the styles. */
  readonly stylesOffset: number;
  readonly stylesByteCount: number;
  readonly quarterIndexStarts: readonly number[];
}

/**
 * The geometry of a tile's metadata, `undefined` when its spans are not whole
 * elements inside the arena: a copy on disk is untrusted input.
 */
export function readExtrudedGeometry(meta: BuildingTileMeta, arenaByteLength: number): ExtrudedGeometry | undefined {
  if (typeof meta !== "object" || meta === null || !Array.isArray(meta.spans) || meta.spans.length !== 3) return undefined;
  if (!Array.isArray(meta.buildingAnchors) || !Array.isArray(meta.quarterIndexStarts) || typeof meta.modelRanges !== "object" || meta.modelRanges === null) return undefined;
  const [vertices, indices, styles] = meta.spans as [ArenaSpan, ArenaSpan, ArenaSpan];
  const strides = [EXTRUDED_VERTEX_STRIDE, indices.indexWidth === 2 ? 2 : 4, ArenaStride.polygonStyle];
  const isWhole = meta.spans.every(
    (span, i) => span.elementCount > 0 && span.byteCount === span.elementCount * strides[i]! && span.byteOffset % ARENA_SPAN_ALIGNMENT === 0 && span.byteOffset + span.byteCount <= arenaByteLength,
  );
  if (!isWhole) return undefined;
  return {
    vertexOffset: vertices.byteOffset,
    vertexByteCount: vertices.byteCount,
    firstIndex: indices.byteOffset / strides[1]!,
    indexCount: indices.elementCount,
    indexFormat: strides[1] === 2 ? "uint16" : "uint32",
    stylesOffset: styles.byteOffset,
    stylesByteCount: styles.byteCount,
    quarterIndexStarts: meta.quarterIndexStarts,
  };
}
