// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { describe, expect, test } from "vitest";
import { applyTheme, protomapsBasemapMapStyle, type ProtomapsBasemapMapStyle, themesPrepareAlike } from "../../style/theme.ts";
import { stylesPrepareAlike, tilePaletteOf } from "./tile-palette.ts";
import { takeColors, writePaletteRgb } from "./tile-palette-layout.ts";
import { daySettings, nightSettings } from "../../testing/day-settings.ts";

/** The style and the theme of the night the engine ships, a style file (`nightStyleFile`). */
const nightMapStyle = nightSettings.data.mapStyle;
const nightTheme = nightMapStyle.theme;

const resolved = (mapStyle: ProtomapsBasemapMapStyle, zoom = 12): number[] => {
  const palette = tilePaletteOf(mapStyle);
  try {
    return [...palette.resolve(zoom)];
  } finally {
    palette.free();
  }
};

describe("the frame's palette", () => {
  test("a theme of the app's own is the file's palette in its colours", () => {
    const sameAsDay = protomapsBasemapMapStyle(applyTheme(daySettings.data.mapStyle.theme, () => undefined));
    expect(resolved(sameAsDay)).toEqual(resolved(daySettings.data.mapStyle));
    const recoloured = protomapsBasemapMapStyle(
      applyTheme(daySettings.data.mapStyle.theme, (draft) => {
        draft.layers.water = [0.12, 0.34, 0.56, 1];
      }),
    );
    const day = resolved(daySettings.data.mapStyle);
    const theirs = resolved(recoloured);
    expect(theirs).not.toEqual(day);
    expect(theirs.length).toBe(day.length);
    expect(theirs).toEqual(expect.arrayContaining([Math.fround(0.12), Math.fround(0.34), Math.fround(0.56), 1]));
  });

  test("the engine's colours come first: transparent, then the debug border's red", () => {
    const day = resolved(daySettings.data.mapStyle);
    expect(day.slice(0, 8)).toEqual([0, 0, 0, 0, 1, 0, 0, 1]);
  });

  test("a colour follows the stops its theme states, on whatever surface", () => {
    expect(resolved(nightMapStyle, 3), "the day's over a country view").not.toEqual(resolved(nightMapStyle, 12));
    const stepped = protomapsBasemapMapStyle(
      applyTheme(daySettings.data.mapStyle.theme, (draft) => {
        draft.labels.city.fillColor = { 0: [0, 0, 0], 5: [1, 1, 1], 7: [0.5, 0, 0.5], interpolation: "step" };
      }),
    );
    const day = resolved(daySettings.data.mapStyle, 12);
    const at = resolved(stepped, 12).findIndex((value, index) => value !== day[index]);
    const place = Math.floor(at / 4) * 4;
    expect([4.9, 5, 6.9, 7].map((zoom) => resolved(stepped, zoom).slice(place, place + 3))).toEqual([[0, 0, 0], [1, 1, 1], [1, 1, 1], [0.5, 0, 0.5]]);
  });

  test("a value the palette does not read leaves the palette as it is", () => {
    const shaded = protomapsBasemapMapStyle(applyTheme(nightTheme, (draft) => void (draft.hillshade.intensity = { 0: 0.123 })));
    expect(resolved(shaded, 3)).toEqual(resolved(nightMapStyle, 3));
  });

  test("a label's and a sign's colour is a colour of the palette", () => {
    const day = resolved(daySettings.data.mapStyle);
    const recoloured = resolved(
      protomapsBasemapMapStyle(
        applyTheme(daySettings.data.mapStyle.theme, (draft) => {
          draft.labels.city.fillColor = [0.9, 0.1, 0.2];
          draft.labels.addressFillColor = [0.3, 0.6, 0.9];
        }),
      ),
    );
    const changed = day.flatMap((value, index) => (value === recoloured[index] ? [] : [Math.floor(index / 4)]));
    expect([...new Set(changed)].length, "the city's fill and the house numbers'").toBe(2);
    const rgb = new Float32Array(3);
    writePaletteRgb(rgb, 0, new Float32Array(recoloured), changed[0]!);
    expect([...rgb]).toEqual([0.9, 0.1, 0.2].map(Math.fround));
    writePaletteRgb(rgb, 0, new Float32Array(recoloured), 100000);
    expect([...rgb], "a place the palette does not have is black").toEqual([0, 0, 0]);
  });
});

describe("stylesPrepareAlike", () => {
  test("the night draws from the day's tiles: it is colours alone", () => {
    expect(themesPrepareAlike(daySettings.data.mapStyle.theme, nightTheme)).toBe(true);
    expect(stylesPrepareAlike(daySettings.data.mapStyle.theme, nightTheme)).toBe(true);
  });

  test("a recolour keeps the tiles, and a change of what they are prepared by does not", () => {
    const recoloured = applyTheme(daySettings.data.mapStyle.theme, (draft) => {
      draft.labels.town.fillColor = [0.5, 0.1, 0.1];
      draft.labels.poiCategories.food = [0.1, 0.5, 0.1];
      draft.labels.city.fillColor = { 3: [0, 0, 0], 9: [1, 0, 0] };
      const sign = draft.routeShields.rules.find((rule) => rule.appearance !== null)?.appearance;
      if (sign) sign.fillColor = [0.1, 0.1, 0.5];
    });
    expect(themesPrepareAlike(daySettings.data.mapStyle.theme, recoloured)).toBe(true);
    expect(stylesPrepareAlike(daySettings.data.mapStyle.theme, recoloured)).toBe(true);
    const resized = applyTheme(daySettings.data.mapStyle.theme, (draft) => void (draft.labels.town.sizePoints += 1));
    expect(stylesPrepareAlike(daySettings.data.mapStyle.theme, resized)).toBe(false);
    // A colour made translucent changes which fills are opaque: the palette's layout.
    const translucent = applyTheme(daySettings.data.mapStyle.theme, (draft) => void (draft.layers.water = [0.6, 0.8, 0.9, 0.5]));
    expect(stylesPrepareAlike(daySettings.data.mapStyle.theme, translucent)).toBe(false);
    const veiled = applyTheme(daySettings.data.mapStyle.theme, (draft) => void (draft.layers.water = { 3: [0.6, 0.8, 0.9, 0.5], 9: [0.6, 0.8, 0.9, 1] }));
    expect(stylesPrepareAlike(daySettings.data.mapStyle.theme, veiled), "translucent at one zoom is translucent").toBe(false);
    const banded = applyTheme(daySettings.data.mapStyle.theme, (draft) => {
      const sign = draft.routeShields.rules.find((rule) => rule.appearance !== null && rule.appearance.headerColor === null)?.appearance;
      if (sign) sign.headerColor = [1, 0, 0];
    });
    expect(stylesPrepareAlike(daySettings.data.mapStyle.theme, banded), "a band is the sign's shape").toBe(false);
  });
});

describe("takeColors", () => {
  test("a frame that changes no colour says so, and a palette past the buffer's colours is cut to them", () => {
    const target = new Float32Array(8);
    expect(takeColors(target, new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 1, 1, 1, 1]))).toBe(true);
    expect([...target]).toEqual([1, 0, 0, 1, 0, 1, 0, 1]);
    expect(takeColors(target, new Float32Array([1, 0, 0, 1, 0, 1, 0, 1]))).toBe(false);
  });
});
