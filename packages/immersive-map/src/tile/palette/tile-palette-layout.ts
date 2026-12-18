// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/** The frame's palette as the GPU holds it (tile/palette/tile-palette.ts). */

/** The colours the palette's buffer holds: fixed, so the frame groups never change. */
export const TILE_PALETTE_CAPACITY = 1024;
/** One colour, a `vec4f`. */
export const TILE_PALETTE_COLOR_BYTES = 16;

/**
 * Writes the RGB of the colour at `place` of a frame's palette
 * (`TilePaletteFrame.colors`) into `target` at `offset` (the Swift
 * `TilePaletteFrame.rgb`): black for a place the palette does not have. The
 * colour's alpha is not a label's: its opacity is its style's.
 */
export function writePaletteRgb(target: Float32Array, offset: number, colors: Float32Array, place: number): void {
  const at = place * 4;
  const has = at + 2 < colors.length;
  target[offset] = has ? colors[at]! : 0;
  target[offset + 1] = has ? colors[at + 1]! : 0;
  target[offset + 2] = has ? colors[at + 2]! : 0;
}

/**
 * Takes a frame's colours into `target`, as many as it holds. Returns
 * whether a colour of it changed.
 */
export function takeColors(target: Float32Array, colors: Float32Array): boolean {
  const count = Math.min(target.length, colors.length);
  let changed = false;
  for (let i = 0; i < count; i++) {
    if (target[i] !== colors[i]) {
      target[i] = colors[i]!;
      changed = true;
    }
  }
  return changed;
}
