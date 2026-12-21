// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! The binding of what a frame does with the building tiles
//! (`map_frame::buildings`): which tiles it wants and draws, in which
//! quarters, the roofs over a point of the ground, the trees off those
//! roofs, and a tile's indices without the buildings a model stands in for.
//! The squares and the draws cross as flat Int32Arrays, whose records
//! `map_frame::buildings::coverage` states. The TypeScript side is
//! packages/immersive-map/src/buildings.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use map_frame::buildings::coverage::{self, BuildingPlacement};
use map_frame::buildings::{hidden, roofs, trees};
use map_frame::planner::{Slot, T};
use tile_parse::buildings::packing::{IndexRun, ModelRanges};
use tile_parse::buildings::roofs::BuildingRoofs;
use wasm_bindgen::prelude::*;

/// The coarsest tile zoom whose buildings rise, for a camera that raises them from `minimum_zoom` on.
#[wasm_bindgen(js_name = coarsestRaisedBuildingZoom)]
pub fn coarsest_raised_building_zoom(minimum_zoom: f64) -> i32 {
    coverage::coarsest_raised_zoom(minimum_zoom)
}

/// The building tiles under the frame's targets, in their order, each once.
#[wasm_bindgen(js_name = wantedBuildingTiles)]
pub fn wanted_building_tiles(targets: &[i32], on_flat_map: bool) -> Vec<i32> {
    coverage::wanted_flat(targets, on_flat_map)
}

/// The frame's draws. `states` is a byte for each wanted square (0 on the
/// GPU, 1 known to be empty, 2 not in), `shown` the squares the last frame
/// drew, `held` every building tile on the GPU.
#[wasm_bindgen(js_name = placeBuildingTiles)]
pub fn place_building_tiles(wanted: &[i32], states: &[u8], shown: &[i32], held: &[i32]) -> Vec<i32> {
    coverage::placements_flat(wanted, states, shown, held)
}

/// What the main thread reads of a building tile on the CPU: its roofs and
/// where the buildings of each model lie in its indices.
#[wasm_bindgen]
pub struct BuildingTileContents {
    roofs: Arc<BuildingRoofs>,
    model_ranges: ModelRanges,
    feature_id_ranges: BTreeMap<u64, Vec<IndexRun>>,
    quarter_index_starts: Vec<u32>,
    index_count: u32,
}

/// A tile's indices without the buildings of the drawn models.
#[wasm_bindgen]
pub struct BuildingIndexLayout {
    inner: hidden::WorkingLayout,
}

#[wasm_bindgen]
impl BuildingIndexLayout {
    /// The copy that fills the working buffer, four words a run: the first
    /// index written, the first index read, the count and a zero
    /// (building-index-copy.wgsl).
    #[wasm_bindgen(getter)]
    pub fn runs(&self) -> Vec<u32> {
        let mut written = 0;
        self.inner
            .segments
            .iter()
            .flatten()
            .flat_map(|&(start, end)| {
                let run = [written, start, end - start, 0];
                written += end - start;
                run
            })
            .collect()
    }

    /// Where each quarter starts in the working buffer, the count last. Empty for a tile kept whole.
    #[wasm_bindgen(getter, js_name = quarterStarts)]
    pub fn quarter_starts(&self) -> Vec<u32> {
        self.inner.quarter_starts.clone()
    }

    /// The indices the buffer holds, zero when every building is hidden.
    #[wasm_bindgen(getter, js_name = indexCount)]
    pub fn index_count(&self) -> u32 {
        self.inner.index_count
    }
}

#[wasm_bindgen]
impl BuildingTileContents {
    /// `roofs` is the tile's roofs as the worker wrote them, `model_ranges` the
    /// metadata's `modelRanges` as JSON, and optional `feature_id_ranges` the
    /// metadata's `featureIdRanges` as JSON. None when any cannot be read.
    pub fn read(
        roofs: &[u8],
        model_ranges: &str,
        quarter_index_starts: Vec<u32>,
        index_count: u32,
        feature_id_ranges: Option<String>,
    ) -> Option<BuildingTileContents> {
        let roofs = Arc::new(BuildingRoofs::from_bytes(roofs)?);
        let model_ranges = serde_json::from_str(model_ranges).ok()?;
        let feature_id_ranges = match feature_id_ranges.as_deref() {
            Some(json) if !json.is_empty() => serde_json::from_str(json).ok()?,
            _ => BTreeMap::new(),
        };
        Some(BuildingTileContents { roofs, model_ranges, feature_id_ranges, quarter_index_starts, index_count })
    }

    /// The indices to draw when the buildings of `models` are left out, none
    /// when the tile has none of them and draws its own.
    #[wasm_bindgen(js_name = withoutModels)]
    pub fn without_models(&self, models: Vec<String>) -> Option<BuildingIndexLayout> {
        let models: BTreeSet<String> = models.into_iter().collect();
        let runs = hidden::index_runs(&self.model_ranges, self.index_count, &models)?;
        Some(BuildingIndexLayout { inner: hidden::working_layout(&runs, &self.quarter_index_starts) })
    }

