// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { GeoProjectionBasis } from "../geo/geo-projection-basis.ts";
import { GeoScreenProjectionFrameConstants, GeoScreenProjectionMath, makeScreenPointOutput } from "../geo/geo-screen-projection-math.ts";
import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { worldPositionInto } from "../globe/globe-unroll-math.ts";
import { geoToFlatWorld } from "./endure-math.ts";

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const EARTH_CIRCUMFERENCE_METERS = ImmersiveMapProjection.earthCircumferenceMeters;

const sphereScratch = [0, 0, 0];
const flatScratch = [0, 0];
const worldScratch = [0, 0, 0];
const screenOut = makeScreenPointOutput();

/**
 * Converts slippy tile `(z, x, y)` and local normalized UV `(u, v)` in `[0, 1]`
 * (`u` East, `v` South) to geographic `[lngDeg, latDeg]`.
 */
export function tileUvToGeo(z: number, x: number, y: number, u: number, v: number): [number, number] {
  const n = 2 ** z;
  const nx = ImmersiveMapProjection.wrapNormalizedWorldX((x + u) / n);
  const ny = Math.min(Math.max((y + v) / n, 0), 1);
  const lng = ImmersiveMapProjection.longitudeFromNormalizedWorldX(nx) * RAD2DEG;
  const lat = ImmersiveMapProjection.latitudeFromNormalizedWorldY(ny) * RAD2DEG;
  return [lng, lat];
}

/**
 * Computes zoom-interpolated opacity for a raster overlay (`fadeStartZoom..fadeEndZoom`).
 * Matches `ImmersiveMapCore::compute_raster_zoom_opacity`.
 */
export function computeRasterZoomOpacity(
  baseOpacity: number,
  zoom: number,
  fadeStartZoom: number,
  fadeEndZoom: number,
): number {
  const base = Math.min(Math.max(baseOpacity, 0), 1);
  if (base <= 0) return 0;
  const span = fadeEndZoom - fadeStartZoom;
  if (Math.abs(span) <= 1e-4) return base;
  const t = Math.min(Math.max((zoom - fadeStartZoom) / span, 0), 1);
  return base * (1 - t);
}

/**
 * Computes flat Mercator tile origin `[ox, oy]` and world `size` for slippy tile `(z, x, y)`
 * matching `ImmersiveMapProjection` / `FlatRenderState`.
 */
export function flatTileOriginAndSize(
  z: number,
  x: number,
  y: number,
  pan: readonly [number, number],
  renderMapSize: number,
  worldWrap = 0,
): [number, number, number] {
  const tileCount = 2 ** z;
  const tileSize = renderMapSize / tileCount;
  const halfMap = renderMapSize * 0.5;
  const rawX = x * tileSize - halfMap + pan[0] * halfMap;
  const ox = ImmersiveMapProjection.wrap(rawX + tileSize * 0.5, renderMapSize) - tileSize * 0.5 + worldWrap * renderMapSize;
  // Normalized Mercator y grows South, while flat world Y grows North:
  // top edge of tile is y / tileCount, bottom edge is (y + 1) / tileCount.
  const bottomNormY = (y + 1) / tileCount;
  const bottomMercY = 1 - 2 * bottomNormY;
  const oy = (bottomMercY - pan[1]) * halfMap;
  return [ox, oy, tileSize];
}

/**
 * Maps `(lngDeg, latDeg)` onto the active surface (flat plane, resting globe,
 * or unrolling sphere) without horizon culling — suitable for mesh geometry.
 */
export function geoToSurfaceWorld(
  lngDeg: number,
  latDeg: number,
  constants: GeoScreenProjectionFrameConstants,
): [number, number, number] {
  if (constants.mode === "flat") {
    const p = geoToFlatWorld(lngDeg, latDeg, constants.flatPan, constants.flatRenderMapSize);
    return [p.x, p.y, 0];
  }
  const basis = GeoProjectionBasis.fromCoordinate({ latitude: latDeg, longitude: lngDeg });
  const unit = basis.sphereUnit;
  constants.rotatedSphereInto(sphereScratch, unit[0], unit[1], unit[2]);
  const sx = sphereScratch[0]!;
  const sy = sphereScratch[1]!;
  const sz = sphereScratch[2]!;
  const globe = constants.globe;
  if (globe.transition <= 0) {
    return [sx, sy, sz];
  }
  constants.globeFlatInto(flatScratch, basis);
  worldPositionInto(worldScratch, sx, sy, sz, flatScratch[0]!, flatScratch[1]!, globe.transition, globe.radius);
  return [worldScratch[0]!, worldScratch[1]!, worldScratch[2]!];
}

/**
 * Projects `(lngDeg, latDeg)` to top-left device pixels `[x, y]` (and CSS pixels when divided by `pixelsPerPoint`).
 * Returns `null` when behind the camera or hidden past the globe horizon / unroll cut.
 */
export function projectGeoToDevicePixels(
  lngDeg: number,
  latDeg: number,
  constants: GeoScreenProjectionFrameConstants,
): [number, number] | null {
  const basis = GeoProjectionBasis.fromCoordinate({ latitude: latDeg, longitude: lngDeg });
  GeoScreenProjectionMath.project(basis, constants, screenOut);
  if (screenOut.visible === 0 || !(screenOut.visibilityAlpha > 0)) return null;
  if (!Number.isFinite(screenOut.positionX) || !Number.isFinite(screenOut.positionY)) return null;
  return [screenOut.positionX, constants.viewport[1] - screenOut.positionY];
}

/**
 * World units per 1 logical CSS point at the camera center (for screen-sized 2D strokes).
 */
export function worldUnitsPerCssPoint(
  zoom: number,
  centerMercatorY: number,
  constants: GeoScreenProjectionFrameConstants,
): number {
  const latRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY(centerMercatorY);
  const cosLat = Math.max(Math.cos(latRad), 0.05);
  const metersPerPoint = (EARTH_CIRCUMFERENCE_METERS * cosLat) / (512 * 2 ** zoom);
  if (constants.mode === "flat") {
    const upm = ImmersiveMapProjection.worldUnitsPerMeter(latRad, constants.flatRenderMapSize);
    return metersPerPoint * upm;
  }
  const sphereU = (2 * Math.PI * constants.globe.radius) / EARTH_CIRCUMFERENCE_METERS;
  const flatU = ImmersiveMapProjection.worldUnitsPerMeter(latRad, constants.globeMapSize);
  const t = Math.min(Math.max(constants.globe.transition, 0), 1);
  return metersPerPoint * (sphereU * (1 - t) + flatU * t);
}

/** Shortest Euclidean distance from point `(px, py)` to 2D line segment `(ax, ay)..(bx, by)`. */
export function pointToSegmentDistance2d(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const abx = bx - ax;
  const aby = by - ay;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-8) return Math.hypot(px - ax, py - ay);
  const t = Math.min(Math.max(((px - ax) * abx + (py - ay) * aby) / lenSq, 0), 1);
  return Math.hypot(px - (ax + t * abx), py - (ay + t * aby));
}

/** Computes geographic delta-longitude corresponding to `meters` East at `latDeg`. */
export function eastDeltaLngForMeters(latDeg: number, meters: number): number {
  const metersPerDegLon = 111_320 * Math.max(Math.abs(Math.cos(latDeg * DEG2RAD)), 0.05);
  return meters / metersPerDegLon;
}
