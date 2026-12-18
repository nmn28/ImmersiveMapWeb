// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! The binding of the tile parser a worker runs (`map_worker::tile_parser`):
//! one call takes a tile's MVT bytes and returns its GPU arena and the
//! metadata JSON beside it. The names are set with the bundled atlases'
//! glyphs, or with the system's fonts through the worker's canvas
//! (`glyph_host`). Another takes a building tile's bytes.

use std::sync::Arc;

use wasm_bindgen::prelude::*;

use crate::glyph_host::{CanvasGlyphHost, DISTANCE_RANGE, EM_TEXELS, Host, Numbering, SystemGlyphSource};

#[wasm_bindgen]
pub struct TileParser {
    inner: map_worker::tile_parser::TileParser,
    /// The source of the system's glyphs, where the names are set with it.
    system: Option<Arc<SystemGlyphSource>>,
}

/// A parsed tile handed to JavaScript.
#[wasm_bindgen]
pub struct ParsedTile {
    arena: Vec<u8>,
    meta: String,
    glyph_texts: Vec<String>,
}

#[wasm_bindgen]
impl ParsedTile {
    /// The arena, copied into a fresh JS buffer the worker transfers.
    #[wasm_bindgen(js_name = takeArena)]
    pub fn take_arena(&mut self) -> js_sys::Uint8Array {
        let array = js_sys::Uint8Array::from(&self.arena[..]);
        self.arena = Vec::new();
        array
    }

    /// The metadata as JSON.
    #[wasm_bindgen(getter)]
    pub fn meta(&self) -> String {
        self.meta.clone()
    }

    /// The pieces of text the tile's glyphs name by number, for a tile
    /// whose names are set with the system's fonts: a glyph of more than
    /// one character is a piece of this list (`glyph_host`).
    #[wasm_bindgen(js_name = takeGlyphTexts)]
    pub fn take_glyph_texts(&mut self) -> Vec<String> {
        std::mem::take(&mut self.glyph_texts)
    }
}

/// A parsed building tile handed to JavaScript.
#[wasm_bindgen]
pub struct ParsedBuildingTile {
    arena: Vec<u8>,
    meta: String,
    roofs: Vec<u8>,
}

#[wasm_bindgen]
impl ParsedBuildingTile {
    /// The arena, copied into a fresh JS buffer the worker transfers.
    #[wasm_bindgen(js_name = takeArena)]
    pub fn take_arena(&mut self) -> js_sys::Uint8Array {
        js_sys::Uint8Array::from(&std::mem::take(&mut self.arena)[..])
    }

    /// The metadata as JSON (`tile_parse::buildings::packing::BuildingTileMeta`).
    #[wasm_bindgen(getter)]
    pub fn meta(&self) -> String {
        self.meta.clone()
    }

    /// The roofs, as `tile_parse::buildings::roofs::BuildingRoofs` reads them back.
    #[wasm_bindgen(js_name = takeRoofs)]
    pub fn take_roofs(&mut self) -> js_sys::Uint8Array {
        js_sys::Uint8Array::from(&std::mem::take(&mut self.roofs)[..])
    }
}

/// The picture of a glyph the canvas drew, as the atlas keeps it: the
/// coverage of every pixel in, a byte each, the top row first, and a
/// distance field of the same size out (`text_layout::distance_field`).
#[wasm_bindgen(js_name = glyphDistanceField)]
pub fn glyph_distance_field(coverage: &[u8], width: u32, height: u32) -> Vec<u8> {
    if coverage.len() != (width as usize) * (height as usize) {
        return Vec::new();
    }
    text_layout::distance_field::distance_field(coverage, width as usize, height as usize, DISTANCE_RANGE)
}

#[wasm_bindgen]
impl TileParser {
    /// `config` is the JSON of the parser's configuration, the style's theme in it: a parser has no theme of its own.
    #[wasm_bindgen(constructor)]
    pub fn new(config: &str) -> Result<TileParser, JsError> {
        Ok(TileParser { inner: map_worker::tile_parser::TileParser::new(config).map_err(|e| JsError::new(&e))?, system: None })
    }

    /// The parser whose names are set with the system's fonts, measured by `host`, the worker's canvas.
    #[wasm_bindgen(js_name = withSystemGlyphs)]
    pub fn with_system_glyphs(config: &str, host: CanvasGlyphHost) -> Result<TileParser, JsError> {
        let source = Arc::new(SystemGlyphSource::new(Host(host), Numbering::PerTile));
        let inner = map_worker::tile_parser::TileParser::with_glyph_source(config, source.clone()).map_err(|e| JsError::new(&e))?;
        Ok(TileParser { inner, system: Some(source) })
    }

    /// Atlas texels per em of the system's glyphs.
    #[wasm_bindgen(js_name = systemGlyphEmTexels)]
    pub fn system_glyph_em_texels() -> f32 {
        EM_TEXELS
    }

    /// The width of the distance range of the system's glyphs, in texels.
    #[wasm_bindgen(js_name = systemGlyphDistanceRange)]
    pub fn system_glyph_distance_range() -> f32 {
        DISTANCE_RANGE
    }

    /// The version of the prepared arena format: part of the disk cache's identity.
    #[wasm_bindgen(getter, js_name = formatVersion)]
    pub fn format_version(&self) -> u32 {
        self.inner.format_version()
    }

    /// The revision of how label text is laid out into a prepared tile, the
    /// bundled atlases included: part of the disk cache's identity.
    #[wasm_bindgen(getter, js_name = textRevision)]
    pub fn text_revision(&self) -> u32 {
        self.inner.text_revision()
    }

    /// The revision of what the style bakes into a prepared tile: part of the disk cache's identity.
    #[wasm_bindgen(getter, js_name = styleRevision)]
    pub fn style_revision(&self) -> u32 {
        self.inner.style_revision()
    }

    pub fn parse(&self, mvt: &[u8], z: i32, x: i32, y: i32) -> Result<ParsedTile, JsError> {
        if let Some(system) = &self.system {
            system.begin_tile();
        }
        let parsed = self.inner.parse(mvt, z, x, y).map_err(|e| JsError::new(&e))?;
        let glyph_texts = self.system.as_ref().map(|system| system.take_tile_texts()).unwrap_or_default();
        Ok(ParsedTile { arena: parsed.arena, meta: parsed.meta, glyph_texts })
    }

    /// The version of a prepared building tile: part of the building tiles' disk cache identity.
    #[wasm_bindgen(getter, js_name = buildingFormatVersion)]
    pub fn building_format_version(&self) -> u32 {
        self.inner.building_format_version()
    }

    /// A building tile's MVT bytes to its arena, its metadata and its roofs, none for a tile with no buildings.
    #[wasm_bindgen(js_name = parseBuildings)]
    pub fn parse_buildings(&self, mvt: &[u8], z: i32, x: i32, y: i32) -> Result<Option<ParsedBuildingTile>, JsError> {
        let parsed = self.inner.parse_buildings(mvt, z, x, y).map_err(|e| JsError::new(&e))?;
        Ok(parsed.map(|tile| ParsedBuildingTile { arena: tile.arena, meta: tile.meta, roofs: tile.roofs }))
    }
}
