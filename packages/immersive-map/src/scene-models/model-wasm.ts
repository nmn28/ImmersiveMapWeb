// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

/**
 * The main thread's access to `crates/model-wasm`: byte-exact RGBA8 PNG
 * decoding (`decodePngRgba`), glTF `EXT_meshopt_compression` decoding
 * (`decodeMeshoptBufferView`), and `.immkit` v1/v2 pack parsing/decoding.
 * Initialised once before the first frame alongside `initFrameWasm`.
 */

import init, {
  decodeImmKitV2Chunk as wasmDecodeImmKitV2Chunk,
  decodeMeshoptBufferView as wasmDecodeMeshoptBufferView,
  decodePngRgba as wasmDecodePngRgba,
  parseImmKitV1 as wasmParseImmKitV1,
  parseImmKitV2Directory as wasmParseImmKitV2Directory,
  parseImmKitV2Header as wasmParseImmKitV2Header,
} from "../wasm/model_wasm/model_wasm.js";

let ready: Promise<void> | undefined;
let initialised = false;

/** Loads `model_wasm` once on the main thread. */
export function initModelWasm(source?: BufferSource | URL | string): Promise<void> {
  ready ??= init(source === undefined ? undefined : { module_or_path: source }).then(() => {
    initialised = true;
  });
  return ready;
}

/** Whether `model_wasm` is loaded on the main thread. */
export function isModelWasmReady(): boolean {
  return initialised;
}

export function assertModelWasm(): void {
  if (!initialised) {
    throw new Error("the model Wasm module is not loaded: await initModelWasm() first");
  }
}

export interface DecodedPngRgba {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
}

/** Byte-exact RGBA8 PNG decode preserving unpremultiplied alpha channels. */
export function decodePngRgba(bytes: Uint8Array): DecodedPngRgba {
  assertModelWasm();
  return wasmDecodePngRgba(bytes) as DecodedPngRgba;
}

/** Pure-Rust glTF `EXT_meshopt_compression` bufferView decoder. */
export function decodeMeshoptBufferView(
  mode: string,
  filter: string,
  count: number,
  stride: number,
  bytes: Uint8Array,
): Uint8Array {
  assertModelWasm();
  return wasmDecodeMeshoptBufferView(mode, filter, count, stride, bytes);
}

/** Parses and validates a 32-byte `.immkit` v2 header into JSON. */
export function parseImmKitV2HeaderJson(bytes: Uint8Array): string {
  assertModelWasm();
  return wasmParseImmKitV2Header(bytes);
}

/** Parses and validates an `.immkit` v2 directory prefix into JSON. */
export function parseImmKitV2DirectoryJson(bytes: Uint8Array): string {
  assertModelWasm();
  return wasmParseImmKitV2Directory(bytes);
}

/** Decodes and validates one `.immkit` v2 module chunk (`codec == 0` raw or `1` deflate-raw). */
export function decodeImmKitV2Chunk(
  vertexCount: number,
  stdIndexCount: number,
  nightIndexCount: number,
  codec: number,
  chunkBytes: Uint8Array,
): Uint8Array {
  assertModelWasm();
  return wasmDecodeImmKitV2Chunk(vertexCount, stdIndexCount, nightIndexCount, codec, chunkBytes);
}

/** Parses and validates a legacy `.immkit` v1 pack buffer into module table JSON. */
export function parseImmKitV1Json(bytes: Uint8Array): string {
  assertModelWasm();
  return wasmParseImmKitV1(bytes);
}