    /// The indices to draw when both the buildings of `models` and `feature_ids`
    /// are left out, none when the tile has none of them and draws its own.
    #[wasm_bindgen(js_name = withoutModelsAndFeatureIds)]
    pub fn without_models_and_feature_ids(&self, models: Vec<String>, feature_ids: Vec<u64>) -> Option<BuildingIndexLayout> {
        let models: BTreeSet<String> = models.into_iter().collect();
        let feature_ids: BTreeSet<u64> = feature_ids.into_iter().collect();
        let runs = hidden::index_runs_combined(&self.model_ranges, &self.feature_id_ranges, self.index_count, &models, &feature_ids)?;
        Some(BuildingIndexLayout { inner: hidden::working_layout(&runs, &self.quarter_index_starts) })
    }
}

/// A map tile's trees off the buildings.
#[wasm_bindgen]
pub struct ClearedTrees {
    inner: trees::ClearedTrees,
}

#[wasm_bindgen]
impl ClearedTrees {
    #[wasm_bindgen(getter)]
    pub fn instances(&self) -> Vec<u8> {
        self.inner.instances.clone()
    }

    #[wasm_bindgen(getter, js_name = quarterStarts)]
    pub fn quarter_starts(&self) -> Vec<u32> {
        self.inner.quarter_starts.clone()
    }
}

/// The roofs of the buildings a frame draws (`map_frame::buildings::roofs`).
#[wasm_bindgen]
#[derive(Default)]
pub struct BuildingRoofCoverage {
    inner: roofs::BuildingRoofCoverage,
}

#[wasm_bindgen]
impl BuildingRoofCoverage {
    #[wasm_bindgen(constructor)]
    pub fn new() -> BuildingRoofCoverage {
        BuildingRoofCoverage::default()
    }

    /// Lets go of the last frame's buildings.
    pub fn clear(&mut self) {
        self.inner = roofs::BuildingRoofCoverage::new();
    }

    #[wasm_bindgen(getter, js_name = isEmpty)]
    pub fn is_empty(&self) -> bool {
        self.inner.is_empty()
    }

    /// Adds a drawn tile, risen by `rise`, 0 for one lying flat. `id` is the
    /// host's, another one for each tile that landed.
    #[allow(clippy::too_many_arguments)]
    pub fn add(&mut self, z: i32, x: i32, y: i32, quarters: u8, id: u32, contents: &BuildingTileContents, rise: f32) {
        // The world copies of a tile share its ground, so the copy drawn says nothing here.
        let placement = BuildingPlacement { place_in: Slot { tile: T { z, x, y }, wrap: 0 }, quarters };
        self.inner.add(&placement, u64::from(id), &contents.roofs, rise);
    }

    /// How high a label naming the building `feature_id` stands at `(u, v)`
    /// of the map tile, v from the north edge, in that tile's units. Zero
    /// where no building of that name draws.
    #[wasm_bindgen(js_name = roofOfLabel)]
    pub fn roof_of_label(&self, feature_id: u64, z: i32, x: i32, y: i32, u: f32, v: f32) -> f32 {
        self.inner.roof_of_label(feature_id, T { z, x, y }, [u, v])
    }

    /// The building tiles drawn over a map tile's ground, an id and its quarters each, in the order of the ids.
    pub fn sources(&self, z: i32, x: i32, y: i32) -> Vec<u32> {
        self.inner.sources(T { z, x, y }).iter().flat_map(|source| [source.id as u32, u32::from(source.quarters)]).collect()
    }

    /// The trees of a map tile that stand in no building, none when the tile's own draw as they are.
    #[wasm_bindgen(js_name = treesOffBuildings)]
    pub fn trees_off_buildings(&self, z: i32, x: i32, y: i32, instances: &[u8], quarter_starts: &[u32]) -> Option<ClearedTrees> {
        trees::trees_off_buildings(T { z, x, y }, instances, quarter_starts, &self.inner).map(|inner| ClearedTrees { inner })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_layout_is_the_copy_the_shader_reads() {
        let roofs = BuildingRoofs::default().to_bytes();
        let contents = BuildingTileContents::read(&roofs, r#"{"mall":[[0,6]],"tower":[[9,12]]}"#, Vec::new(), 18, None).expect("a tile");
        assert!(contents.without_models(vec!["theatre".into()]).is_none(), "the tile has none of its buildings");
        let layout = contents.without_models(vec!["tower".into()]).expect("a layout");
        assert_eq!(layout.runs(), [0, 0, 9, 0, 9, 12, 6, 0]);
        assert_eq!(layout.index_count(), 15);
        assert!(layout.quarter_starts().is_empty());
    }

    #[test]
    fn feature_id_ranges_strip_osm_buildings_alongside_models() {
        let roofs = BuildingRoofs::default().to_bytes();
        let contents = BuildingTileContents::read(
            &roofs,
            r#"{"mall":[[0,6]]}"#,
            Vec::new(),
            18,
            Some(r#"{"308145178":[[6,12]]}"#.into()),
        )
        .expect("a tile");
        assert!(contents.without_models_and_feature_ids(vec![], vec![999]).is_none());
        let layout = contents.without_models_and_feature_ids(vec!["mall".into()], vec![308_145_178]).expect("combined layout");
        assert_eq!(layout.runs(), [0, 12, 6, 0]);
        assert_eq!(layout.index_count(), 6);
    }

    #[test]
    fn a_tile_that_cannot_be_read_is_refused() {
        let roofs = BuildingRoofs::default().to_bytes();
        assert!(BuildingTileContents::read(&roofs, "[", Vec::new(), 0, None).is_none());
        assert!(BuildingTileContents::read(&[1], "{}", Vec::new(), 0, None).is_none());
    }
}
