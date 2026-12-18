// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/** `value` held to `lower...upper`. */
export function clamp(value: number, lower: number, upper: number): number {
  return Math.min(Math.max(value, lower), upper);
}

/**
 * A share of the way, `0...1`, eased to start and arrive at rest: the
 * smoothstep every fade and ramp of the map runs by. A share outside the
 * range is held at its ends.
 */
export function smooth(share: number): number {
  const t = clamp(share, 0, 1);
  return t * t * (3 - 2 * t);
}

/** How far `x` is from `edge0` to `edge1`, eased (`smooth`). */
export function smoothstep(edge0: number, edge1: number, x: number): number {
  return smooth((x - edge0) / (edge1 - edge0));
}
