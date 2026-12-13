// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! The Wasm entry of the layers' worker (crates/layer-mesh): a GeoJSON
//! document read into the flat shapes of a source, and a layer's mesh built
//! from flat shapes into the one buffer the main thread uploads and the disk
//! cache keeps. The worker runs on its own, so the map can end it after a
//! large parse and its memory goes back to the system.

use layer_mesh::content::{LayerStyles, SourceContent, SourceView};
use layer_mesh::geojson::{self, GeoJsonError};
use layer_mesh::{mesh, mesh_file};
use mvt::{GeometryType, Tile as MvtTile, Value as MvtValue};
use wasm_bindgen::prelude::*;

/// A parsed document: the source's flat arrays, or why it could not be read.
/// Each `take` hands its array over once and leaves it empty.
#[wasm_bindgen]
pub struct ParsedGeoJSON {
    content: SourceContent,
    error_kind: String,
    error_detail: String,
}

impl ParsedGeoJSON {
    fn from(outcome: Result<SourceContent, GeoJsonError>) -> ParsedGeoJSON {
        match outcome {
            Ok(content) => ParsedGeoJSON { content, error_kind: String::new(), error_detail: String::new() },
            Err(error) => {
                let (kind, detail) = match error {
                    GeoJsonError::InvalidJson => ("invalidJSON", String::new()),
                    GeoJsonError::UnknownType(t) => ("unknownType", t),
                    GeoJsonError::InvalidCoordinates(p) => ("invalidCoordinates", p),
                };
                ParsedGeoJSON { content: SourceContent::default(), error_kind: kind.to_owned(), error_detail: detail }
            }
        }
    }
}

#[wasm_bindgen]
impl ParsedGeoJSON {
    #[wasm_bindgen(getter)]
    pub fn ok(&self) -> bool {
        self.error_kind.is_empty()
    }

    /// "invalidJSON", "unknownType" or "invalidCoordinates", empty when the document was read.
    #[wasm_bindgen(getter, js_name = errorKind)]
    pub fn error_kind(&self) -> String {
        self.error_kind.clone()
    }

    /// The unknown type or the path of the bad coordinates.
    #[wasm_bindgen(getter, js_name = errorDetail)]
    pub fn error_detail(&self) -> String {
        self.error_detail.clone()
    }

    #[wasm_bindgen(js_name = takeCoordinates)]
    pub fn take_coordinates(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.content.coordinates)
    }

    #[wasm_bindgen(js_name = takePolygons)]
    pub fn take_polygons(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.content.polygons)
    }

    #[wasm_bindgen(js_name = takeRings)]
    pub fn take_rings(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.content.rings)
    }

    #[wasm_bindgen(js_name = takePolylines)]
    pub fn take_polylines(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.content.polylines)
    }

    #[wasm_bindgen(js_name = takePoints)]
    pub fn take_points(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.content.points)
    }

    #[wasm_bindgen(js_name = takeIds)]
    pub fn take_ids(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.content.ids)
    }

    #[wasm_bindgen(js_name = takeStyles)]
    pub fn take_styles(&mut self) -> Vec<f32> {
        std::mem::take(&mut self.content.styles)
    }
}

/// Reads a GeoJSON document from its UTF-8 bytes.
#[wasm_bindgen(js_name = parseGeoJSON)]
pub fn parse_geojson(bytes: &[u8]) -> ParsedGeoJSON {
    ParsedGeoJSON::from(geojson::parse(bytes))
}

/// Reads a GeoJSON document from a string.
#[wasm_bindgen(js_name = parseGeoJSONText)]
pub fn parse_geojson_text(text: &str) -> ParsedGeoJSON {
    ParsedGeoJSON::from(geojson::parse(text.as_bytes()))
}

/// The mesh of a layer of `layer_styles` (24 floats) drawing the flat
/// shapes given, as the mesh file's bytes. Fewer style floats draw in the
/// default styles.
#[wasm_bindgen(js_name = buildMesh)]
pub fn build_mesh(coordinates: &[f64], polygons: &[u32], rings: &[u32], polylines: &[u32], points: &[u32], styles: &[f32], layer_styles: &[f32]) -> Vec<u8> {
    let source = SourceView { coordinates, polygons, rings, polylines, points, styles };
    let styles = LayerStyles::from_floats(layer_styles).unwrap_or_default();
    mesh_file::encode(&mesh::build(&source, &styles))
}

/// The version of the mesh file this module writes.
#[wasm_bindgen(js_name = meshFileVersion)]
pub fn mesh_file_version() -> u32 {
    mesh_file::VERSION
}

/// The module's linear memory, in bytes: what the worker would give back when ended.
#[wasm_bindgen(js_name = wasmMemoryBytes)]
pub fn wasm_memory_bytes() -> usize {
    #[cfg(target_arch = "wasm32")]
    {
        core::arch::wasm32::memory_size(0) * 65536
    }
    #[cfg(not(target_arch = "wasm32"))]
    {
        0
    }
}

