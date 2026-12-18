// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

//! The binding of which trees stand where (`map_frame::trees`). A kind
//! crosses as its number (`TreeKind`), and the share of a tile's trees as
//! the shader takes it: 0 for all of them, else one more than the side. The
//! TypeScript side is packages/immersive-map/src/tile/trees/tree-zones.ts.

use map_frame::trees;
use wasm_bindgen::prelude::*;

/// The zone table, read once.
#[wasm_bindgen]
pub struct TreeZones {
    inner: trees::TreeZones,
}

#[wasm_bindgen]
impl TreeZones {
    /// Reads `tree_zones.imtz`, none when the bytes are not a whole table.
    pub fn read(bytes: &[u8]) -> Option<TreeZones> {
        trees::TreeZones::read(bytes).map(|inner| TreeZones { inner })
    }

    /// The kinds a tile's trees are of, a kind and its share each.
    pub fn stands(&self, z: i32, x: i32, y: i32) -> Vec<u32> {
        self.inner
            .kinds(z, x, y)
            .iter()
            .flat_map(|&(kind, share)| {
                let share = match share {
                    trees::TreeShare::All => 0,
                    trees::TreeShare::Side(side) => 1 + side,
                };
                [kind as u32, share]
            })
            .collect()
    }
}
