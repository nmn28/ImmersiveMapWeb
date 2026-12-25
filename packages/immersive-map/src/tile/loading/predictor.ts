// Copyright (c) 2026 Tiltshift contributors (MIT License)
// Ported and adapted for Endure / ImmersiveMapWeb (2026).
// SPDX-License-Identifier: MIT
// Reference: https://github.com/tiltshift-maps/tiltshift/blob/main/src/tiles/predictor.ts

/**
 * Anticipates the viewport roughly one connection round trip (up to 185 ms)
 * ahead of a drag or zoom gesture. The drawn camera is unchanged; this
 * predictor only affects which tiles are requested from the network.
 */

const EARTH_CIRCUMFERENCE_M = 40_075_016.68557849;
const EQUATOR_MPP_Z0 = 156_543.03392804097;

export interface PredictorCamera {
  /** Target point in normalized world Mercator `[x, y]` (`0..1`, x east, y south). */
  readonly centerMercator: readonly [number, number];
  /** Camera zoom level. */
  readonly zoom: number;
  /** Camera bearing in radians. */
  readonly bearing: number;
  /** Camera pitch in radians (`0` = straight down). */
  readonly pitch: number;
  /** Viewport width in CSS pixels. */
  readonly width: number;
  /** Viewport height in CSS pixels. */
  readonly height: number;
}

export function latitudeRadFromMercatorY(y: number): number {
  const clamped = Math.max(0, Math.min(1, y));
  const n = Math.PI * (1 - 2 * clamped);
  return Math.atan(Math.sinh(n));
}

export function metersPerPixelAt(camera: PredictorCamera): number {
  const cosLat = Math.max(0.01, Math.cos(latitudeRadFromMercatorY(camera.centerMercator[1])));
  return (EQUATOR_MPP_Z0 * cosLat) / Math.pow(2, Math.max(0, Math.min(24, camera.zoom)));
}

export function metersPerWorldUnitAt(camera: PredictorCamera): number {
  const cosLat = Math.max(0.01, Math.cos(latitudeRadFromMercatorY(camera.centerMercator[1])));
  return EARTH_CIRCUMFERENCE_M * cosLat;
}

function wrapAngleRad(delta: number): number {
  let a = delta;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export class TilePredictor {
  private last: PredictorCamera | undefined;
  private stampMs = 0;
  private readonly velocity = [0, 0, 0, 0, 0];
  speed = 0;

  reset(): void {
    this.last = undefined;
    this.stampMs = 0;
    this.velocity.fill(0);
    this.speed = 0;
  }

  lead(camera: PredictorCamera, moving: boolean, nowMs: number, reach = 1): PredictorCamera | undefined {
    const previous = this.last;
    const dt = nowMs - this.stampMs;
    this.last = camera;
    this.stampMs = nowMs;
    if (!moving || previous === undefined || dt > 170 || dt <= 0) {
      this.velocity.fill(0);
      this.speed = 0;
      return undefined;
    }

    const mPerWorld = metersPerWorldUnitAt(camera);
    let rawDx = camera.centerMercator[0] - previous.centerMercator[0];
    if (rawDx > 0.5) rawDx -= 1;
    else if (rawDx < -0.5) rawDx += 1;
    const rawDy = camera.centerMercator[1] - previous.centerMercator[1];

    const next = [
      rawDx * mPerWorld,
      rawDy * mPerWorld,
      camera.zoom - previous.zoom,
      wrapAngleRad(camera.bearing - previous.bearing),
      camera.pitch - previous.pitch,
    ];
    const t = 1 - Math.exp(-dt / 42);
    const invDt = 1 / Math.max(5, dt);
    for (let i = 0; i < 5; i++) {
      this.velocity[i] = mix(this.velocity[i]!, next[i]! * invDt, t);
    }

    const [dx, dy, dz, da, dp] = this.velocity as [number, number, number, number, number];
    const mpp = Math.max(1e-6, metersPerPixelAt(camera));
    const daDeg = (da * 180) / Math.PI;
    const dpDeg = (dp * 180) / Math.PI;
    this.speed = Math.hypot(dx / mpp, dy / mpp, dz * 410, daDeg * 5, dpDeg * 4);
    if (this.speed < 0.17) return undefined;

    const minDim = Math.max(1, Math.min(camera.width, camera.height));
    const horizon = Math.min(185, Math.max(154, minDim * 0.85) / this.speed);
    const panScale = (horizon * reach) / mPerWorld;

    let nx = (camera.centerMercator[0] + dx * panScale) % 1;
    if (nx < 0) nx += 1;
    const ny = Math.max(0.0001, Math.min(0.9999, camera.centerMercator[1] + dy * panScale));
    const nextZoom = Math.max(0, Math.min(22, camera.zoom + dz * horizon));
    const nextBearing = camera.bearing + da * horizon;
    const maxPitchRad = (85 * Math.PI) / 180;
    const nextPitch = Math.max(0, Math.min(maxPitchRad, camera.pitch + dp * horizon));

    return {
      centerMercator: [nx, ny],
      zoom: nextZoom,
      bearing: nextBearing,
      pitch: nextPitch,
      width: camera.width,
      height: camera.height,
    };
  }
}
