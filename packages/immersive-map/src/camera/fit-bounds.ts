// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import type { Vec2 } from "../math/vec.ts";
import { CameraGroundScale } from "./camera-ground-scale.ts";
import type { ImmersiveMapCameraPosition } from "./immersive-map-camera-position.ts";

/** Geographic bounding box in degrees for `map.camera.fitBounds(...)`. */
export interface CameraBoundsInput {
  readonly south: number;
  readonly west: number;
  readonly north: number;
  readonly east: number;
}

/** Per-edge viewport inset in CSS pixels (drawer-aware asymmetric padding supported). */
export interface CameraFitBoundsPadding {
  readonly top?: number;
  readonly left?: number;
  readonly bottom?: number;
  readonly right?: number;
}

/** Options for `map.camera.fitBounds(bounds, options)`. */
export interface CameraFitBoundsOptions {
  /** Uniform or per-edge padding in CSS pixels (e.g. `{ top: 48, left: 360, bottom: 48, right: 48 }`). */
  readonly padding?: number | CameraFitBoundsPadding;
  /** Optional upper zoom clamp. */
  readonly maxZoom?: number;
  /** Target bearing in radians clockwise from north (defaults to current bearing or `0`). */
  readonly bearing?: number;
  /** Target pitch in radians from straight down (defaults to current pitch or `0`). */
  readonly pitch?: number;
  /** Flight duration in seconds (`0` jumps immediately; default `0.75`). */
  readonly duration?: number;
}

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function normalizePadding(padding: number | CameraFitBoundsPadding | undefined): {
  top: number;
  left: number;
  bottom: number;
  right: number;
} {
  if (typeof padding === "number") {
    const p = Number.isFinite(padding) ? Math.max(0, padding) : 0;
    return { top: p, left: p, bottom: p, right: p };
  }
  return {
    top: padding?.top !== undefined && Number.isFinite(padding.top) ? Math.max(0, padding.top) : 0,
    left: padding?.left !== undefined && Number.isFinite(padding.left) ? Math.max(0, padding.left) : 0,
    bottom: padding?.bottom !== undefined && Number.isFinite(padding.bottom) ? Math.max(0, padding.bottom) : 0,
    right: padding?.right !== undefined && Number.isFinite(padding.right) ? Math.max(0, padding.right) : 0,
  };
}

/**
 * Port of Swift's `ImmersiveMapCameraPosition.fitting(southWest:northEast:...)`
 * enhanced with drawer-aware asymmetric padding center compensation so the
 * geographic bounds center lands squarely in the middle of the un-padded region.
 *
 * Returns `null` when the viewport or padded interior has non-positive area.
 */
export function computeFitBoundsCameraPosition(
  bounds: CameraBoundsInput,
  viewportSize: Vec2,
  globeRadiusScale: number,
  options: {
    readonly padding?: number | CameraFitBoundsPadding;
    readonly maxZoom?: number;
    readonly bearing?: number;
    readonly pitch?: number;
  } = {},
): ImmersiveMapCameraPosition | null {
  const [viewWidth, viewHeight] = viewportSize;
  if (!(viewWidth > 0) || !(viewHeight > 0) || !(globeRadiusScale > 0)) return null;
  if (!Number.isFinite(bounds.south) || !Number.isFinite(bounds.north) || !Number.isFinite(bounds.west) || !Number.isFinite(bounds.east)) {
    return null;
  }

  const pad = normalizePadding(options.padding);
  const availWidth = viewWidth - pad.left - pad.right;
  const availHeight = viewHeight - pad.top - pad.bottom;
  if (!(availWidth > 0) || !(availHeight > 0)) return null;

  const bearing = options.bearing !== undefined && Number.isFinite(options.bearing) ? options.bearing : 0;
  const pitch = options.pitch !== undefined && Number.isFinite(options.pitch) ? options.pitch : 0;

  const southRad = Math.min(bounds.south, bounds.north) * DEG2RAD;
  const northRad = Math.max(bounds.south, bounds.north) * DEG2RAD;
  let east = bounds.east;
  if (east < bounds.west) {
    east += 360;
  }

  const worldWidth = (east - bounds.west) / 360;
  const topY = ImmersiveMapProjection.worldMercator(northRad, 0)[1];
  const bottomY = ImmersiveMapProjection.worldMercator(southRad, 0)[1];
  const worldHeight = Math.max(0, bottomY - topY);
  const centerMercY = (topY + bottomY) * 0.5;
  const centerMercX = ImmersiveMapProjection.wrapNormalizedWorldX((bounds.west + east) * 0.5 / 360 + 0.5);
  const centerLatRad = ImmersiveMapProjection.latitudeFromNormalizedWorldY(centerMercY);

  const cosBearing = Math.abs(Math.cos(bearing));
  const sinBearing = Math.abs(Math.sin(bearing));
  const acrossWorld = worldWidth * cosBearing + worldHeight * sinBearing;
  const downWorld = worldWidth * sinBearing + worldHeight * cosBearing;

  const metresPerWorld = CameraGroundScale.metresPerWorld(centerLatRad);
  const metresPerPoint = Math.max(
    (acrossWorld * metresPerWorld) / availWidth,
    (downWorld * metresPerWorld) / availHeight,
    1.0 / Math.min(availWidth, availHeight),
  );

  const rawZoom = CameraGroundScale.zoom(metresPerPoint, centerLatRad, viewHeight, globeRadiusScale);
  if (rawZoom === null || !Number.isFinite(rawZoom)) return null;

  const zoom = options.maxZoom !== undefined && Number.isFinite(options.maxZoom) ? Math.min(rawZoom, options.maxZoom) : rawZoom;

  // Drawer-aware asymmetric padding compensation: shift camera center so the
  // bounds center projects to the center of the padded inset box on screen.
  const anchorX = (pad.left - pad.right) * 0.5;
  const anchorY = (pad.bottom - pad.top) * 0.5; // +Y up matching ZoomAnchorMath

  let finalMercX = centerMercX;
  let finalMercY = centerMercY;
  if (anchorX !== 0 || anchorY !== 0) {
    const q = CameraGroundScale.normalizedWorldUnitsPerPoint(zoom, 1, centerLatRad, viewHeight, globeRadiusScale);
    if (Number.isFinite(q) && q > 0) {
      const cb = Math.cos(bearing);
      const sb = Math.sin(bearing);
      const worldDirX = anchorX * cb - anchorY * sb;
      const worldDirY = anchorX * sb + anchorY * cb;
      finalMercX = ImmersiveMapProjection.wrapNormalizedWorldX(centerMercX - worldDirX * q);
      finalMercY = ImmersiveMapProjection.clampNormalizedWorldY(centerMercY + worldDirY * q);
    }
  }

  const finalLatDeg = ImmersiveMapProjection.latitudeFromNormalizedWorldY(finalMercY) * RAD2DEG;
  const finalLngDeg = ImmersiveMapProjection.longitudeFromNormalizedWorldX(finalMercX) * RAD2DEG;

  return {
    latitudeDegrees: finalLatDeg,
    longitudeDegrees: finalLngDeg,
    zoom,
    bearing,
    pitch,
  };
}
