// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/// <reference types="node" />
// Node's fs reads the core's files: the package's own types are the browser's.

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import { immersiveMapVersion } from "../version.ts";
import { StyleFileError, checkStyleFileSettings, dayStyleFile, decodeStyleFile, encodeStyleFile, nightStyleFile, readStyleFile, styleFileSchema, writeStyleFile } from "./index.ts";
import type { StyleFileSettings } from "./index.ts";
import { cameraBounds, daySettings, elasticEdge, nightSettings } from "../testing/day-settings.ts";

// The core's files (crates/map-style-file), which core-sync copies here: its example, and the settings of the day and the night.
const exampleFile = new Uint8Array(readFileSync(new URL("./testdata/example.imstyle", import.meta.url)));
const settingsOf = (name: string) => JSON.parse(readFileSync(new URL(`./testdata/${name}.json`, import.meta.url), "utf8")) as StyleFileSettings;
const exampleSettings = settingsOf("example");
const dayFileSettings = settingsOf("day");

/** The day's settings with the value at the path changed, or left out for `undefined`. */
function dayWith(path: readonly string[], value: unknown): StyleFileSettings {
  const settings = structuredClone(dayFileSettings) as Record<string, unknown>;
  let at = settings;
  for (const key of path.slice(0, -1)) at = at[key] as Record<string, unknown>;
  const last = path[path.length - 1]!;
  if (value === undefined) delete at[last];
  else at[last] = value;
  return settings;
}

function problemsOf(settings: StyleFileSettings): string[] {
  return checkStyleFileSettings(settings).map((p) => `${p.path}: ${p.message}`);
}

/** Settings far from the day's in every kind of value the schema has. */
const varied = nightSettings
  .shadows({ strength: { 14: 0, 15.5: 0.4 } })
  .groundRelief({ exaggeration: 1.8 })
  .cameraBounds(
    cameraBounds({
      southWest: { latitude: 55.57, longitude: 37.36 },
      northEast: { latitude: 55.92, longitude: 37.86 },
      edgeBehavior: elasticEdge({ maximumStretch: 150 }),
    }),
  )
  .edit((s) => {
    s.scene.fog.skyColor = [0.1, 0.2, 0.3];
    s.scene.groundFog.color = [0.5, 0.5, 0.6];
    s.tiles.network.tileRequestHeaders = { Authorization: "Bearer x", "X-App": "studio" };
    s.attribution.position = "topLeading";
    s.pins.size = 128;
    s.pins.shape = { kind: "paths", paths: ["M0 0H1V1H0Z"], anchor: { x: 0.5, y: 1 }, pictureArea: { x: 0, y: 0, width: 1, height: 0.9 } };
    s.modelArchive.archiveURL = null;
    s.mapStyle.theme.labels.city.fillColor = { 0: [0, 0, 0], 5: [1, 1, 1], 7: [0.5, 0, 0.5], interpolation: "step" };
    s.mapStyle.theme.layers.ice = { 4.5: [0.9, 0.9, 1, 1] };
    s.mapStyle.theme.labelOpacity.pois = { 14: 0.5, 16: 1, interpolation: "linear" };
  });

describe("the style files the engine ships", () => {
  it("the day and the night are whole files that load", () => {
    for (const [name, file] of [
      ["day", dayStyleFile],
      ["night", nightStyleFile],
    ] as const) {
      const contents = decodeStyleFile(file);
      expect(checkStyleFileSettings(contents.settings), `${name}: every setting is there and in its range`).toEqual([]);
      expect(contents.settings, `${name}: the file is the core's`).toEqual(settingsOf(name));
      const settings = ImmersiveMapSettings.fromStyleFile(file);
      expect(settings.data, `${name}: the settings are the file's and nothing else`).toEqual(contents.settings);
      expect(readStyleFile(file).settings.equals(settings)).toBe(true);
    }
  });

  it("the night differs from the day", () => {
    expect(nightSettings.equals(daySettings)).toBe(false);
    expect(nightSettings.data.mapStyle.theme.layers.land).not.toEqual(daySettings.data.mapStyle.theme.layers.land);
  });

  it("the day writes the system's language for the labels", () => {
    expect(daySettings.data.labels.language).toBeNull();
  });
});

