// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { assertFrameWasm } from "../frame/frame-wasm.ts";
import { clusterPointsFlat as wasmClusterPointsFlat } from "../wasm/frame_wasm/frame_wasm.js";

/** Default MapLibre-compatible spatial clustering radius in CSS pixels. */
export const ENDURE_DEFAULT_CLUSTER_RADIUS_PX = 50;

/** Default MapLibre-compatible maximum zoom at which points are clustered. */
export const ENDURE_DEFAULT_CLUSTER_MAX_ZOOM = 14;

/** Number of `f64` elements per output item from `clusterPointsFlat`. */
export const ENDURE_CLUSTER_OUTPUT_STRIDE = 7;

/** One geographic point passed to `clusterPoints`. */
export interface EndureClusterInputPoint<TId extends number | string = number> {
  readonly id: TId;
  readonly lng: number;
  readonly lat: number;
}

/** One clustered or unclustered marker returned by `clusterPoints`. */
export interface EndureClusterItem<TId extends number | string = number> {
  /** Original point ID when unclustered, or deterministic 52-bit cluster ID when `isCluster === true`. */
  readonly id: number | TId;
  readonly lng: number;
  readonly lat: number;
  readonly count: number;
  readonly isCluster: boolean;
  readonly expansionZoom: number;
  readonly firstMemberId: TId;
}

/**
 * Zero-JSON flat-buffer spatial clustering backed by `ImmersiveMapCore`'s
 * `map_frame::cluster::cluster_points_flat` in `frame-wasm`.
 *
 * - Input `lngsLatsIds` has stride 3 per point: `[lng, lat, id]`.
 * - Output has stride 7 per item:
 *   `[id, lng, lat, count, isCluster(0/1), expansionZoom, firstMemberId]`.
 */
export function clusterPointsFlat(
  lngsLatsIds: Float64Array | readonly number[],
  zoom: number,
  radiusPx: number = ENDURE_DEFAULT_CLUSTER_RADIUS_PX,
  maxZoom: number = ENDURE_DEFAULT_CLUSTER_MAX_ZOOM,
): Float64Array {
  assertFrameWasm();
  const input = lngsLatsIds instanceof Float64Array ? lngsLatsIds : Float64Array.from(lngsLatsIds);
  if (input.length < 3) return new Float64Array(0);
  return wasmClusterPointsFlat(input, zoom, radiusPx, maxZoom);
}

/**
 * Deterministic Mercator pixel-grid spatial clustering powered by Rust/WASM
 * (`map_frame::cluster::cluster_points_flat`), matching MapLibre and Android/iOS
 * clustering behavior (`radiusPx = 50`, `maxZoom = 14` defaults).
 */
export function clusterPoints<TId extends number | string = number>(
  points: readonly EndureClusterInputPoint<TId>[],
  zoom: number,
  radiusPx: number = ENDURE_DEFAULT_CLUSTER_RADIUS_PX,
  maxZoom: number = ENDURE_DEFAULT_CLUSTER_MAX_ZOOM,
): EndureClusterItem<TId>[] {
  if (points.length === 0) return [];
  assertFrameWasm();

  let allNumericIds = true;
  for (let i = 0; i < points.length; i++) {
    const id = points[i]!.id;
    if (typeof id !== "number" || !Number.isInteger(id) || id < 0 || id > Number.MAX_SAFE_INTEGER) {
      allNumericIds = false;
      break;
    }
  }

  const flatIn = new Float64Array(points.length * 3);
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    flatIn[i * 3] = p.lng;
    flatIn[i * 3 + 1] = p.lat;
    flatIn[i * 3 + 2] = allNumericIds ? (p.id as number) : i;
  }

  const flatOut = wasmClusterPointsFlat(flatIn, zoom, radiusPx, maxZoom);
  const count = Math.floor(flatOut.length / ENDURE_CLUSTER_OUTPUT_STRIDE);
  const items: EndureClusterItem<TId>[] = new Array(count);

  for (let i = 0; i < count; i++) {
    const base = i * ENDURE_CLUSTER_OUTPUT_STRIDE;
    const rawId = flatOut[base]!;
    const lng = flatOut[base + 1]!;
    const lat = flatOut[base + 2]!;
    const memberCount = Math.round(flatOut[base + 3]!);
    const isCluster = flatOut[base + 4]! >= 0.5;
    const expansionZoom = flatOut[base + 5]!;
    const rawFirstId = flatOut[base + 6]!;

    const firstMemberId = allNumericIds
      ? (rawFirstId as TId)
      : points[Math.max(0, Math.min(points.length - 1, Math.round(rawFirstId)))]!.id;
    const id: number | TId = isCluster ? rawId : firstMemberId;

    items[i] = {
      id,
      lng,
      lat,
      count: memberCount,
      isCluster,
      expansionZoom,
      firstMemberId,
    };
  }

  return items;
}
