// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// Ported from `StarfieldTransitionFadeTests.testSpaceClearColorBlendsIntoTheMapColorOverTheAirHandover`.

import { describe, expect, test } from "vitest";
import { colorCurveValue } from "../configuration/zoom-curve.ts";
import { themeBaseColors } from "../style/theme.ts";
import { frameClearColor } from "./frame-clear-color.ts";
import { daySettings } from "../testing/day-settings.ts";

describe("frameClearColor", () => {
  const settings = daySettings;
  const presentation = settings.presentation;
  const space = settings.scene.space;
  const clear = colorCurveValue(space.clearColor, 3);
  const map = themeBaseColors(daySettings.data.mapStyle.theme, 3).map;

  test("space up to the air handover, the map's colour from its end on, blended between", () => {
    for (const transition of [0, 0.5, presentation.airHandoverStart]) {
      const color = frameClearColor(transition, presentation, space, 3, map);
      expect(color.r).toBeCloseTo(clear[0], 9);
      expect(color.g).toBeCloseTo(clear[1], 9);
      expect(color.b).toBeCloseTo(clear[2], 9);
    }
    const midway = frameClearColor((presentation.airHandoverStart + presentation.airHandoverEnd) / 2, presentation, space, 3, map);
    expect(midway.r).toBeCloseTo((clear[0] + map[0]) / 2, 6);
    expect(midway.g).toBeCloseTo((clear[1] + map[1]) / 2, 6);
    expect(midway.b).toBeCloseTo((clear[2] + map[2]) / 2, 6);
    for (const transition of [presentation.airHandoverEnd, 0.95, 0.999, 1]) {
      const color = frameClearColor(transition, presentation, space, 3, map);
      expect(color.r).toBeCloseTo(map[0], 9);
      expect(color.g).toBeCloseTo(map[1], 9);
      expect(color.b).toBeCloseTo(map[2], 9);
    }
  });

  test("transparent space clears to nothing and reaches the map's colour premultiplied", () => {
    const transparent = { ...space, isTransparent: true };
    expect(frameClearColor(0, presentation, transparent, 3, map)).toEqual({ r: 0, g: 0, b: 0, a: 0 });
    const translucent = [0.5, 0.25, 1, 0.5] as const;
    const flat = frameClearColor(1, presentation, transparent, 3, translucent);
    expect(flat.r).toBeCloseTo(0.25, 9);
    expect(flat.g).toBeCloseTo(0.125, 9);
    expect(flat.b).toBeCloseTo(0.5, 9);
    expect(flat.a).toBeCloseTo(0.5, 9);
  });

  test("the space follows the zoom", () => {
    const byZoom = { ...space, clearColor: { 1: [0, 0, 0, 1], 3: [1, 0, 0, 1] } as const };
    expect(frameClearColor(0, presentation, byZoom, 1, map).r).toBe(0);
    expect(frameClearColor(0, presentation, byZoom, 2, map).r).toBeCloseTo(0.5, 6);
    expect(frameClearColor(0, presentation, byZoom, 4, map).r).toBe(1);
  });
});
