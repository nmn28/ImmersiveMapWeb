// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { endureAncientDarkStyleFileBase64 } from "./endure-ancient-dark-bytes.ts";
import { endureAncientLightStyleFileBase64 } from "./endure-ancient-light-bytes.ts";
import { endureDarkStyleFileBase64 } from "./endure-dark-bytes.ts";
import { endureLightStyleFileBase64 } from "./endure-light-bytes.ts";

/** Built-in Endure basemap visual presets matching `ImmersiveMapCore::EndureStylePreset`. */
export type EndureStylePreset = "light" | "dark" | "ancient-light" | "ancient-dark";

const cache = new Map<EndureStylePreset, Uint8Array>();

function decodeBase64(b64: string): Uint8Array {
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function base64ForPreset(preset: EndureStylePreset): string {
  switch (preset) {
    case "light":
      return endureLightStyleFileBase64;
    case "dark":
      return endureDarkStyleFileBase64;
    case "ancient-light":
      return endureAncientLightStyleFileBase64;
    case "ancient-dark":
      return endureAncientDarkStyleFileBase64;
  }
}

/**
 * Returns the validated binary `.imstyle` bytes for an Endure preset,
 * generated directly from `ImmersiveMapCore`'s `map_style_file::endure_style_bytes`
 * so Web and native/Android palettes are 100% bit-identical.
 */
export function endureStyleBytes(preset: EndureStylePreset): Uint8Array {
  let bytes = cache.get(preset);
  if (bytes === undefined) {
    bytes = decodeBase64(base64ForPreset(preset));
    cache.set(preset, bytes);
  }
  return bytes.slice();
}
