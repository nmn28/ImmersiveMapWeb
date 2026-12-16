// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// The CPU side of the models' GPU contracts, Swift `SceneModelGPUStructLayoutTests`
// and `SceneModelGroundCutContractTests`: the per-draw records the TS code
// writes against the WGSL structs that read them, the vertex layouts, and
// the ground hole's stencil bit. A field added on one side fails here and not
// as a silently misplaced model.

import { describe, expect, test } from "vitest";
import { TileSourceStencilPriority } from "../tile/drawers/depth-rank.ts";
import { SceneModelSkinnedVertexLayout as AssetSkinnedVertexLayout, SceneModelVertexLayout as AssetVertexLayout } from "./asset/scene-model-asset-data.ts";
import {
  MODEL_TILE_DRAW_BYTES,
  MODEL_TILE_VERTEX_STRIDE,
  modelTileVertexLayout,
  SCENE_MODEL_DRAW_BYTES,
  SKINNED_SCENE_MODEL_DRAW_BYTES,
  SceneModelSkinnedVertexLayout,
  SceneModelVertexLayout,
} from "./pipelines/model-pipelines.ts";
import modelTileSource from "./shaders/model-tile.wgsl?raw";
import sceneModelSource from "./shaders/scene-model.wgsl?raw";
import skinnedSceneModelSource from "./shaders/scene-model-skinned.wgsl?raw";

/** The fields of a WGSL struct, `name: type` each, in order. */
function structFields(source: string, name: string): string[] {
  const start = source.indexOf(`struct ${name} {`);
  expect(start).toBeGreaterThanOrEqual(0);
  const body = source.slice(source.indexOf("{", start) + 1, source.indexOf("}", start));
  return body
    .split("\n")
    .map((line) => line.replace(/\/\/.*$/, "").trim())
    .filter((line) => line.length > 0)
    .map((line) => line.replace(/,$/, ""));
}

describe("the models' GPU contracts", () => {
  test("a model tile draw is 96 bytes: the matrix, depth bias, landmark lighting, and groundZ", () => {
    expect(structFields(modelTileSource, "ModelTileDraw")).toEqual([
      "model: mat4x4f",
      "depthBias: f32",
      "nightFactor: f32",
      "landmarkUplight: f32",
      "isLandmark: f32",
      "groundZ: f32",
      "padding0: f32",
      "padding1: f32",
      "padding2: f32",
    ]);
    expect(64 + 8 * 4).toBe(MODEL_TILE_DRAW_BYTES);
  });

  test("a scene model draw is a matrix, the ground plane, the base colour and padding", () => {
    expect(structFields(sceneModelSource, "SceneModelDraw")).toEqual(["model: mat4x4f", "groundSurface: vec4f", "groundUp: vec4f", "baseColor: vec4f", "padding: vec4f"]);
    expect(64 + 4 * 16).toBe(SCENE_MODEL_DRAW_BYTES);
  });

  test("a skinned scene model draw is 128 bytes with jointOffset, jointCount and padding", () => {
    expect(structFields(skinnedSceneModelSource, "SkinnedSceneModelDraw")).toEqual([
      "model: mat4x4f",
      "groundSurface: vec4f",
      "groundUp: vec4f",
      "baseColor: vec4f",
      "jointOffset: u32",
      "jointCount: u32",
      "pad0: u32",
      "pad1: u32",
    ]);
    expect(64 + 3 * 16 + 4 * 4).toBe(SKINNED_SCENE_MODEL_DRAW_BYTES);
  });

  test("the canonical scene model vertex is pinned, on both sides", () => {
    expect(SceneModelVertexLayout).toEqual({ stride: 32, normalOffset: 12, uvOffset: 24 });
    expect(AssetVertexLayout.stride).toBe(SceneModelVertexLayout.stride);
    expect(AssetVertexLayout.normalOffset).toBe(SceneModelVertexLayout.normalOffset);
    expect(AssetVertexLayout.uvOffset).toBe(SceneModelVertexLayout.uvOffset);
  });

  test("the canonical skinned scene model vertex is 56 bytes, pinned on both sides", () => {
    expect(SceneModelSkinnedVertexLayout).toEqual({ stride: 56, normalOffset: 12, uvOffset: 24, jointsOffset: 32, weightsOffset: 40 });
    expect(AssetSkinnedVertexLayout.stride).toBe(SceneModelSkinnedVertexLayout.stride);
    expect(AssetSkinnedVertexLayout.normalOffset).toBe(SceneModelSkinnedVertexLayout.normalOffset);
    expect(AssetSkinnedVertexLayout.uvOffset).toBe(SceneModelSkinnedVertexLayout.uvOffset);
    expect(AssetSkinnedVertexLayout.jointsOffset).toBe(SceneModelSkinnedVertexLayout.jointsOffset);
    expect(AssetSkinnedVertexLayout.weightsOffset).toBe(SceneModelSkinnedVertexLayout.weightsOffset);
  });

  test("a model tile vertex is the format's 16 bytes, including @location(5) nightLight at offset 14", () => {
    expect(MODEL_TILE_VERTEX_STRIDE).toBe(16);
    expect(modelTileVertexLayout.arrayStride).toBe(16);
    expect([...modelTileVertexLayout.attributes]).toEqual([
      { shaderLocation: 0, offset: 0, format: "unorm16x4" },
      { shaderLocation: 1, offset: 4, format: "unorm16x4" },
      { shaderLocation: 2, offset: 10, format: "snorm8x2" },
      { shaderLocation: 3, offset: 12, format: "snorm8" },
      { shaderLocation: 4, offset: 13, format: "uint8" },
      { shaderLocation: 5, offset: 14, format: "unorm8x2" },
    ]);
    expect(structFields(modelTileSource, "ModelTileVertexIn")).toEqual([
      "@location(0) position: vec4f",
      "@location(1) shortsFromFour: vec4f",
      "@location(2) normalXY: vec2f",
      "@location(3) normalZ: f32",
      "@location(4) layer: u32",
      "@location(5) nightLight: vec2f",
    ]);
  });

  test("the ground hole bit sits outside every other stencil use", () => {
    const bit = TileSourceStencilPriority.groundHoleBit;
    expect(bit & TileSourceStencilPriority.priorityMask).toBe(0);
    expect(bit & TileSourceStencilPriority.surfaceMaskBit).toBe(0);
    expect(bit.toString(2).replace(/0/g, "").length).toBe(1);
    // The stencil is eight bits.
    expect(bit).toBeLessThanOrEqual(0xff);
  });
});
