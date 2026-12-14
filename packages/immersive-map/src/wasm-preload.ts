// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

/**
 * Pre-fetches and warms the four WebAssembly binaries shipped by the package
 * (`frame_wasm`, `layer_wasm`, `model_wasm`, and `worker_wasm`) so first-frame
 * initialisation and tile worker startup avoid cold WASM fetch latency.
 */

import { ensureLayerWasmReady } from "./endure/endure-mvt-routes.ts";
import { initFrameWasm, isFrameWasmReady } from "./frame/frame-wasm.ts";
import { initModelWasm, isModelWasmReady } from "./scene-models/model-wasm.ts";

/** Shipped WebAssembly binary URLs resolved relative to the package root. */
export function mapWasmUrls(): {
  readonly frame: URL;
  readonly layer: URL;
  readonly model: URL;
  readonly worker: URL;
} {
  return {
    frame: new URL("./wasm/frame_wasm/frame_wasm_bg.wasm", import.meta.url),
    layer: new URL("./wasm/layer_wasm/layer_wasm_bg.wasm", import.meta.url),
    model: new URL("./wasm/model_wasm/model_wasm_bg.wasm", import.meta.url),
    worker: new URL("./wasm/worker_wasm/worker_wasm_bg.wasm", import.meta.url),
  };
}

let preloadPromise: Promise<void> | null = null;

async function warmFetchUrl(url: URL): Promise<void> {
  if (typeof fetch !== "function" || url.protocol === "file:") return;
  const response = await fetch(url);
  if (response.ok) {
    await response.arrayBuffer();
  }
}

/**
 * Pre-fetches and warms all four WebGPU runtime WASM modules (`frame_wasm`,
 * `layer_wasm`, `model_wasm`, and `worker_wasm`). Safe to call early on page
 * load and idempotent across repeated invocations; best-effort so offline/SSR
 * environments never throw.
 */
export function preloadMapWasm(): Promise<void> {
  if (preloadPromise !== null) return preloadPromise;
  const urls = mapWasmUrls();
  preloadPromise = Promise.allSettled([
    isFrameWasmReady() ? Promise.resolve() : initFrameWasm(urls.frame),
    isModelWasmReady() ? Promise.resolve() : initModelWasm(urls.model),
    ensureLayerWasmReady(),
    warmFetchUrl(urls.worker),
  ]).then(() => undefined);
  return preloadPromise;
}
