// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// For the tests: the settings of the day's style file, and its groups with
// a few values changed. The engine holds no value of a setting, so a test
// that needs settings takes a file's, the day's, as a map does.

import type { AttributionSettings } from "../configuration/attribution-settings.ts";
import { CameraBoundsEdgeBehavior, PullCurve } from "../configuration/camera-settings.ts";
import type { CameraBounds, CameraSettings, GlobeUprightPull } from "../configuration/camera-settings.ts";
import { deepFreeze, mergeOptions } from "../configuration/deep.ts";
import type { Options } from "../configuration/deep.ts";
import { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import type { AtmosphereOptions, GlobeLightOptions, ShadowOptions } from "../configuration/immersive-map-settings.ts";
import { withBuildingTilesOptions } from "../configuration/building-tiles-settings.ts";
import type { BuildingTilesSettings } from "../configuration/building-tiles-settings.ts";
import { withModelArchiveOptions } from "../configuration/model-archive-settings.ts";
import type { ModelArchiveSettings } from "../configuration/model-archive-settings.ts";
import type { PresentationSettings } from "../configuration/presentation-settings.ts";
import { atmosphereCurveFields, globeLightCurveFields, groundFogCurveFields, shadowCurveFields } from "../configuration/scene-settings.ts";
import type {
  AtmosphereSettings,
  FogSettings,
  GlobeLightSettings,
  GroundFogCurveField,
  GroundFogSettings,
  ShadowSettings,
  StarfieldSettings,
} from "../configuration/scene-settings.ts";
import type { CoverageSettings, GroundReliefSettings } from "../configuration/tile-settings.ts";
import type { DebugSettings, PostProcessingSettings, RenderLoopSettings } from "../configuration/view-settings.ts";
import { zoomCurve } from "../configuration/zoom-curve.ts";
import type { RgbaCurve, ZoomCurveInput } from "../configuration/zoom-curve.ts";
import type { GeoCoordinate } from "../geo/geo-coordinate.ts";
import type { ClosedRange } from "../math/closed-range.ts";
import type { Rgb, Rgba } from "../configuration/color.ts";
import type { ImmersiveMapHillshade, LabelAppearance, LabelFontWeight } from "../style/theme.ts";
import { dayStyleFile } from "../style-file/presets/day.ts";
import { nightStyleFile } from "../style-file/presets/night.ts";

/** The settings of the day's style file. */
export const daySettings: ImmersiveMapSettings = ImmersiveMapSettings.fromStyleFile(dayStyleFile);

/** The settings of the night's style file. */
export const nightSettings: ImmersiveMapSettings = ImmersiveMapSettings.fromStyleFile(nightStyleFile);

const day = daySettings.data;

/** The day's camera with the values given. */
export function cameraSettings(options: Options<CameraSettings> = {}): CameraSettings {
  return deepFreeze(mergeOptions(day.camera, options));
}

/** The day's presentation with the values given. */
export function presentationSettings(options: Options<PresentationSettings> = {}): PresentationSettings {
  return deepFreeze(mergeOptions(day.presentation, options));
}

/** The day's render loop with the values given. */
export function renderLoopSettings(options: Options<RenderLoopSettings> = {}): RenderLoopSettings {
  return deepFreeze(mergeOptions(day.renderLoop, options));
}

/** The day's debug settings with the values given. */
export function debugSettings(options: Options<DebugSettings> = {}): DebugSettings {
  return deepFreeze(mergeOptions(day.debug, options));
}

/** The day's post-processing with the values given. */
export function postProcessingSettings(options: Options<PostProcessingSettings> = {}): PostProcessingSettings {
  return deepFreeze(mergeOptions(day.postProcessing, options));
}

/** The day's attribution with the values given. */
export function attributionSettings(options: Options<AttributionSettings> = {}): AttributionSettings {
  return deepFreeze(mergeOptions(day.attribution, options));
}

/** The day's coverage with the values given. */
export function coverageSettings(options: Options<CoverageSettings> = {}): CoverageSettings {
  return deepFreeze(mergeOptions(day.tiles.coverage, options));
}

/** The day's ground relief with the values given. */
export function groundReliefSettings(options: Options<GroundReliefSettings> = {}): GroundReliefSettings {
  return deepFreeze(mergeOptions(day.tiles.groundRelief, options));
}

/** The day's starfield with the values given. */
export function starfieldSettings(options: Options<StarfieldSettings> = {}): StarfieldSettings {
  return deepFreeze(mergeOptions(day.scene.starfield, options));
}

/** The day's shadows with the values given. */
export function shadowSettings(options: ShadowOptions = {}): ShadowSettings {
  return deepFreeze(mergeOptions(day.scene.shadows, options, shadowCurveFields));
}

/** The day's atmosphere with the values given. */
export function atmosphereSettings(options: AtmosphereOptions = {}): AtmosphereSettings {
  return deepFreeze(mergeOptions(day.scene.atmosphere, options, atmosphereCurveFields));
}

/** The day's sky with the values given. */
export function fogSettings(options: Options<FogSettings> = {}): FogSettings {
  return deepFreeze(mergeOptions(day.scene.fog, options));
}

/** The day's ground fog with the values given. */
export function groundFogSettings(options: Options<GroundFogSettings, GroundFogCurveField> = {}): GroundFogSettings {
  return deepFreeze(mergeOptions(day.scene.groundFog, options, groundFogCurveFields));
}

/** The day's globe light with the values given. */
export function globeLightSettings(options: GlobeLightOptions = {}): GlobeLightSettings {
  return deepFreeze(mergeOptions(day.scene.globeLight, options, globeLightCurveFields));
}

/** The day's model archive with the values given. */
export function modelArchiveSettings(options: Options<ModelArchiveSettings, "depthBias"> = {}): ModelArchiveSettings {
  return withModelArchiveOptions(day.modelArchive, options);
}

/** The day's building tiles with the values given. */
export function buildingTilesSettings(options: Options<BuildingTilesSettings> = {}): BuildingTilesSettings {
  return withBuildingTilesOptions(day.buildingTiles, options);
}

/** An upright pull over zooms 3 to 6 with a half-life of 0.2 s, with the values given. The day's file has none. */
export function globeUprightPull(options: Options<GlobeUprightPull> = {}): GlobeUprightPull {
  const pull: GlobeUprightPull = { zoomRange: { lowerBound: 3, upperBound: 6 }, halfLife: 0.2 };
  return deepFreeze(mergeOptions(pull, options));
}

/** Camera bounds of the corners given: the pull over zooms 1 to 2, ease-in-out, an elastic edge, where the test states none. */
export function cameraBounds(options: {
  readonly southWest: GeoCoordinate;
  readonly northEast: GeoCoordinate;
  readonly pullZoomRange?: ClosedRange | undefined;
  readonly pullCurve?: PullCurve | undefined;
  readonly edgeBehavior?: CameraBoundsEdgeBehavior | undefined;
}): CameraBounds {
  return deepFreeze({
    southWest: options.southWest,
    northEast: options.northEast,
    pullZoomRange: options.pullZoomRange ?? { lowerBound: 1, upperBound: 2 },
    pullCurve: options.pullCurve ?? PullCurve.easeInOut,
    edgeBehavior: options.edgeBehavior ?? elasticEdge(),
  });
}

/** An elastic edge of the values given: 200 points of stretch, a 0.35 s half-life and a progression of 2 where the test states none. */
export function elasticEdge(
  options: { readonly maximumStretch?: number | undefined; readonly pullHalfLife?: number | undefined; readonly pullProgression?: number | undefined } = {},
): CameraBoundsEdgeBehavior {
  return CameraBoundsEdgeBehavior.elastic({
    maximumStretch: options.maximumStretch ?? 200,
    pullHalfLife: options.pullHalfLife ?? 0.35,
    pullProgression: options.pullProgression ?? 2,
  });
}

/** A label appearance of the values given: plain letters, opaque, a hard halo, where the test states none. */
export function labelAppearance(options: {
  readonly fillColor: Rgb;
  readonly strokeColor: Rgb;
  readonly haloEm: number;
  readonly sizePoints: number;
  readonly weight: LabelFontWeight;
  readonly uppercased?: boolean | undefined;
  readonly emboldenPoints?: number | undefined;
  readonly letterSpacingEm?: number | undefined;
  readonly opacity?: number | undefined;
  readonly haloSoftness?: number | undefined;
}): LabelAppearance {
  return deepFreeze({
    fillColor: options.fillColor,
    strokeColor: options.strokeColor,
    haloEm: options.haloEm,
    sizePoints: options.sizePoints,
    weight: options.weight,
    uppercased: options.uppercased ?? false,
    emboldenPoints: options.emboldenPoints ?? 0.375,
    letterSpacingEm: options.letterSpacingEm ?? 0,
    opacity: options.opacity ?? 1,
    haloSoftness: options.haloSoftness ?? 0,
  });
}

/** The day's hillshade with the values given. */
export function hillshade(
  options: {
    readonly intensity?: ZoomCurveInput | undefined;
    readonly shadowColor?: RgbaCurve | undefined;
    readonly highlightColor?: RgbaCurve | undefined;
    readonly fadeStartMeters?: ZoomCurveInput | undefined;
    readonly fadeEndMeters?: ZoomCurveInput | undefined;
  } = {},
): ImmersiveMapHillshade {
  const shade = day.mapStyle.theme.hillshade;
  return deepFreeze({
    intensity: options.intensity === undefined ? shade.intensity : zoomCurve(options.intensity),
    shadowColor: options.shadowColor ?? shade.shadowColor,
    highlightColor: options.highlightColor ?? shade.highlightColor,
    fadeStartMeters: options.fadeStartMeters === undefined ? shade.fadeStartMeters : zoomCurve(options.fadeStartMeters),
    fadeEndMeters: options.fadeEndMeters === undefined ? shade.fadeEndMeters : zoomCurve(options.fadeEndMeters),
  });
}

/** The day's hillshade drawn at no intensity. */
export const noHillshade: ImmersiveMapHillshade = hillshade({ intensity: 0 });
