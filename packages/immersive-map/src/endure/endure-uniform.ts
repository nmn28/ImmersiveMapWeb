// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import type { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import type { EndureAvatarCutout, EndureEnvironmentConfig } from "./endure-types.ts";

/** Exact byte size of `EndureEnvironmentUniform` in `endure-common.wgsl` (10 x vec4f = 160 bytes). */
export const ENDURE_ENVIRONMENT_UNIFORM_BYTES = 160;

/** Resolved environment state with all defaults materialized. */
export interface ResolvedEndureEnvironment {
  readonly sunDirection: readonly [number, number, number];
  readonly sunColor: readonly [number, number, number];
  readonly sunIntensity: number;
  readonly ambientColor: readonly [number, number, number];
  readonly ambientIntensity: number;
  readonly night: number;
  readonly dusk: number;
  readonly localHour: number;
  readonly fogColor: readonly [number, number, number];
  readonly fogNearMeters: number;
  readonly fogFarMeters: number;
  readonly skyColor: readonly [number, number, number] | undefined;
  readonly horizonColor: readonly [number, number, number] | undefined;
  readonly snowDepth: number;
  readonly wetness: number;
  readonly bloomStrength: number;
  readonly bloomThreshold: number;
  readonly ssaoStrength: number;
  readonly ssaoRadiusPx: number;
  readonly lightningFlash: number;
  readonly avatarCutout: EndureAvatarCutout | null;
  readonly iceCover: number;
  readonly riverIceCover: number;
  readonly seaIceCover: number;
  readonly iceThickness: number;
  readonly windSpeed: number;
  readonly windDirectionDeg: number;
  readonly windVec: readonly [number, number];
  readonly swellHeight: number;
  readonly rainIntensity: number;
  readonly cloudCover: number;
  readonly syncEngineLighting: boolean;
}

const DEG2RAD = Math.PI / 180;

export const defaultEndureEnvironment: ResolvedEndureEnvironment = Object.freeze({
  sunDirection: [-0.36, -0.54, 0.76] as const,
  sunColor: [1.0, 0.96, 0.9] as const,
  sunIntensity: 1.0,
  ambientColor: [0.42, 0.48, 0.58] as const,
  ambientIntensity: 0.72,
  night: 0,
  dusk: 0,
  localHour: 13,
  fogColor: [0.76, 0.84, 0.92] as const,
  fogNearMeters: 450,
  fogFarMeters: 3200,
  skyColor: undefined,
  horizonColor: undefined,
  snowDepth: 0,
  wetness: 0,
  bloomStrength: 0,
  bloomThreshold: 0.78,
  ssaoStrength: 0,
  ssaoRadiusPx: 12,
  lightningFlash: 0,
  avatarCutout: null,
  iceCover: 0,
  riverIceCover: 0,
  seaIceCover: 0,
  iceThickness: 0.25,
  windSpeed: 3.0,
  windDirectionDeg: 45,
  windVec: [3.0 * Math.sin(45 * DEG2RAD), 3.0 * Math.cos(45 * DEG2RAD)] as const,
  swellHeight: 0.4,
  rainIntensity: 0,
  cloudCover: 0,
  syncEngineLighting: true,
});