/// Decoded MVT route features from a vector tile (`mvt::Tile::decode`),
/// transferred across the Wasm boundary as flat geometry buffers plus compact
/// per-feature metadata JSON.
#[wasm_bindgen]
pub struct DecodedMvtRouteTile {
    coordinates: Vec<f64>,
    line_ends: Vec<u32>,
    feature_line_ends: Vec<u32>,
    metadata_json: String,
    error: String,
}

#[wasm_bindgen]
impl DecodedMvtRouteTile {
    #[wasm_bindgen(getter)]
    pub fn ok(&self) -> bool {
        self.error.is_empty()
    }

    #[wasm_bindgen(getter)]
    pub fn error(&self) -> String {
        self.error.clone()
    }

    /// Flat `[lng0, lat0, lng1, lat1, ...]` in degrees.
    #[wasm_bindgen(js_name = takeCoordinates)]
    pub fn take_coordinates(&mut self) -> Vec<f64> {
        std::mem::take(&mut self.coordinates)
    }

    /// Cumulative vertex end index (vertex = 2 doubles) for each polyline part.
    #[wasm_bindgen(js_name = takeLineEnds)]
    pub fn take_line_ends(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.line_ends)
    }

    /// Cumulative polyline part end index for each decoded route feature.
    #[wasm_bindgen(js_name = takeFeatureLineEnds)]
    pub fn take_feature_line_ends(&mut self) -> Vec<u32> {
        std::mem::take(&mut self.feature_line_ends)
    }

    /// Compact JSON array of `{id,activityType,username,displayName,distanceM,createdAt}` objects.
    #[wasm_bindgen(js_name = takeMetadataJson)]
    pub fn take_metadata_json(&mut self) -> String {
        std::mem::take(&mut self.metadata_json)
    }
}

fn mvt_value_to_string(v: &MvtValue<'_>) -> String {
    match *v {
        MvtValue::String(s) => s.to_owned(),
        MvtValue::Int(i) => i.to_string(),
        MvtValue::UInt(u) => u.to_string(),
        MvtValue::Float(f) => f.to_string(),
        MvtValue::Double(d) => d.to_string(),
        MvtValue::Bool(b) => b.to_string(),
        MvtValue::Null => String::new(),
    }
}