describe("the .imstyle file", () => {
  it("reads the core's example as the core does, and writes it to the same bytes", () => {
    const contents = decodeStyleFile(exampleFile);
    expect(contents.engineVersion).toBe("0.5.0");
    expect(contents.settings).toEqual(exampleSettings);
    expect(encodeStyleFile({ engineVersion: "0.5.0", settings: exampleSettings, assets: [] })).toEqual(exampleFile);
  });

  it("holds every setting", () => {
    const written = decodeStyleFile(daySettings.toStyleFile());
    expect(written.settings).toEqual(dayFileSettings);
    expect(written.engineVersion).toBe(immersiveMapVersion);
  });

  it("gives back the settings it was written of", () => {
    const back = ImmersiveMapSettings.fromStyleFile(varied.toStyleFile());
    expect(back.equals(varied)).toBe(true);
    const assets = [{ name: "pin.png", mediaType: "image/png", data: new Uint8Array([1, 2, 3]) }];
    const file = readStyleFile(writeStyleFile(varied, { assets }));
    expect(file.settings.equals(varied)).toBe(true);
    expect(file.assets).toEqual(assets);
    expect(file.engineVersion).toBe(immersiveMapVersion);
  });

  it("refuses a value out of its range, with its path, in the core's words", () => {
    expect(problemsOf(dayWith(["scene", "groundFog", "maximumOpacity"], { 8: 0, 10: 1.5 }))).toEqual(["scene.groundFog.maximumOpacity[zoom 10]: 1.5 is out of its range 0…1"]);
    expect(problemsOf(dayWith(["tiles", "groundRelief", "exaggeration"], -2))).toEqual(["tiles.groundRelief.exaggeration: -2 is out of its range: at least 0"]);
    expect(problemsOf(dayWith(["tiles", "groundRelief", "exaggeration"], Number.NaN))).toEqual(["tiles.groundRelief.exaggeration: NaN is not a finite number"]);
    expect(problemsOf(dayWith(["scene", "shadows", "strength"], {}))).toEqual(["scene.shadows.strength: a curve needs at least one stop"]);
    expect(problemsOf(dayWith(["scene", "shadows", "strength"], { 8: 0, interpolation: "bouncy" }))).toEqual(['scene.shadows.strength.interpolation: "bouncy" is not one of the values']);
    const water = ["mapStyle", "theme", "layers", "water"];
    expect(problemsOf(dayWith(water, { 5: [0, 0, 1, 1], 7: [0, 0, 1, 2] }))).toEqual(["mapStyle.theme.layers.water[zoom 7].a: 2 is out of its range 0…1"]);
    expect(problemsOf(dayWith(water, { 5: [0, 0, 1, 1], interpolation: "geometric" }))).toEqual(["mapStyle.theme.layers.water.interpolation: a colour does not run geometrically"]);
    expect(problemsOf(dayWith(["scene", "fogg"], {}))).toEqual(["scene.fogg: no such setting"]);
    const bad = daySettings.edit((s) => {
      s.scene.fog.skyColor = [0.2, -0.1, 0.5];
    });
    expect(() => bad.toStyleFile()).toThrow(StyleFileError);
    try {
      bad.toStyleFile();
    } catch (error) {
      expect((error as StyleFileError).problems).toEqual([{ path: "scene.fog.skyColor.g", message: "-0.1 is out of its range 0…1" }]);
    }
  });

  it("refuses what is not a style file, and a later layout", () => {
    expect(() => decodeStyleFile(new TextEncoder().encode('{"scene":{}}'))).toThrow("not an .imstyle file");
    const later = daySettings.toStyleFile().slice();
    expect([...later.subarray(4, 6)]).toEqual([0x08, 3]);
    later[5] = 4;
    expect(() => decodeStyleFile(later)).toThrow("of format 4");
    expect(() => decodeStyleFile(exampleFile.subarray(0, 40))).toThrow("damaged");
  });

  it("refuses a file that leaves a setting out", () => {
    expect(problemsOf(dayWith(["scene", "fog", "skyColor"], undefined))).toEqual(["scene.fog.skyColor: missing: a file holds every setting"]);
    expect(problemsOf(dayWith(["pins"], undefined)).length, "a whole group left out").toBeGreaterThan(0);
    expect(problemsOf({}).length, "a file of nothing").toBeGreaterThan(0);
    expect(() => encodeStyleFile({ engineVersion: "0.5.0", settings: dayWith(["labels", "isEnabled"], undefined), assets: [] })).toThrow(StyleFileError);
    expect(() => new ImmersiveMapSettings(dayWith(["labels", "isEnabled"], undefined) as never).toStyleFile()).toThrow("labels.isEnabled: missing: a file holds every setting");
  });
});

describe("the .imstyle schema", () => {
  it("has every setting of the engine, and none it does not have", () => {
    const missing: string[] = [];
    const stale: string[] = [];
    const walk = (messageName: string, value: unknown, path: string) => {
      const message = styleFileSchema.messages[messageName];
      if (!message || value === null || typeof value !== "object") return;
      if (message.union) {
        const { kind, ...rest } = value as { kind: string };
        const variant = message.fields.find((f) => f.variant === kind);
        if (!variant) missing.push(`${path} kind ${kind}`);
        else walk(variant.ref!, rest, path);
        return;
      }
      if (messageName.endsWith("List")) {
        (value as unknown[]).forEach((item, i) => walk(message.fields[0]!.ref!, item, `${path}[${i}]`));
        return;
      }
      if (Array.isArray(value) || ["ZoomCurve", "RgbCurve", "RgbaCurve", "NumberMap", "StringMap"].includes(messageName)) return;
      const keys = new Set(Object.keys(value));
      for (const field of message.fields) {
        if (!keys.has(field.key)) stale.push(`${path}.${field.key}`);
        else if (field.type === "message") walk(field.ref!, (value as Record<string, unknown>)[field.key], `${path}.${field.key}`);
      }
      for (const key of keys) if (!message.fields.some((f) => f.key === key)) missing.push(`${path}.${key}`);
    };
    for (const settings of [daySettings, nightSettings, varied, daySettings.mountainGroundFog({ isEnabled: true })]) {
      walk("Settings", settings.data, "");
    }
    expect(missing, "settings of the engine the schema lacks: add them to ImmersiveMapCore's crates/map-style-file/proto").toEqual([]);
    expect(stale, "settings of the schema the engine lacks").toEqual([]);
  });

  it("is the package's version in what it writes", () => {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as { version: string };
    expect(immersiveMapVersion).toBe(pkg.version);
  });
});
