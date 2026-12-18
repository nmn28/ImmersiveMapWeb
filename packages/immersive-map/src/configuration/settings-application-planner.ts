// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { type ProtomapsBasemapTheme, themesPrepareAlike } from "../style/theme.ts";
import { deepEqual } from "./deep.ts";
import { ImmersiveMapSettings } from "./immersive-map-settings.ts";
import type { ImmersiveMapSettingsData } from "./immersive-map-settings.ts";
import { resolvedMaximumZoomLevel } from "./tile-settings.ts";
import { tileParseOptionsConfig } from "../tile/loading/tile-parser-config.ts";

/** The part of the settings a change touches. */
export type ImmersiveMapSettingsChangeDomain =
  | "renderLoop"
  | "camera"
  | "presentation"
  | "tiles"
  | "labels"
  | "scene"
  | "style"
  | "pins"
  | "attribution"
  | "postProcessing"
  | "debug"
  | "controls"
  | "modelArchive"
  | "tileGrid"
  | "buildingTiles";

/** Every change domain, in the order declared. */
export const settingsChangeDomains: readonly ImmersiveMapSettingsChangeDomain[] = Object.freeze([
  "renderLoop",
  "camera",
  "presentation",
  "tiles",
  "labels",
  "scene",
  "style",
  "pins",
  "attribution",
  "postProcessing",
  "debug",
  "controls",
  "modelArchive",
  "tileGrid",
  "buildingTiles",
]);

/**
 * What applying a change takes: `liveApply` on the next frame, or the
 * heavier steps, the caches thrown away, the prepared tiles prepared again,
 * the GPU resources built again, the renderer recreated.
 */
export type ImmersiveMapSettingsApplyAction =
  | "liveApply"
  | "invalidateCaches"
  | "rebuildPreparedData"
  | "rebuildGPUResources"
  | "recreateRenderer";

/** Every apply action, in the order declared. */
export const settingsApplyActions: readonly ImmersiveMapSettingsApplyAction[] = Object.freeze([
  "liveApply",
  "invalidateCaches",
  "rebuildPreparedData",
  "rebuildGPUResources",
  "recreateRenderer",
]);

/** How a settings change is applied: the domains it touched and the actions it takes. */
export interface ImmersiveMapSettingsApplicationPlan {
  readonly changedDomains: ReadonlySet<ImmersiveMapSettingsChangeDomain>;
  readonly actions: ReadonlySet<ImmersiveMapSettingsApplyAction>;
  /** Whether the renderer is recreated, which the map rebuilds itself for. */
  readonly requiresRendererRecreation: boolean;
}

/**
 * Builds a plan for applying new settings, separating live updates from
 * changes that require recreating the renderer because of caches, prepared
 * data, or GPU resources. This logic lives outside the settings because
 * settings describe state, while deciding how to apply them belongs to the
 * map's runtime policy.
 */