fn push_json_string(out: &mut String, s: &str) {
    out.push('"');
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                use std::fmt::Write;
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[inline]
fn tile_uv_to_geo(z: u8, x: u32, y: u32, u: f64, v: f64) -> (f64, f64) {
    let n = 2.0_f64.powi(i32::from(z));
    let nx = ((f64::from(x) + u) / n).rem_euclid(1.0);
    let ny = ((f64::from(y) + v) / n).clamp(0.0, 1.0);
    let lng = nx * 360.0 - 180.0;
    let lat = (std::f64::consts::PI * (1.0 - 2.0 * ny)).sinh().atan().to_degrees();
    (lng, lat)
}

/// Decodes raw MVT protobuf bytes for a secondary route overlay tile (`routes_mvt`)
/// at slippy coordinates `(z, x, y)` using `mvt::Tile::decode`.
#[wasm_bindgen(js_name = decodeMvtRouteTile)]
pub fn decode_mvt_route_tile(pbf_bytes: &[u8], source_layer: &str, z: u8, x: u32, y: u32) -> DecodedMvtRouteTile {
    let tile = match MvtTile::decode(pbf_bytes) {
        Ok(t) => t,
        Err(err) => {
            return DecodedMvtRouteTile {
                coordinates: Vec::new(),
                line_ends: Vec::new(),
                feature_line_ends: Vec::new(),
                metadata_json: "[]".to_owned(),
                error: err.to_string(),
            };
        }
    };
    let layer = if source_layer.is_empty() {
        tile.layers.first()
    } else {
        tile.layer(source_layer).or_else(|| tile.layers.first())
    };
    let Some(layer) = layer else {
        return DecodedMvtRouteTile {
            coordinates: Vec::new(),
            line_ends: Vec::new(),
            feature_line_ends: Vec::new(),
            metadata_json: "[]".to_owned(),
            error: String::new(),
        };
    };

    let extent = f64::from(layer.extent.max(1));
    let mut points = Vec::new();
    let mut part_ends = Vec::new();
    let mut coordinates = Vec::new();
    let mut line_ends = Vec::new();
    let mut feature_line_ends = Vec::new();
    let mut metadata_json = String::from("[");
    let mut feature_count = 0usize;

    for feature_res in layer.features() {
        let Ok(feature) = feature_res else { continue };
        if feature.geometry_type != GeometryType::LineString {
            continue;
        }
        if feature.decode_geometry(&mut points, &mut part_ends).is_err() || points.is_empty() {
            continue;
        }

        let prev_lines = line_ends.len();
        let mut start = 0usize;
        for &end in &part_ends {
            let end = (end as usize).min(points.len());
            if end > start + 1 {
                for &[tx, ty] in &points[start..end] {
                    let u = f64::from(tx) / extent;
                    let v = f64::from(ty) / extent;
                    let (lng, lat) = tile_uv_to_geo(z, x, y, u, v);
                    coordinates.push(lng);
                    coordinates.push(lat);
                }
                line_ends.push((coordinates.len() / 2) as u32);
            }
            start = end;
        }
        if line_ends.len() == prev_lines {
            continue;
        }

        let id = layer
            .property(&feature, "id")
            .or_else(|| layer.property(&feature, "route_id"))
            .map(|v| mvt_value_to_string(&v))
            .filter(|s| !s.is_empty())
            .or_else(|| feature.id.map(|i| i.to_string()))
            .unwrap_or_default();
        let activity_type = layer
            .property(&feature, "activity_type")
            .map(|v| mvt_value_to_string(&v))
            .unwrap_or_default();
        let username = layer
            .property(&feature, "username")
            .map(|v| mvt_value_to_string(&v))
            .unwrap_or_default();
        let display_name = layer
            .property(&feature, "display_name")
            .map(|v| mvt_value_to_string(&v))
            .unwrap_or_default();
        let distance_m = layer
            .property(&feature, "distance_m")
            .or_else(|| layer.property(&feature, "distance"))
            .and_then(|v| v.as_f64())
            .filter(|v| v.is_finite())
            .unwrap_or(0.0);
        let created_at = layer
            .property(&feature, "created_at")
            .map(|v| mvt_value_to_string(&v))
            .unwrap_or_default();

        if feature_count > 0 {
            metadata_json.push(',');
        }
        feature_count += 1;
        metadata_json.push_str("{\"id\":");
        push_json_string(&mut metadata_json, &id);
        metadata_json.push_str(",\"activityType\":");
        push_json_string(&mut metadata_json, &activity_type);
        metadata_json.push_str(",\"username\":");
        push_json_string(&mut metadata_json, &username);
        metadata_json.push_str(",\"displayName\":");
        push_json_string(&mut metadata_json, &display_name);
        metadata_json.push_str(",\"distanceM\":");
        use std::fmt::Write;
        let _ = write!(&mut metadata_json, "{distance_m}");
        metadata_json.push_str(",\"createdAt\":");
        push_json_string(&mut metadata_json, &created_at);
        metadata_json.push('}');

        feature_line_ends.push(line_ends.len() as u32);
    }
    metadata_json.push(']');

    DecodedMvtRouteTile {
        coordinates,
        line_ends,
        feature_line_ends,
        metadata_json,
        error: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn varint(mut v: u64, out: &mut Vec<u8>) {
        while v >= 0x80 {
            out.push((v as u8) | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
    }

    fn field_bytes(field: u32, payload: &[u8], out: &mut Vec<u8>) {
        varint(((field as u64) << 3) | 2, out);
        varint(payload.len() as u64, out);
        out.extend_from_slice(payload);
    }

    fn zz(v: i32) -> u64 {
        ((v << 1) ^ (v >> 31)) as u32 as u64
    }

    #[test]
    fn decodes_routes_mvt_linestring_feature() {
        let mut geometry = Vec::new();
        varint((1 << 3) | 1, &mut geometry); // MoveTo(1024, 1024)
        varint(zz(1024), &mut geometry);
        varint(zz(1024), &mut geometry);
        varint((1 << 3) | 2, &mut geometry); // LineTo(+2048, +1024)
        varint(zz(2048), &mut geometry);
        varint(zz(1024), &mut geometry);

        let mut feature = Vec::new();
        varint(1 << 3, &mut feature); // id = 99
        varint(99, &mut feature);
        field_bytes(2, &[0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5], &mut feature);
        varint(3 << 3, &mut feature); // LineString = 2
        varint(2, &mut feature);
        field_bytes(4, &geometry, &mut feature);

        let mut layer = Vec::new();
        field_bytes(1, b"routes_mvt", &mut layer);
        field_bytes(2, &feature, &mut layer);
        for key in ["id", "activity_type", "username", "display_name", "distance_m", "created_at"] {
            field_bytes(3, key.as_bytes(), &mut layer);
        }
        for val_str in ["r-42", "run", "alex", "Alex R.", "", "2026-06-01T12:00:00Z"] {
            let mut val = Vec::new();
            if val_str.is_empty() {
                // distance_m = 5240.5 (double field 3, wire 1)
                varint((3 << 3) | 1, &mut val);
                val.extend_from_slice(&5240.5_f64.to_le_bytes());
            } else {
                field_bytes(1, val_str.as_bytes(), &mut val);
            }
            field_bytes(4, &val, &mut layer);
        }

        let mut tile = Vec::new();
        field_bytes(3, &layer, &mut tile);

        let mut decoded = decode_mvt_route_tile(&tile, "routes_mvt", 12, 655, 1583);
        assert!(decoded.ok());
        assert!(decoded.error().is_empty());
        let coords = decoded.take_coordinates();
        assert_eq!(coords.len(), 4);
        assert_eq!(decoded.take_line_ends(), vec![2]);
        assert_eq!(decoded.take_feature_line_ends(), vec![1]);
        let meta = decoded.take_metadata_json();
        assert!(meta.contains("\"id\":\"r-42\""));
        assert!(meta.contains("\"activityType\":\"run\""));
        assert!(meta.contains("\"distanceM\":5240.5"));
    }
}
