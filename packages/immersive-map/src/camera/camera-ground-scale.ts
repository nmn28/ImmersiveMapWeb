// Copyright (c) 2025-2026 Artem Bobkin / Endure.
// SPDX-License-Identifier: MIT

import { ImmersiveMapProjection } from "../geo/immersive-map-projection.ts";
import { GlobeCameraProximity } from "./globe-camera-proximity.ts";
import { SurfaceScaleMath } from "./surface-scale-math.ts";

/** `tan(fov / 2)` matching `RenderCamera.verticalFovRadians = Math.PI / 4`. */
const halfFovTangent = Math.tan(Math.PI / 8.0);

/**
 * Port of Swift's `CameraGroundScale`: exact ground scale (metres and
 * normalized Mercator units per CSS point) at the view center, and its exact
 * inverse `zoom(metersPerPoint, ...)`.
 */
export const CameraGroundScale = {
  /** Normalized-world units per CSS point at the screen center (`latitude` in radians). */
  normalizedWorldUnitsPerPoint(
    zoom: number,
    transition: number,
    latitude: number,
    viewHeight: number,
    globeRadiusScale: number,
  ): number {
    const frac = zoom - Math.trunc(zoom);
    const cameraDistance = 1.0 - 0.5 * frac;
    const proximity = GlobeCameraProximity.distanceFactor(latitude, transition, zoom);
    const renderMapSize = 2.0 * Math.PI * globeRadiusScale * 2.0 ** Math.floor(zoom);
    const surfaceScale = SurfaceScaleMath.surfaceScale(latitude, transition);
    return (2.0 * cameraDistance * proximity * halfFovTangent) / (viewHeight * renderMapSize * surfaceScale);
  },

  /** A normalized world unit at `latitude` (radians), in metres of ground. */
  metresPerWorld(latitude: number): number {
    const clamped = Math.min(Math.max(-ImmersiveMapProjection.maxMercatorLatitude, latitude), ImmersiveMapProjection.maxMercatorLatitude);
    return ImmersiveMapProjection.earthCircumferenceMeters * Math.cos(clamped);
  },

  /** Metres of ground per CSS point at the screen center (`latitude` in radians). */
  metresPerPoint(
    zoom: number,
    latitude: number,
    viewHeight: number,
    globeRadiusScale: number,
    transition = 1,
  ): number {
    if (!(viewHeight > 0) || !(globeRadiusScale > 0)) return 0;
    return (
      CameraGroundScale.normalizedWorldUnitsPerPoint(zoom, transition, latitude, viewHeight, globeRadiusScale) *
      CameraGroundScale.metresPerWorld(latitude)
    );
  },

  /**
   * Exact inverse of `metresPerPoint` on the flat plane (`transition = 1`).
   * Returns `null` when any input is non-positive or non-finite.
   */
  zoom(metresPerPoint: number, latitude: number, viewHeight: number, globeRadiusScale: number): number | null {
    if (!(metresPerPoint > 0) || !(viewHeight > 0) || !(globeRadiusScale > 0)) return null;
    const atZoomZero = CameraGroundScale.metresPerPoint(0, latitude, viewHeight, globeRadiusScale, 1);
    const relative = metresPerPoint / atZoomZero;
    if (!Number.isFinite(relative) || !(relative > 0)) return null;
    let whole = Math.floor(-Math.log2(relative));
    let fraction = 2.0 * (1.0 - relative * 2.0 ** whole);
    if (fraction < 0) {
      whole -= 1;
      fraction = 2.0 * (1.0 - relative * 2.0 ** whole);
    } else if (fraction >= 1) {
      whole += 1;
      fraction = 2.0 * (1.0 - relative * 2.0 ** whole);
    }
    return whole + Math.min(Math.max(fraction, 0), 1);
  },
} as const;
