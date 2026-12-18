// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! The per-frame logic the main thread runs in Wasm, where the measurements
//! found it faster than TypeScript: the tile placement planner, the label
//! collision solve, the pin collision layout, the frame's tile coverage and
//! the tile grid's frame, what a frame does with the building tiles, which
//! trees stand where, and the bookkeeping of the atlas of the glyphs drawn
//! as the map shows them. The logic is the `map-frame`,
//! `map-visibility` and `text-layout` crates of ImmersiveMapCore, shared
//! with the other hosts, and this module is their binding to JavaScript.

pub mod buildings;
pub mod collisions;
pub mod coverage;
pub mod glyph_atlas;
pub mod pins;
pub mod planner;
pub mod retry;
pub mod palette;
pub mod road_labels;
pub mod tile_grid;
pub mod trees;

pub use planner::plan_placements;
