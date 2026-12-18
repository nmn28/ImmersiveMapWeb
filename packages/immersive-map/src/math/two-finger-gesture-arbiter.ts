// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { TwoFingerTiltGestureMath } from "./two-finger-tilt-gesture-math.ts";
import type { Vec2 } from "./vec.ts";

/** What two fingers on the map mean: not yet known, a pinch or a turn, or a tilt. */
export type TwoFingerGestureMode = "undecided" | "zoomRotate" | "tilt";

/** How far, in CSS pixels, the fingers' spread must change to make a pinch. */
const pinchSlop = 6;
/** How far, in CSS pixels, a finger must travel about the fingers' middle to make a turn. */
const rotationArcSlop = 8;

/**
 * Gives two fingers on the map one meaning at a time, as the Swift
 * engine's `TwoFingerGestureArbiter` does. A pinch and a turn zoom and
 * rotate the map and never tilt it. Two fingers side by side dragged up or
 * down tilt it and never zoom or turn it. The touch starts undecided, and
 * while it is undecided none of the three moves the camera. It is settled by
 * where the fingers are against where they came down, and stays settled
 * until they lift:
 *
 * - a pinch: the spread changed by `pinchSlop` and by no less than the
 *   fingers' middle moved;
 * - a turn: a finger's arc about the middle reached `rotationArcSlop` while
 *   the middle moved less than twice that;
 * - a drag: the middle moved `TwoFingerTiltGestureMath.activationDistance`
 *   and at least twice a finger's arc, a tilt if mostly vertically and a
 *   pinch or a turn otherwise.
 *
 * The totals, not the steps, decide, because the browser reports the two
 * fingers one after the other: a side-by-side drag looks like a turn for the
 * moment one finger has moved and the other has not.
 */
export class TwoFingerGestureArbiter {
  static readonly pinchSlop = pinchSlop;
  static readonly rotationArcSlop = rotationArcSlop;

  private currentMode: TwoFingerGestureMode;

  /** Fingers stacked closer to vertically than horizontally never tilt, so they are a pinch or a turn from the start. */
  constructor(
    private readonly startFirst: Vec2,
    private readonly startSecond: Vec2,
  ) {
    this.currentMode = TwoFingerTiltGestureMath.touchLayoutAllowsTilt(startFirst, startSecond) ? "undecided" : "zoomRotate";
  }

  get mode(): TwoFingerGestureMode {
    return this.currentMode;
  }

  /** The fingers are here now. Which finger is which does not matter. */
  observe(first: Vec2, second: Vec2): void {
    if (this.currentMode !== "undecided") {
      return;
    }
    const startSpread = distance(this.startFirst, this.startSecond);
    const spreadChange = Math.abs(distance(first, second) - startSpread);
    const rotationArc = (lineTurn(this.startFirst, this.startSecond, first, second) * startSpread) / 2;
    const translation: Vec2 = [
      (first[0] + second[0] - this.startFirst[0] - this.startSecond[0]) / 2,
      (first[1] + second[1] - this.startFirst[1] - this.startSecond[1]) / 2,
    ];
    const travel = Math.abs(translation[0]) + Math.abs(translation[1]);
    if (spreadChange >= pinchSlop && spreadChange >= travel) {
      this.currentMode = "zoomRotate";
    } else if (rotationArc >= rotationArcSlop && travel < 2 * rotationArc) {
      this.currentMode = "zoomRotate";
    } else if (travel >= 2 * rotationArc) {
      switch (TwoFingerTiltGestureMath.intent(translation)) {
        case "undecided":
          break;
        case "tilt":
          this.currentMode = "tilt";
          break;
        case "other":
          this.currentMode = "zoomRotate";
          break;
      }
    }
  }
}

function distance(a: Vec2, b: Vec2): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
}

/** How far the line through the fingers turned, in radians from 0 to a quarter turn: a line has no direction. */
function lineTurn(startFirst: Vec2, startSecond: Vec2, first: Vec2, second: Vec2): number {
  const start = Math.atan2(startSecond[1] - startFirst[1], startSecond[0] - startFirst[0]);
  const end = Math.atan2(second[1] - first[1], second[0] - first[0]);
  const turn = end - start;
  const wrapped = Math.abs(turn - Math.PI * Math.round(turn / Math.PI));
  return Number.isFinite(wrapped) ? wrapped : 0;
}
