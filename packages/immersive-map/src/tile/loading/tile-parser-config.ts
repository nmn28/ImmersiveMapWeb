// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * What the tile workers' parser is told, built from the map's settings: the
 * port of the Swift `TileParseOptions.init(settings:)` with the style and
 * the label policy beside it, as the JSON the Wasm `TileParser` reads
 * (crates/worker-wasm `ParserConfig`, camelCase). Everything a prepared tile
 * depends on is in here, so the config's fingerprint names the prepared
 * cache's namespace (`preparedTileCacheNamespace`).
 */

import type { ImmersiveMapSettings } from "../../configuration/immersive-map-settings.ts";
import { type LabelFallbackPolicy, type LabelGlyphs, resolvedLabelGlyphs, resolvedLabelLanguage } from "../../configuration/label-settings.ts";
import { resolvedGroundFlatteningFromTileZoom, resolvedMaximumZoomLevel } from "../../configuration/tile-settings.ts";
import type { ProtomapsBasemapTheme } from "../../style/theme.ts";
import { StableFNV1aHasher } from "../../utils/fnv1a.ts";
import { TreeCoveragePlanner } from "../placement/tree-coverage-planner.ts";

/** The grid a flattened tile keeps to stays in this range (the Swift `groundFlatteningGridRange`). */
const groundFlatteningGridRange = { lowerBound: 1, upperBound: 256 } as const;

const clampGrid = (grid: number): number => Math.min(Math.max(grid, groundFlatteningGridRange.lowerBound), groundFlatteningGridRange.upperBound);

/** `TileParseOptions` as the parser reads it. */
export interface TileParseOptionsConfig {
  readonly labelsEnabled: boolean;
  readonly addTestBorders: boolean;
  /** The deepest zoom there are tiles at, coarser than which a tile keeps its trees by quarters. */
  readonly deepestSourceZoom: number | null;
  readonly groundFlatteningFromTileZoom: number | null;
  readonly groundFlatteningGrid: number;
  /** By tile zoom, the zoom as a decimal string (a JSON object's key). */
  readonly groundFlatteningGridByTileZoom: Readonly<Record<string, number>>;
  readonly groundReliefEnabled: boolean;
  readonly treeMinimumSourceZoom: number | null;
  readonly treeMaximumPerTile: number;
}

/** The whole parser configuration (crates/worker-wasm `ParserConfig`). */
export interface TileParserConfig {
  /** The style's theme, the style file's: the parser has none of its own. */
  readonly theme: ProtomapsBasemapTheme;
  /** The label language's code. */
  readonly language: string;
  readonly fallbackPolicy: LabelFallbackPolicy;
  /** The code points the label atlases carry, ascending. Read with the baked glyphs only. */
  readonly glyphs: readonly number[];
  /** Where the glyphs come from in this browser: the worker's own to read (`WorkerSetup.glyphs`), here for the cache's namespace. */
  readonly glyphSource: LabelGlyphs;
  readonly options: TileParseOptionsConfig;
}

/**
 * The parse options of the settings (the Swift `TileParseOptions.init(settings:)`):
 * the flattening as the tiles resolve it, the trees from the zoom they are
 * planned from while they are on.
 */
export function tileParseOptionsConfig(settings: ImmersiveMapSettings): TileParseOptionsConfig {
  const tiles = settings.tiles;
  const grids: Record<string, number> = {};
  for (const [zoom, grid] of Object.entries(tiles.groundFlattening.gridByTileZoom)) grids[zoom] = clampGrid(grid);
  return {
    labelsEnabled: settings.data.labels.isPrepared,
    addTestBorders: tiles.parsing.addTestBorders,
    deepestSourceZoom: resolvedMaximumZoomLevel(tiles),
    groundFlatteningFromTileZoom: resolvedGroundFlatteningFromTileZoom(tiles),
    groundFlatteningGrid: clampGrid(tiles.groundFlattening.grid),
    groundFlatteningGridByTileZoom: grids,
    groundReliefEnabled: tiles.groundRelief.isEnabled,
    treeMinimumSourceZoom: TreeCoveragePlanner.minimumSourceZoom(settings),
    treeMaximumPerTile: Math.max(settings.scene.trees.maximumPerTile, 0),
  };
}

/**
 * The parser configuration of the settings. `glyphs` are the code points the
 * label atlases carry (`labelAtlasGlyphs`): a name the atlases cannot draw
 * falls back as the label policy says, at parse time.
 */
export function tileParserConfig(settings: ImmersiveMapSettings, glyphs: readonly number[]): TileParserConfig {
  const labels = settings.data.labels;
  return {
    theme: settings.data.mapStyle.theme,
    language: resolvedLabelLanguage(labels).code,
    fallbackPolicy: labels.fallbackPolicy,
    glyphs,
    glyphSource: resolvedLabelGlyphs(labels.glyphs),
    options: tileParseOptionsConfig(settings),
  };
}

/** What a label atlas's JSON holds of interest here (`assets/atlas*.json`). */
export interface LabelAtlasGlyphs {
  readonly glyphs: readonly { readonly unicode: number }[];
}

/**
 * The code points the label atlases carry: those of every atlas, once each,
 * ascending (the Swift `VectorTileLabelGlyphCoverage(atlasData:thinAtlasData:)`).
 */
export function labelAtlasGlyphs(atlases: readonly LabelAtlasGlyphs[]): number[] {
  const scalars = new Set<number>();
  for (const atlas of atlases) for (const glyph of atlas.glyphs) scalars.add(glyph.unicode);
  return [...scalars].sort((a, b) => a - b);
}

/**
 * The prepared cache's namespace for a source and a parser configuration:
 * the archive or the tiles' addresses (the URL whole, and the names of the headers sent with it,
 * never their values, which are credentials), whether the overview is laid
 * in, and the configuration's fingerprint. The worker adds the arena format
 * and the style revision the Wasm parser reports. A tile parsed under one
 * namespace is never served to a map that wants another (the Swift
 * `PreparedTileCacheIdentity`).
 */
export function preparedTileCacheNamespace(settings: ImmersiveMapSettings, archiveURL: string, config: TileParserConfig, overviewRevision = ""): string {
  const source = new StableFNV1aHasher().combineString(archiveURL);
  for (const field of Object.keys(settings.tiles.network.tileRequestHeaders).sort()) source.combineString(`header:${field}`);
  const parse = new StableFNV1aHasher().combineString(JSON.stringify(config));
  // The overview's archive, when it is not the engine's own (`resolvedOverviewSource`).
  const overview = !settings.tiles.overview.isEnabled ? "0" : overviewRevision === "" ? "1" : `1a${new StableFNV1aHasher().combineString(overviewRevision).finalize().toString(16)}`;
  return `u${source.finalize().toString(16)}-p${parse.finalize().toString(16)}-o${overview}`;
}
