// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The frame's palette (the Swift `TilePaletteRenderSubsystem`): the colours
 * of the fills, the lines, the buildings, the labels and the route signs,
 * which the prepared tiles name by their place (a style table's
 * `TilePolygonStyle.paletteIndex`, a label style's `fillColor`) and the
 * frame resolves for itself at the camera's zoom, so the GPU decides
 * nothing of a colour. Every tile pipeline reads it: binding 9 of the tile
 * frame group (`kTilePaletteBinding`), binding 7 of the standing frame. The
 * labels read the same colours on the CPU (`colors`), into their draw records.
 *
 * The palette is the core's (crates/frame-wasm `TilePalette`), read from
 * the map's style on every frame, so a recolour of an open map draws from
 * the tiles it has in the next frame.
 */

import { TilePalette } from "../../wasm/frame_wasm/frame_wasm.js";
import { assertFrameWasm, isFrameWasmReady } from "../../frame/frame-wasm.ts";
import { type ProtomapsBasemapMapStyle, type ProtomapsBasemapTheme, themesPrepareAlike, themesPrepareAlikeButPalette } from "../../style/theme.ts";
import { TILE_PALETTE_CAPACITY, TILE_PALETTE_COLOR_BYTES, takeColors, writePaletteRgb } from "./tile-palette-layout.ts";

export { TILE_PALETTE_CAPACITY, TILE_PALETTE_COLOR_BYTES, writePaletteRgb };

/**
 * The core's palette of a theme (crates/frame-wasm `TilePalette.ofTheme`):
 * the theme crosses as its JSON, the one the tile workers are configured
 * with. The caller frees it.
 */
export function tilePaletteOf(mapStyle: ProtomapsBasemapMapStyle): TilePalette {
  return TilePalette.ofTheme(JSON.stringify(mapStyle.theme));
}

/**
 * Whether two themes prepare the same tiles, as the core answers it
 * (`AnyMapStyle::prepares_tiles_alike`): alike in what the tiles are
 * prepared by besides the palette, and their palettes of one layout, which
 * colours are opaque. A recolour keeps the tiles,
 * the night over the day's included. Before the frame's module is loaded
 * the answer is the themes' own (`themesPrepareAlike`), which re-prepares
 * on a changed alpha.
 */
export function stylesPrepareAlike(a: ProtomapsBasemapTheme, b: ProtomapsBasemapTheme): boolean {
  if (themesPrepareAlike(a, b)) return true;
  if (!isFrameWasmReady() || !themesPrepareAlikeButPalette(a, b)) return false;
  return paletteLayout(a) === paletteLayout(b);
}

/** The layout fingerprint of a theme's palette (the core's `Palette::layout_fingerprint`). */
function paletteLayout(theme: ProtomapsBasemapTheme): number {
  const palette = TilePalette.ofTheme(JSON.stringify(theme));
  try {
    return palette.layoutFingerprint;
  } finally {
    palette.free();
  }
}

/**
 * The palette's buffer, written each frame. Its revision counts the frames
 * whose colours changed: what is drawn from the tiles into a texture
 * (the raster rings' bake) is drawn again when it moves.
 */
export class TilePaletteFrame {
  readonly buffer: GPUBuffer;
  /** The palette of the style last written, read from the core again when the style changes, and its colours at the zoom last written. */
  private palette: { readonly mapStyle: ProtomapsBasemapMapStyle; readonly core: TilePalette; readonly colors: Float32Array<ArrayBuffer>; zoom: number } | undefined;
  private revisionValue = 0;

  constructor(private readonly device: GPUDevice) {
    this.buffer = device.createBuffer({
      label: "tile palette",
      size: TILE_PALETTE_CAPACITY * TILE_PALETTE_COLOR_BYTES,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
  }

  /** The colours last written, four floats a colour (RGBA, straight alpha), in the palette's order. */
  get colors(): Float32Array {
    return this.palette?.colors ?? noColors;
  }

  /** The revision of the colours last written. */
  get revision(): number {
    return this.revisionValue;
  }

  /**
   * Writes the frame's colours of `mapStyle` at `planningZoom`, the zoom
   * the styles' fades are read at. The core resolves them when the zoom
   * moves, and a frame that changes no colour writes nothing.
   */
  write(mapStyle: ProtomapsBasemapMapStyle, planningZoom: number): void {
    let palette = this.palette;
    let changed = false;
    if (palette?.mapStyle !== mapStyle) {
      assertFrameWasm();
      const core = tilePaletteOf(mapStyle);
      palette?.core.free();
      palette = { mapStyle, core, colors: new Float32Array(Math.min(core.colorCount, TILE_PALETTE_CAPACITY) * 4), zoom: Number.NaN };
      this.palette = palette;
      changed = true;
    }
    if (palette.zoom !== planningZoom) {
      palette.zoom = planningZoom;
      changed = takeColors(palette.colors, palette.core.resolve(planningZoom)) || changed;
    }
    if (!changed) return;
    this.revisionValue = (this.revisionValue + 1) >>> 0;
    this.device.queue.writeBuffer(this.buffer, 0, palette.colors);
  }

  destroy(): void {
    this.palette?.core.free();
    this.palette = undefined;
    this.buffer.destroy();
  }
}

const noColors = new Float32Array(0);
