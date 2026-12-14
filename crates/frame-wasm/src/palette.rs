// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! The binding of the style's palette (`map_style::style::Palette`): the
//! colours the prepared tiles name by their place, which the frame resolves
//! for itself (the Swift `TilePaletteRenderSubsystem`). The tiles carry no
//! colour of the fills, the lines, the buildings, the labels or the route
//! signs, so a recolour of the map draws from the tiles it has. The
//! TypeScript side is packages/immersive-map/src/tile/palette/tile-palette.ts.
//!
//! The module holds no theme of its own: the theme is the style file's, and
//! it crosses into the module as its JSON, the one the tile workers are
//! configured with.

use map_style::style::Palette;
use map_style::style::default::{BasemapColor, ProtomapsBasemapTheme};
use wasm_bindgen::prelude::*;

/// The theme of its JSON, as the settings hold it.
fn theme_of(theme_json: &str) -> Result<ProtomapsBasemapTheme, String> {
    serde_json::from_str(theme_json).map_err(|error| format!("the palette's theme is not a theme: {error}"))
}

/// The palette of a style.
#[wasm_bindgen]
pub struct TilePalette {
    palette: Palette,
}

#[wasm_bindgen]
impl TilePalette {
    /// The palette of a theme, from the theme's JSON (the settings'
    /// `mapStyle.theme`). The theme's palette alone, not the style's rules
    /// (`AnyMapStyle`): the module carries none of the parsing.
    #[wasm_bindgen(js_name = ofTheme)]
    pub fn of_theme(theme_json: &str) -> Result<TilePalette, JsError> {
        let theme = theme_of(theme_json).map_err(|message| JsError::new(&message))?;
        Ok(TilePalette { palette: BasemapColor::palette(&theme) })
    }

    /// The colours, the engine's first.
    #[wasm_bindgen(getter, js_name = colorCount)]
    pub fn color_count(&self) -> u32 {
        self.palette.frame_color_count() as u32
    }

    /// Which colours are opaque and which the globe veils (the palette's
    /// layout fingerprint): what of the palette the tiles are prepared by.
    #[wasm_bindgen(getter, js_name = layoutFingerprint)]
    pub fn layout_fingerprint(&self) -> u32 {
        self.palette.layout_fingerprint()
    }

    /// Every colour's two looks, nine floats each, for legacy callers:
    /// resolved at plane zoom (12.0) and globe zoom (2.0), with globe alpha
    /// share and switch zoom 0.
    pub fn looks(&self) -> Vec<f32> {
        let mut out = Vec::with_capacity(self.palette.frame_color_count() * 9);
        for look in self.palette.frame_colors() {
            let plane = look.resolved(12.0);
            let globe = look.resolved(2.0);
            let globe_alpha = if plane[3] > 0.0 { (globe[3] / plane[3]).clamp(0.0, 1.0) } else { 1.0 };
            out.extend(plane);
            out.extend([globe[0], globe[1], globe[2], globe_alpha, 0.0]);
        }
        out
    }

    /// Every colour for a frame at `camera_zoom`, four floats each, straight alpha.
    pub fn resolve(&self, _handover: f32, zoom: f32) -> Vec<f32> {
        self.palette.resolve_frame(f64::from(zoom))
    }

    /// Resolves every colour at the exact camera zoom `f64` (`Palette::resolve_frame`).
    #[wasm_bindgen(js_name = resolveAtZoom)]
    pub fn resolve_at_zoom(&self, zoom: f64) -> Vec<f32> {
        self.palette.resolve_frame(zoom)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The theme of the day the engines ship, as the TypeScript side sends it.
    fn day_theme_json() -> String {
        let settings: serde_json::Value = serde_json::from_str(map_style_file::presets::DAY_SETTINGS).expect("day.json");
        settings["mapStyle"]["theme"].to_string()
    }

    #[test]
    fn a_theme_sent_as_its_json_is_its_palette() {
        let json = day_theme_json();
        let theme: ProtomapsBasemapTheme = serde_json::from_str(&json).expect("the day's theme");
        let day = TilePalette { palette: BasemapColor::palette(&theme_of(&json).unwrap()) };
        assert_eq!(day.resolve(0.5, 3.0), BasemapColor::palette(&theme).resolve_frame(3.0));
        assert_eq!(day.resolve_at_zoom(10.0), BasemapColor::palette(&theme).resolve_frame(10.0));
        assert_eq!(day.resolve(1.0, 10.0).len(), day.color_count() as usize * 4);
        assert_eq!(day.looks().len(), day.color_count() as usize * 9);
    }

    #[test]
    fn a_theme_that_is_not_one_is_refused() {
        assert!(theme_of("").is_err(), "no theme is no palette");
        assert!(theme_of("{}").is_err(), "a theme that leaves its values out is refused");
    }
}
