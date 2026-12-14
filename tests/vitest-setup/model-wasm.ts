// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

// Vitest setup: loads model_wasm from disk before any test runs, matching
// frame-wasm.ts and layer-wasm.ts.

import { readFile } from "node:fs/promises";
import { initModelWasm } from "../../packages/immersive-map/src/scene-models/model-wasm.ts";

await initModelWasm(await readFile(new URL("../../packages/immersive-map/src/wasm/model_wasm/model_wasm_bg.wasm", import.meta.url)));
