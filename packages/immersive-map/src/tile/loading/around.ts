// Copyright (c) 2026 Tiltshift contributors (MIT License)
// Ported and adapted for Endure / ImmersiveMapWeb (2026).
// SPDX-License-Identifier: MIT
// Reference: https://github.com/tiltshift-maps/tiltshift/blob/main/src/tiles/around.ts

import { type Tile, tileKey } from "../tile.ts";
import { metersPerPixelAt, metersPerWorldUnitAt, type PredictorCamera } from "./predictor.ts";

/** Returns the 4 cardinal 0.7-screen-offset Mercator centres around `camera`. */
export function aroundCenters(camera: PredictorCamera): [number, number][] {
  const mpp = metersPerPixelAt(camera);
  const mPerWorld = Math.max(1, metersPerWorldUnitAt(camera));
  const across = (camera.width * mpp * 0.7) / mPerWorld;
  const along = (camera.height * mpp * 0.7) / mPerWorld;
  const rx = Math.cos(camera.bearing);
  const ry = Math.sin(camera.bearing);

  const dirs: readonly [number, number][] = [
    [0, 1],
    [1, 0],
    [-1, 0],
    [0, -1],
  ];
  return dirs.map(([a, b]) => {
    const dx = rx * across * a - ry * along * b;
    const dy = ry * across * a + rx * along * b;
    let nx = (camera.centerMercator[0] + dx) % 1;
    if (nx < 0) nx += 1;
    const ny = Math.max(0.0001, Math.min(0.9999, camera.centerMercator[1] + dy));
    return [nx, ny];
  });
}

function collectTilesAtCenter(
  center: readonly [number, number],
  camera: PredictorCamera,
  zoom: number,
  halfScale: number,
  out: Tile[],
  seen: Set<string>,
): void {
  const z = Math.max(0, Math.min(22, Math.floor(zoom)));
  const count = 1 << z;
  const mpp = metersPerPixelAt(camera);
  const mPerWorld = Math.max(1, metersPerWorldUnitAt(camera));
  const halfSpanW = (Math.hypot(camera.width, camera.height) * 0.5 * halfScale * mpp) / mPerWorld;
  const halfTiles = Math.max(0.5, Math.min(4.0, halfSpanW * count));

  const cx = center[0] * count;
  const cy = center[1] * count;
  const x0 = Math.floor(cx - halfTiles);
  const x1 = Math.floor(cx + halfTiles);
  const y0 = Math.max(0, Math.min(count - 1, Math.floor(cy - halfTiles)));
  const y1 = Math.max(0, Math.min(count - 1, Math.floor(cy + halfTiles)));

  for (let ty = y0; ty <= y1; ty++) {
    for (let txRaw = x0; txRaw <= x1; txRaw++) {
      const tx = ((txRaw % count) + count) % count;
      const tile: Tile = { x: tx, y: ty, z };
      const k = tileKey(tile);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(tile);
      }
    }
  }
}

function tileDistanceSq(tile: Tile, center: readonly [number, number]): number {
  const count = 1 << Math.max(0, Math.min(22, tile.z));
  const tx = (tile.x + 0.5) / count;
  const ty = (tile.y + 0.5) / count;
  let dx = Math.abs(tx - center[0]);
  if (dx > 0.5) dx = 1 - dx;
  const dy = ty - center[1];
  return dx * dx + dy * dy;
}

/** Non-visible tiles within ~0.7 screens around `camera` at `zoom`, nearest first. */
export function aroundTiles(visible: readonly Tile[], camera: PredictorCamera, zoom: number, maxTiles = 16): Tile[] {
  if (maxTiles <= 0) return [];
  const seen = new Set<string>(visible.map(tileKey));
  const found: Tile[] = [];
  for (const center of aroundCenters(camera)) {
    collectTilesAtCenter(center, camera, zoom, 0.55, found, seen);
  }
  found.sort((a, b) => tileDistanceSq(a, camera.centerMercator) - tileDistanceSq(b, camera.centerMercator));
  return found.slice(0, maxTiles);
}

/** Non-visible tiles covering the predicted `lead` camera at `zoom`, nearest first. */
export function predictedTiles(visible: readonly Tile[], lead: PredictorCamera, zoom: number, maxTiles = 16): Tile[] {
  if (maxTiles <= 0) return [];
  const seen = new Set<string>(visible.map(tileKey));
  const found: Tile[] = [];
  collectTilesAtCenter(lead.centerMercator, lead, zoom, 0.75, found, seen);
  found.sort((a, b) => tileDistanceSq(a, lead.centerMercator) - tileDistanceSq(b, lead.centerMercator));
  return found.slice(0, maxTiles);
}