export function planSettingsApplication(
  previousSettings: ImmersiveMapSettings | ImmersiveMapSettingsData,
  nextSettings: ImmersiveMapSettings | ImmersiveMapSettingsData,
  /**
   * Whether two themes prepare the same tiles: the themes' own answer by
   * default, which re-prepares on a changed alpha. The map passes the
   * core's exact one (`stylesPrepareAlike`).
   */
  prepareAlike: (a: ProtomapsBasemapTheme, b: ProtomapsBasemapTheme) => boolean = themesPrepareAlike,
): ImmersiveMapSettingsApplicationPlan {
  const previous = previousSettings instanceof ImmersiveMapSettings ? previousSettings.data : previousSettings;
  const next = nextSettings instanceof ImmersiveMapSettings ? nextSettings.data : nextSettings;
  const changedDomains = new Set<ImmersiveMapSettingsChangeDomain>();
  const actions = new Set<ImmersiveMapSettingsApplyAction>();
  const mark = (domain: ImmersiveMapSettingsChangeDomain, domainActions: readonly ImmersiveMapSettingsApplyAction[]): void => {
    changedDomains.add(domain);
    for (const action of domainActions) {
      actions.add(action);
    }
  };
  const differ = (a: unknown, b: unknown): boolean => !deepEqual(a, b);

  if (differ(previous.renderLoop, next.renderLoop)) {
    mark("renderLoop", ["liveApply"]);
  }
  if (differ(previous.camera, next.camera)) {
    mark("camera", ["liveApply"]);
  }
  if (differ(previous.presentation, next.presentation)) {
    mark("presentation", ["liveApply"]);
  }
  // A style that prepares the same tiles and differs only by what the
  // frames read (the palette, the base colours, the hillshade, the terrain
  // occlusion, the labels' opacity, the trees' palette) recolours the open
  // map. Any other change of the style prepares the tiles again behind the
  // ones on screen.
  if (!prepareAlike(previous.mapStyle.theme, next.mapStyle.theme)) {
    mark("style", ["invalidateCaches", "rebuildPreparedData"]);
  } else if (differ(previous.mapStyle, next.mapStyle)) {
    mark("style", ["liveApply"]);
  }
  // The web map attaches and detaches the debug panel's tile status in
  // place, where the Swift renderer is recreated to instrument its tiles.
  if (differ(previous.debug, next.debug)) {
    mark("debug", ["liveApply"]);
  }

  // Light, shadows and the atmosphere are per-frame uniforms read from the
  // frame's context. The shadow-map texture is reallocated lazily on
  // resolution change, so all of them apply live without recreating the
  // renderer. The stars are made again in place when what they are made of
  // changes.
  const sceneLiveChanged =
    differ(previous.scene.space, next.scene.space) ||
    differ(previous.scene.light, next.scene.light) ||
    differ(previous.scene.shadows, next.scene.shadows) ||
    differ(previous.scene.atmosphere, next.scene.atmosphere) ||
    differ(previous.scene.fog, next.scene.fog) ||
    differ(previous.scene.groundFog, next.scene.groundFog) ||
    differ(previous.scene.mountainGroundFog, next.scene.mountainGroundFog) ||
    differ(previous.scene.starfield, next.scene.starfield);
  if (sceneLiveChanged) {
    mark("scene", ["liveApply"]);
  }
  // The buildings' and the trees' drawers read their settings per frame.
  // What the parser keeps of a tile by them (whether a tile stands trees and
  // how many) is part of the tiles' identity: a change of those prepares the
  // tiles again behind the ones on screen.
  if (differ(previous.scene.extrusion, next.scene.extrusion) || differ(previous.scene.trees, next.scene.trees)) {
    const before = tileParseOptionsConfig(ImmersiveMapSettings.from(previous));
    const after = tileParseOptionsConfig(ImmersiveMapSettings.from(next));
    const parsedAlike =
      before.treeMinimumSourceZoom === after.treeMinimumSourceZoom &&
      before.treeMaximumPerTile === after.treeMaximumPerTile;
    mark("scene", parsedAlike ? ["liveApply"] : ["invalidateCaches", "rebuildPreparedData"]);
  }

  // The depth decides how the tiles are parsed (the quarters a tile coarser
  // than the deepest keeps its trees by) and the prepared tiles' namespace: the web map
  // builds its tile workers again for it, behind the tiles on screen. The
  // rest of the coverage is read per frame.
  if (resolvedMaximumZoomLevel(previous.tiles) !== resolvedMaximumZoomLevel(next.tiles)) {
    mark("tiles", ["invalidateCaches", "rebuildPreparedData"]);
  } else if (differ(previous.tiles.coverage, next.tiles.coverage)) {
    mark("tiles", ["liveApply"]);
  }
  // The source, its headers and the caches are the loader's and the
  // workers', made again behind the tiles on screen.
  if (differ(previous.tiles.network, next.tiles.network) || differ(previous.tiles.cache, next.tiles.cache)) {
    mark("tiles", ["invalidateCaches"]);
  }
  if (differ(previous.tiles.parsing, next.tiles.parsing)) {
    mark("tiles", ["invalidateCaches", "rebuildPreparedData"]);
  }
  // The flattening's grid is how the tiles are parsed and part of their
  // identity, and the drawers that walk it are built with the renderer.
  if (differ(previous.tiles.groundFlattening, next.tiles.groundFlattening)) {
    mark("tiles", ["invalidateCaches", "rebuildPreparedData", "recreateRenderer"]);
  }
  // The relief's terrain store is built with the renderer, and whether the
  // relief stands and the zoom it appears at are part of the prepared
  // tiles' identity. How the frames draw it (its height, where it
  // collapses, its shadows, the camera's clearance, the surroundings it
  // reports) is taken in place.
  const reliefBefore = previous.tiles.groundRelief;
  const reliefAfter = next.tiles.groundRelief;
  const reliefDrawnAsBefore = {
    ...reliefAfter,
    castsShadows: reliefBefore.castsShadows,
    surroundings: reliefBefore.surroundings,
    exaggeration: reliefBefore.exaggeration,
    collapseZoom: reliefBefore.collapseZoom,
    collapsesWhereTerrainIsMissing: reliefBefore.collapsesWhereTerrainIsMissing,
    transitionSeconds: reliefBefore.transitionSeconds,
    cameraClearanceMetres: reliefBefore.cameraClearanceMetres,
  };
  if (differ(reliefBefore, reliefDrawnAsBefore)) {
    mark("tiles", ["invalidateCaches", "rebuildPreparedData", "recreateRenderer"]);
  } else if (differ(reliefBefore, reliefAfter)) {
    mark("tiles", ["liveApply"]);
  }
  // The raster tiles' textures do not depend on how they are sampled: their
  // draws compile again for the new sampling in place.
  if (differ(previous.tiles.rasterization, next.tiles.rasterization)) {
    mark("tiles", ["liveApply"]);
  }
  // The overview is laid into the tiles by the load pipeline and baked into
  // the prepared tiles, whose identity it and its archive are part of. The
  // archive of an overview that is off is nothing.
  const overviewBefore = previous.tiles.overview;
  const overviewAfter = next.tiles.overview;
  if (overviewBefore.isEnabled !== overviewAfter.isEnabled || (overviewAfter.isEnabled && differ(overviewBefore.source, overviewAfter.source))) {
    mark("tiles", ["invalidateCaches", "rebuildPreparedData"]);
  }

  // What a prepared tile carries of its labels is baked by the parser: the
  // language and its fallback, and `isPrepared`, without which no text is
  // baked at all. A change prepares the tiles again behind the ones on
  // screen, but the web map loads its label atlases only for labels that
  // are prepared, so labels prepared again from none build the renderer.
  // The glyphs' source is another atlas: the renderer is made anew. The
  // rest is read every frame: whether the labels show, and what the frames
  // place and collide them by (`base`, `road`).
  if (previous.labels.glyphs !== next.labels.glyphs || (!previous.labels.isPrepared && next.labels.isPrepared)) {
    mark("labels", ["invalidateCaches", "rebuildPreparedData", "rebuildGPUResources", "recreateRenderer"]);
  } else if (
    differ(previous.labels.language, next.labels.language) ||
    previous.labels.fallbackPolicy !== next.labels.fallbackPolicy ||
    previous.labels.isPrepared !== next.labels.isPrepared
  ) {
    mark("labels", ["invalidateCaches", "rebuildPreparedData"]);
  } else if (differ(previous.labels, next.labels)) {
    mark("labels", ["liveApply"]);
  }
  // The pins are drawn by a renderer made again in place over the same
  // pipelines. Their shape is the pipelines' own.
  if (differ(previous.pins.shape, next.pins.shape)) {
    mark("pins", ["rebuildGPUResources", "recreateRenderer"]);
  } else if (differ(previous.pins, next.pins)) {
    mark("pins", ["liveApply"]);
  }
  // The badge shows the resolved attribution, which the overview's credit is
  // part of: its zoom is badge text, applied in place.
  if (differ(previous.attribution, next.attribution) || differ(previous.tiles.overview, next.tiles.overview)) {
    mark("attribution", ["liveApply"]);
  }
  // The controls are views over the map: hidden and shown in place.
  if (differ(previous.controls, next.controls)) {
    mark("controls", ["liveApply"]);
  }
  // FXAA is a pass-plan flag read per frame. The sample count is baked into
  // every pipeline state, so it rebuilds the renderer.
  if (differ(previous.postProcessing, next.postProcessing)) {
    if (previous.postProcessing.multisampleCount === next.postProcessing.multisampleCount) {
      mark("postProcessing", ["liveApply"]);
    } else {
      mark("postProcessing", ["rebuildGPUResources", "recreateRenderer"]);
    }
  }

  // Another archive or other budgets for it are another store of the
  // models, made in place. The map's own tiles are untouched: they do not
  // depend on the models. The depth bias and the zooms of the levels of
  // detail are read per frame.
  if (differ(previous.modelArchive, next.modelArchive) || differ(previous.landmarkArchive, next.landmarkArchive)) {
    mark("modelArchive", ["liveApply"]);
  }

  // The grid is worked out anew every frame from its settings.
  if (differ(previous.tileGrid, next.tileGrid)) {
    mark("tileGrid", ["liveApply"]);
  }

  // Another source of the buildings, or other budgets, are another store of
  // them, made in place. The map's own tiles hold no building either way.
  if (differ(previous.buildingTiles, next.buildingTiles)) {
    mark("buildingTiles", ["liveApply"]);
  }

  return { changedDomains, actions, requiresRendererRecreation: actions.has("recreateRenderer") };
}
