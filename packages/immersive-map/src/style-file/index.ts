// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The .imstyle file: the map's settings in one file, protobuf by the schema
// in ImmersiveMapCore (crates/map-style-file). It holds every setting of
// the map and is the one source of them: the engine holds no value of its
// own. The engine ships two, the day and the night (`dayStyleFile`,
// `nightStyleFile`), and any other is made in the studio
// (immersivemap.dev/studio/). An engine takes a file whole:
//
//   const settings = ImmersiveMapSettings.fromStyleFile(new Uint8Array(await response.arrayBuffer()));

import { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import { decodeStyleFile } from "./codec.ts";
import type { StyleFileAsset } from "./codec.ts";
import { ImmersiveMapStyleFileAssets } from "./assets.ts";

export { StyleFileError, checkStyleFileSettings, decodeStyleFile, encodeStyleFile, styleFileFormatVersion, styleFileMagic } from "./codec.ts";
export type { StyleFileAsset, StyleFileContents, StyleFileProblem, StyleFileSettings } from "./codec.ts";
export { styleFileSchema } from "./schema.ts";
export { styleFileApplyClass } from "./apply-class.ts";
export { dayStyleFile } from "./presets/day.ts";
export { nightStyleFile } from "./presets/night.ts";
export { endureStyleBytes } from "./presets/endure.ts";
export type { EndureStylePreset } from "./presets/endure.ts";
export { ImmersiveMapStyleFileAssets } from "./assets.ts";
// The comments of every setting, for an editor: a bundler leaves them out of a map that does not import them.
export { styleFileSchemaDocs } from "./schema-docs.ts";
export type {
  StyleFileApplyClass,
  StyleFileFieldType,
  StyleFileSchema,
  StyleFileSchemaDocs,
  StyleFileSchemaEnum,
  StyleFileSchemaField,
  StyleFileSchemaMessage,
} from "./schema-types.ts";

/** A style file read: its settings, and what else it holds. */
export interface ImmersiveMapStyleFile {
  readonly settings: ImmersiveMapSettings;
  /** The engine that wrote the file (`"0.5.0"`). */
  readonly engineVersion: string;
  readonly assets: readonly StyleFileAsset[];
}

/**
 * Reads a style file: its settings, the engine that wrote it and the files
 * it carries. Throws a `StyleFileError` for bytes that are not a style
 * file, another layout, a file that leaves a setting out, or values out of
 * their range, each problem with its path.
 */
export function readStyleFile(bytes: Uint8Array | ArrayBuffer): ImmersiveMapStyleFile {
  const contents = decodeStyleFile(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  ImmersiveMapStyleFileAssets.store(contents.assets);
  return { settings: ImmersiveMapSettings.from(contents.settings as never), engineVersion: contents.engineVersion, assets: contents.assets };
}

/**
 * Writes a style file of the settings: every one of them, with the assets
 * given. Throws a `StyleFileError` for a value out of its range.
 */
export function writeStyleFile(settings: ImmersiveMapSettings, options: { readonly assets?: readonly StyleFileAsset[] | undefined } = {}): Uint8Array {
  return settings.toStyleFile(options.assets ?? []);
}
