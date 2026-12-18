// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// Ported from `ShadowsModifierTests`, `CameraControlZoneSettingsTests`,
// `TransparentSpaceSettingsTests` (the settings parts),
// `ExtrusionRiseModifierTests` (BuildingExtrusionToggleTests.swift), the
// modifier parts of `GroundFogTests` and `RasterTileTests`, and the night
// modifier of `NightThemeTests`.

import { describe, expect, test } from "vitest";
import { zoomCurve } from "./zoom-curve.ts";
import { cameraBounds, daySettings, fogSettings, nightSettings } from "../testing/day-settings.ts";

const settings = daySettings;

describe("the shadows modifier", () => {
  test("a value set in place leaves the others", () => {
    const shadows = settings
      .shadows({ strength: 0.4, nearCoverageMeters: { 14: 5000, 18: 400 } })
      .shadows({ farCoverageMeters: 20_000, maxCasterHeightMeters: 120 }).scene.shadows;
    const defaults = settings.scene.shadows;
    expect(shadows.isEnabled).toBe(true);
    expect(shadows.maxCasterHeightMeters).toBe(120);
    expect(shadows.strength).toEqual(zoomCurve(0.4));
    expect(shadows.nearCoverageMeters).toEqual(zoomCurve({ 14: 5000, 18: 400 }));
    expect(shadows.farCoverageMeters).toEqual(zoomCurve(20_000));
    expect(shadows.mapResolution).toBe(defaults.mapResolution);
    expect(shadows.softness).toBe(defaults.softness);
  });

  test("the switch alone still turns them off", () => {
    const shadows = settings.shadows({ isEnabled: false }).scene.shadows;
    expect(shadows.isEnabled).toBe(false);
    expect(shadows.nearCoverageMeters).toEqual(settings.scene.shadows.nearCoverageMeters);
  });

  test("an option left undefined keeps its value", () => {
    const strength: number | undefined = undefined;
    expect(settings.shadows({ strength }).scene.shadows.strength).toEqual(settings.scene.shadows.strength);
  });
});

describe("the camera control zones", () => {
  test("the zones are off in the day's file", () => {
    expect(settings.camera.controlZones).toEqual({ isPitchZoneEnabled: false, isZoomZoneEnabled: false });
  });

  test("the modifier turns both zones on", () => {
    expect(settings.cameraControlZones({ pitch: true, zoom: true }).camera.controlZones).toEqual({
      isPitchZoneEnabled: true,
      isZoomZoneEnabled: true,
    });
  });

  test("the modifier can turn on a single zone", () => {
    expect(settings.cameraControlZones({ zoom: true }).camera.controlZones).toEqual({
      isPitchZoneEnabled: false,
      isZoomZoneEnabled: true,
    });
  });

  test("the modifier turns a zone off again", () => {
    const both = settings.cameraControlZones({ pitch: true, zoom: true });
    expect(both.cameraControlZones({ pitch: false }).camera.controlZones).toEqual({
      isPitchZoneEnabled: false,
      isZoomZoneEnabled: true,
    });
  });

  test("the zoom range modifier leaves the omitted bound alone", () => {
    const camera = settings.zoomRange({ minimum: 3 }).camera;
    expect(camera.minimumZoom).toBe(3);
    expect(camera.maximumZoom).toBe(settings.camera.maximumZoom);
  });

  test("the pitch range modifier leaves the omitted bound alone", () => {
    const camera = settings.pitchRange({ minimum: 0.2 }).camera;
    expect(camera.minimumPitch).toBe(0.2);
    expect(camera.maximumPitch).toBe(settings.camera.maximumPitch);
  });

  test("the bearing limit modifier sets and clears the cap", () => {
    expect(settings.bearingLimit(Math.PI / 2).camera.maximumAbsoluteBearing).toBe(Math.PI / 2);
    expect(settings.bearingLimit(Math.PI / 2).bearingLimit(null).camera.maximumAbsoluteBearing).toBeNull();
  });

  test("the tilt gesture sensitivity modifier writes the setting", () => {
    expect(settings.tiltGestureSensitivity(-3).camera.tiltGestureSensitivity).toBe(-3);
  });

  /** All of these rewrite the camera settings, so a later one must not silently undo an earlier one. */
  test("the camera modifiers do not overwrite each other", () => {
    const camera = settings
      .cameraControlZones({ pitch: false, zoom: true })
      .zoomRange({ minimum: 4, maximum: 17 })
      .pitchRange({ minimum: 0.1, maximum: 1.2 })
      .bearingLimit(Math.PI / 3)
      .tiltGestureSensitivity(2.5).camera;
    expect(camera.minimumZoom).toBe(4);
    expect(camera.maximumZoom).toBe(17);
    expect(camera.minimumPitch).toBe(0.1);
    expect(camera.maximumPitch).toBe(1.2);
    expect(camera.maximumAbsoluteBearing).toBe(Math.PI / 3);
    expect(camera.tiltGestureSensitivity).toBe(2.5);
    expect(camera.controlZones.isZoomZoneEnabled).toBe(true);
    expect(camera.controlZones.isPitchZoneEnabled).toBe(false);
  });

  test("the globe bearing limit takes its two values or a limit", () => {
    expect(settings.globeBearingLimit(Math.PI / 12, 6).camera.globeBearingLimit).toEqual({
      minimumAbsoluteBearing: Math.PI / 12,
      unlockZoom: 6,
    });
    expect(settings.globeBearingLimit(Math.PI / 12, 6).globeBearingLimit(null).camera.globeBearingLimit).toBeNull();
  });

  test("the camera bounds are set whole, and null clears them", () => {
    const moscow = cameraBounds({ southWest: { latitude: 55.57, longitude: 37.36 }, northEast: { latitude: 55.92, longitude: 37.86 } });
    const bounded = settings.cameraBounds(moscow);
    expect(bounded.camera.bounds).toEqual(moscow);
    expect(bounded.cameraBounds(null).camera.bounds).toBeNull();
  });
});

