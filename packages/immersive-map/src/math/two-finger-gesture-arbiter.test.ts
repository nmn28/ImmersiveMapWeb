// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { TwoFingerGestureArbiter } from "./two-finger-gesture-arbiter.ts";
import type { Vec2 } from "./vec.ts";

/** Two fingers side by side, 100 pixels apart. */
function sideBySide(): TwoFingerGestureArbiter {
  return new TwoFingerGestureArbiter([150, 100], [250, 100]);
}

function turned(angle: number): [Vec2, Vec2] {
  return [
    [200 - 50 * Math.cos(angle), 100 - 50 * Math.sin(angle)],
    [200 + 50 * Math.cos(angle), 100 + 50 * Math.sin(angle)],
  ];
}

describe("TwoFingerGestureArbiter", () => {
  test("a touch starts undecided, or as a pinch when the fingers are stacked", () => {
    expect(sideBySide().mode).toBe("undecided");
    expect(new TwoFingerGestureArbiter([200, 50], [210, 200]).mode).toBe("zoomRotate");
  });

  test("a vertical drag is a tilt and never zooms or turns after", () => {
    const arbiter = sideBySide();
    arbiter.observe([150, 110], [250, 100]);
    expect(arbiter.mode, "one finger ahead of the other is no turn").toBe("undecided");
    arbiter.observe([150, 110], [250, 110]);
    expect(arbiter.mode).toBe("tilt");
    arbiter.observe([100, 200], [300, 110]);
    expect(arbiter.mode).toBe("tilt");
  });

  test("a horizontal drag is no tilt", () => {
    const arbiter = sideBySide();
    arbiter.observe([160, 101], [260, 101]);
    expect(arbiter.mode).toBe("zoomRotate");
  });

  test("fingers pulling apart are a pinch and never tilt after", () => {
    const arbiter = sideBySide();
    arbiter.observe([147, 101], [252, 101]);
    expect(arbiter.mode).toBe("undecided");
    arbiter.observe([147, 101], [254, 101]);
    expect(arbiter.mode).toBe("zoomRotate");
    arbiter.observe([147, 160], [254, 160]);
    expect(arbiter.mode).toBe("zoomRotate");
  });

  test("one finger pulling away is a pinch", () => {
    const arbiter = sideBySide();
    arbiter.observe([150, 100], [256, 100]);
    expect(arbiter.mode).toBe("zoomRotate");
  });

  test("fingers turning about their middle are a turn", () => {
    const arbiter = sideBySide();
    arbiter.observe(...turned(0.15));
    expect(arbiter.mode, "an arc of 7.5 pixels").toBe("undecided");
    arbiter.observe(...turned(0.2));
    expect(arbiter.mode).toBe("zoomRotate");
  });

  test("one finger pivoting about the other is a turn", () => {
    const arbiter = sideBySide();
    arbiter.observe([150, 100], [250, 85]);
    expect(arbiter.mode).toBe("undecided");
    arbiter.observe([150, 100], [250, 70]);
    expect(arbiter.mode).toBe("zoomRotate");
  });

  test("the fingers may be named in either order", () => {
    const arbiter = sideBySide();
    arbiter.observe([250, 110], [150, 110]);
    expect(arbiter.mode).toBe("tilt");
  });
});