/** Computes a normalized map Z-up compass sun vector from azimuth & altitude in degrees. */
export function sunDirectionFromAngles(azimuthDeg: number, altitudeDeg: number): [number, number, number] {
  const az = azimuthDeg * DEG2RAD;
  const alt = altitudeDeg * DEG2RAD;
  const cosAlt = Math.cos(alt);
  const x = cosAlt * Math.sin(az);
  const y = -cosAlt * Math.cos(az);
  const z = Math.sin(alt);
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/** Merges a partial `EndureEnvironmentConfig` onto an existing resolved environment. */
export function mergeEndureEnvironment(base: ResolvedEndureEnvironment, patch: EndureEnvironmentConfig): ResolvedEndureEnvironment {
  let sunDirection = base.sunDirection;
  if (patch.sunDirection !== undefined) {
    const [x, y, z] = patch.sunDirection;
    const len = Math.hypot(x, y, z) || 1;
    sunDirection = [x / len, y / len, z / len];
  } else if (patch.sunAzimuthDeg !== undefined || patch.sunAltitudeDeg !== undefined) {
    const az = patch.sunAzimuthDeg ?? 215;
    const alt = patch.sunAltitudeDeg ?? 48;
    sunDirection = sunDirectionFromAngles(az, alt);
  }

  const windSpeed = patch.windSpeed ?? base.windSpeed;
  const windDirectionDeg = patch.windDirectionDeg ?? base.windDirectionDeg;
  const windVec: readonly [number, number] =
    patch.windVec !== undefined
      ? [patch.windVec[0], patch.windVec[1]]
      : patch.windSpeed !== undefined || patch.windDirectionDeg !== undefined
        ? [windSpeed * Math.sin(windDirectionDeg * DEG2RAD), windSpeed * Math.cos(windDirectionDeg * DEG2RAD)]
        : base.windVec;

  return {
    sunDirection,
    sunColor: patch.sunColor ?? base.sunColor,
    sunIntensity: patch.sunIntensity ?? base.sunIntensity,
    ambientColor: patch.ambientColor ?? base.ambientColor,
    ambientIntensity: patch.ambientIntensity ?? base.ambientIntensity,
    night: clamp01(patch.night ?? base.night),
    dusk: clamp01(patch.dusk ?? base.dusk),
    localHour: normalizeHour(patch.localHour ?? base.localHour),
    fogColor: patch.fogColor ?? base.fogColor,
    fogNearMeters: Math.max(0, patch.fogNearMeters ?? base.fogNearMeters),
    fogFarMeters: Math.max(0, patch.fogFarMeters ?? base.fogFarMeters),
    skyColor: patch.skyColor !== undefined ? patch.skyColor : base.skyColor,
    horizonColor: patch.horizonColor !== undefined ? patch.horizonColor : base.horizonColor,
    snowDepth: clamp01(patch.snowDepth ?? base.snowDepth),
    wetness: clamp01(patch.wetness ?? base.wetness),
    bloomStrength: Math.max(0, patch.bloomStrength ?? base.bloomStrength),
    bloomThreshold: Math.max(0, patch.bloomThreshold ?? base.bloomThreshold),
    ssaoStrength: clamp01(patch.ssaoStrength ?? base.ssaoStrength),
    ssaoRadiusPx: Math.max(2, patch.ssaoRadiusPx ?? base.ssaoRadiusPx),
    lightningFlash: clamp01(patch.lightningFlash ?? base.lightningFlash),
    avatarCutout: patch.avatarCutout === undefined ? base.avatarCutout : patch.avatarCutout,
    iceCover: clamp01(patch.iceCover ?? base.iceCover),
    riverIceCover: clamp01(patch.riverIceCover ?? base.riverIceCover),
    seaIceCover: clamp01(patch.seaIceCover ?? base.seaIceCover),
    iceThickness: Math.max(0, patch.iceThickness ?? base.iceThickness),
    windSpeed: Math.max(0, windSpeed),
    windDirectionDeg,
    windVec,
    swellHeight: Math.max(0, patch.swellHeight ?? base.swellHeight),
    rainIntensity: clamp01(patch.rainIntensity ?? base.rainIntensity),
    cloudCover: clamp01(patch.cloudCover ?? base.cloudCover),
    syncEngineLighting: patch.syncEngineLighting ?? base.syncEngineLighting,
  };
}

/**
 * Packs the 160-byte `EndureEnvironmentUniform` (40 floats, 10 `vec4f`) matching
 * `endure-common.wgsl` byte for byte.
 */
export function writeEndureEnvironmentUniform(
  out: Float32Array,
  env: ResolvedEndureEnvironment,
  frame: {
    readonly timeSec: number;
    readonly highlightSeed: number;
    readonly lightningFlashOverride: number;
    readonly cameraDistScale: number;
    readonly viewportAspect: number;
  },
): void {
  if (out.length < 40) {
    throw new RangeError(`EndureEnvironmentUniform staging buffer needs at least 40 floats, got ${out.length}`);
  }
  const flash = Math.max(env.lightningFlash, frame.lightningFlashOverride);

  // vec4f 0: sunDirAndNight
  out[0] = env.sunDirection[0];
  out[1] = env.sunDirection[1];
  out[2] = env.sunDirection[2];
  out[3] = env.night;

  // vec4f 1: sunColorAndDusk
  out[4] = env.sunColor[0] * env.sunIntensity;
  out[5] = env.sunColor[1] * env.sunIntensity;
  out[6] = env.sunColor[2] * env.sunIntensity;
  out[7] = env.dusk;

  // vec4f 2: ambientColorAndHour
  out[8] = env.ambientColor[0] * env.ambientIntensity;
  out[9] = env.ambientColor[1] * env.ambientIntensity;
  out[10] = env.ambientColor[2] * env.ambientIntensity;
  out[11] = env.localHour;

  // vec4f 3: fogColorAndNear
  out[12] = env.fogColor[0];
  out[13] = env.fogColor[1];
  out[14] = env.fogColor[2];
  out[15] = env.fogNearMeters;

  // vec4f 4: fogParams (fogFar, snowDepth, wetness, timeSec)
  out[16] = env.fogFarMeters;
  out[17] = env.snowDepth;
  out[18] = env.wetness;
  out[19] = frame.timeSec;

  // vec4f 5: fxParams (bloomStrength, ssaoStrength, lightningFlash, highlightSeed)
  out[20] = env.bloomStrength;
  out[21] = env.ssaoStrength;
  out[22] = flash;
  out[23] = frame.highlightSeed;

  // vec4f 6: avatarCutout
  if (env.avatarCutout !== null && env.avatarCutout.radiusPx > 0) {
    out[24] = env.avatarCutout.screenX;
    out[25] = env.avatarCutout.screenY;
    out[26] = env.avatarCutout.ndcDepth;
    out[27] = env.avatarCutout.radiusPx;
  } else {
    out[24] = 0;
    out[25] = 0;
    out[26] = 0;
    out[27] = 0;
  }

  // vec4f 7: waterParams0 (iceCover, riverIceCover, seaIceCover, iceThickness)
  out[28] = env.iceCover;
  out[29] = env.riverIceCover;
  out[30] = env.seaIceCover;
  out[31] = env.iceThickness;

  // vec4f 8: waterParams1 (windSpeed, swellHeight, rainIntensity, cloudCover)
  out[32] = env.windSpeed;
  out[33] = env.swellHeight;
  out[34] = env.rainIntensity;
  out[35] = env.cloudCover;

  // vec4f 9: windVecAndPad (windVec.xy, cameraDistScale, viewportAspect)
  out[36] = env.windVec[0];
  out[37] = env.windVec[1];
  out[38] = frame.cameraDistScale;
  out[39] = frame.viewportAspect;
}

/**
 * Applies Endure environment sun direction, sky/horizon, fog/haze, and starfield
 * brightness onto `ImmersiveMapSettings` using strictly live-applied scene fields
 * (never triggers tile re-parse or renderer recreation).
 */
export function applyEndureEnvironmentToSettings(settings: ImmersiveMapSettings, env: ResolvedEndureEnvironment): ImmersiveMapSettings {
  const night = env.night;
  const dusk = env.dusk;
  const derivedSky: [number, number, number] = env.skyColor
    ? [env.skyColor[0], env.skyColor[1], env.skyColor[2]]
    : lerpRgb(lerpRgb([0.18, 0.42, 0.78], [0.14, 0.19, 0.38], dusk), [0.015, 0.025, 0.065], night);
  const derivedHorizon: [number, number, number] = env.horizonColor
    ? [env.horizonColor[0], env.horizonColor[1], env.horizonColor[2]]
    : lerpRgb(lerpRgb([0.68, 0.8, 0.92], [0.95, 0.52, 0.28], dusk), [0.06, 0.09, 0.16], night);
  const fogColor: [number, number, number] = [env.fogColor[0], env.fogColor[1], env.fogColor[2]];
  // Ensure Z component of directional shadow light stays strictly positive so shadow maps remain valid even near dusk.
  const sunZ = Math.max(env.sunDirection[2], 0.12);
  const sunLen = Math.hypot(env.sunDirection[0], env.sunDirection[1], sunZ) || 1;
  const lightDir: [number, number, number] = [env.sunDirection[0] / sunLen, env.sunDirection[1] / sunLen, sunZ / sunLen];

  const starBoost = 0.2 + 0.8 * night;
  const starfield = settings.scene.starfield;

  return settings
    .sceneLight({ direction: lightDir })
    .fogSettings({ isEnabled: true, skyColor: derivedSky, horizonColor: derivedHorizon })
    .groundFog({ color: fogColor })
    .sceneSettings({
      starfield: {
        ...starfield,
        brightnessMin: Math.min(1, Math.max(0.05, 0.2 * starBoost)),
        brightnessMax: Math.min(1, Math.max(0.1, 1.0 * starBoost)),
      },
    });
}

function clamp01(v: number): number {
  return Math.min(1, Math.max(0, v));
}

function normalizeHour(h: number): number {
  const m = h % 24;
  return m < 0 ? m + 24 : m;
}

function lerpRgb(a: readonly [number, number, number], b: readonly [number, number, number], t: number): [number, number, number] {
  const c = clamp01(t);
  return [a[0] + (b[0] - a[0]) * c, a[1] + (b[1] - a[1]) * c, a[2] + (b[2] - a[2]) * c];
}