describe("the transparent space", () => {
  test("space is opaque in the day's file", () => {
    expect(settings.scene.space.isTransparent).toBe(false);
  });

  test("the modifier sets the flag", () => {
    expect(settings.transparentSpace(true).scene.space.isTransparent).toBe(true);
    expect(settings.transparentSpace(false).scene.space.isTransparent).toBe(false);
  });
});

describe("the extrusion's rise", () => {
  test("the modifier leaves the other values as configured", () => {
    const extrusion = settings.buildingExtrusion({ buildingsMinimumZoom: 16, riseSeconds: 1 }).buildingExtrusion({ riseSeconds: 0.25 }).scene
      .extrusion;
    expect(extrusion.buildingsMinimumZoom).toBe(16);
    expect(extrusion.riseSeconds).toBe(0.25);
  });

  test("the rise is held to zero and up", () => {
    expect(settings.buildingExtrusion({ riseSeconds: -1 }).scene.extrusion.riseSeconds).toBe(0);
    expect(settings.buildingExtrusion({ riseSeconds: 0 }).scene.extrusion.buildingsMinimumZoom).toBe(settings.scene.extrusion.buildingsMinimumZoom);
  });
});

describe("the ground fog modifiers", () => {
  test("the modifier leaves the other values as configured", () => {
    const changed = settings.groundFog({ densityPerKilometer: 1.2 });
    expect(changed.scene.groundFog.isEnabled).toBe(true);
    expect(changed.scene.groundFog.densityPerKilometer).toEqual(zoomCurve(1.2));
    expect(changed.scene.groundFog.heightMeters).toEqual(settings.scene.groundFog.heightMeters);
    expect(changed.scene.groundFog.startDistanceMeters).toEqual(settings.scene.groundFog.startDistanceMeters);
    expect(changed.groundFog({ isEnabled: false }).scene.groundFog.isEnabled).toBe(false);
  });

  test("the buildings sink into the fog in the day's file", () => {
    expect(settings.scene.groundFog.veilsBuildings).toBe(true);
    expect(settings.groundFog({ veilsBuildings: false }).scene.groundFog.veilsBuildings).toBe(false);
    expect(settings.groundFog({ veilsBuildings: false }).groundFog({ densityPerKilometer: 2 }).scene.groundFog.veilsBuildings).toBe(false);
  });

  test("the colour is the horizon's in the day's file and the fog's own when given", () => {
    expect(settings.scene.groundFog.color).toBeNull();
    expect(settings.groundFog({ color: [0.9, 0.8, 0.7] }).scene.groundFog.color).toEqual([0.9, 0.8, 0.7]);
  });

  test("the mountain air starts from the one set so far, or from the plain's", () => {
    const tuned = settings.mountainGroundFog({ baseAltitudeMeters: 900 });
    expect(tuned.scene.mountainGroundFog?.baseAltitudeMeters).toBe(900);
    expect(tuned.scene.mountainGroundFog?.heightMeters).toEqual(settings.scene.mountainGroundFog?.heightMeters);
    const fromPlain = settings.mountainGroundFog(null).mountainGroundFog({ heightsFromSeaLevel: false });
    expect(fromPlain.scene.mountainGroundFog).toEqual({ ...settings.scene.groundFog, heightsFromSeaLevel: false });
  });
});

describe("the raster tiles' modifier", () => {
  test("the modifier leaves the other values as configured", () => {
    const changed = settings.tileRasterization({ mipLevelBias: 0.5 });
    expect(changed.tiles.rasterization.mipLevelBias).toBe(0.5);
    expect(changed.tiles.rasterization.maximumAnisotropy).toBe(settings.tiles.rasterization.maximumAnisotropy);
  });
});

describe("the night", () => {
  /** The night's file is the day's in everything but the palette and the air. */
  test("the night's file differs from the day's in the palette and the air", () => {
    const night = nightSettings;
    expect(night.data.mapStyle).not.toEqual(daySettings.data.mapStyle);
    expect(night.scene.fog).toEqual(fogSettings({ skyColor: [0.03, 0.05, 0.11], horizonColor: [0.09, 0.12, 0.22] }));
    expect(night.scene.groundFog.color).toBeNull();
    expect(night.data.mapStyle.theme.layers.trees.palette.trunkColor).toEqual([0.14, 0.12, 0.11]);
    const rest = night.edit((draft) => {
      draft.mapStyle = structuredClone(settings.data.mapStyle) as typeof draft.mapStyle;
      draft.scene.fog = structuredClone(settings.data.scene.fog) as typeof draft.scene.fog;
    });
    expect(rest.equals(settings), "and nothing else").toBe(true);
  });

  test("the trees' modifier keeps the count at zero and up", () => {
    expect(settings.trees({ maximumPerTile: -4 }).scene.trees.maximumPerTile).toBe(0);
    expect(settings.trees({ isEnabled: false }).scene.trees.minimumZoom).toBe(14);
  });
});
