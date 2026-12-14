// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { existsSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { SceneModelSkinnedVertexLayout, SceneModelVertexLayout, type SceneModelAssetIO } from "./scene-model-asset-data.ts";
import { parseSceneModelAsset } from "./scene-model-asset-parser.ts";

const noopIO: SceneModelAssetIO<{ width: number; height: number; image: null }> = {
  fetchBytes: async () => {
    throw new Error("unexpected fetchBytes in test");
  },
  decodeImage: async () => ({ width: 1, height: 1, image: null }),
};

function buildGlb(doc: unknown, bin: Uint8Array): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(doc));
  const jsonPad = (4 - (jsonBytes.byteLength % 4)) % 4;
  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const totalLen = 12 + 8 + jsonBytes.byteLength + jsonPad + 8 + bin.byteLength + binPad;
  const out = new ArrayBuffer(totalLen);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  let off = 12;
  dv.setUint32(off, jsonBytes.byteLength + jsonPad, true);
  dv.setUint32(off + 4, 0x4e4f534a, true); // JSON
  u8.set(jsonBytes, off + 8);
  for (let i = 0; i < jsonPad; i++) u8[off + 8 + jsonBytes.byteLength + i] = 0x20;
  off += 8 + jsonBytes.byteLength + jsonPad;
  dv.setUint32(off, bin.byteLength + binPad, true);
  dv.setUint32(off + 4, 0x004e4942, true); // BIN
  u8.set(bin, off + 8);
  return out;
}

describe("glTF EXT_meshopt_compression + KHR_texture_transform", () => {
  test("applies KHR_texture_transform offset, scale, rotation, and texCoord override", async () => {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const uv0 = new Float32Array([0, 0, 0, 0, 0, 0]);
    const uv1 = new Float32Array([0.5, 0.25, 1.0, 0.0, 0.0, 1.0]);
    const bin = new Uint8Array(pos.byteLength + uv0.byteLength + uv1.byteLength);
    bin.set(new Uint8Array(pos.buffer), 0);
    bin.set(new Uint8Array(uv0.buffer), pos.byteLength);
    bin.set(new Uint8Array(uv1.buffer), pos.byteLength + uv0.byteLength);

    const doc = {
      asset: { version: "2.0" },
      extensionsRequired: ["KHR_texture_transform"],
      buffers: [{ byteLength: bin.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: uv0.byteLength },
        { buffer: 0, byteOffset: pos.byteLength + uv0.byteLength, byteLength: uv1.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 1, componentType: 5126, count: 3, type: "VEC2" },
        { bufferView: 2, componentType: 5126, count: 3, type: "VEC2" },
      ],
      materials: [
        {
          pbrMetallicRoughness: {
            baseColorTexture: {
              index: 0,
              texCoord: 0,
              extensions: {
                KHR_texture_transform: {
                  offset: [0.25, 0.5],
                  scale: [2.0, 0.5],
                  rotation: Math.PI / 2,
                  texCoord: 1,
                },
              },
            },
          },
        },
      ],
      textures: [{}],
      meshes: [
        {
          primitives: [
            {
              attributes: { POSITION: 0, TEXCOORD_0: 1, TEXCOORD_1: 2 },
              material: 0,
            },
          ],
        },
      ],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    };

    const asset = await parseSceneModelAsset({ bytes: buildGlb(doc, bin), url: "https://example.com/tex.glb", format: "glb" }, noopIO);
    expect(asset.meshes).toHaveLength(1);
    const verts = asset.meshes[0]!.vertices as Float32Array;
    // Vertex 0: uv1 = (0.5, 0.25), scale = (2, 0.5) => (1.0, 0.125), rot = +pi/2 => (0.125, -1.0), +offset (0.25, 0.5) => (0.375, -0.5)
    expect(verts[6]).toBeCloseTo(0.375, 5);
    expect(verts[7]).toBeCloseTo(-0.5, 5);
  });

  test("decodes EXT_meshopt_compression bufferView with fallback placeholder buffer", async () => {
    const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    // Minimal v1 TRIANGLES stream encoding triangle (0, 1, 2): header 0xe1, codetri 0xf0, 16-byte aux table (0x00).
    const meshoptTri = new Uint8Array(18);
    meshoptTri[0] = 0xe1;
    meshoptTri[1] = 0xf0;
    const bin = new Uint8Array(pos.byteLength + meshoptTri.byteLength);
    bin.set(new Uint8Array(pos.buffer), 0);
    bin.set(meshoptTri, pos.byteLength);

    const doc = {
      asset: { version: "2.0" },
      extensionsRequired: ["EXT_meshopt_compression"],
      buffers: [
        { byteLength: bin.byteLength },
        { byteLength: 6, extensions: { EXT_meshopt_compression: { fallback: true } } },
      ],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        {
          buffer: 1,
          byteOffset: 0,
          byteLength: 6,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: pos.byteLength,
              byteLength: meshoptTri.byteLength,
              byteStride: 2,
              count: 3,
              mode: "TRIANGLES",
            },
          },
        },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: "VEC3" },
        { bufferView: 1, componentType: 5123, count: 3, type: "SCALAR" },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    };

    const asset = await parseSceneModelAsset({ bytes: buildGlb(doc, bin), url: "https://example.com/meshopt.glb", format: "glb" }, noopIO);
    expect(asset.meshes).toHaveLength(1);
    expect([...asset.meshes[0]!.indices]).toEqual([0, 1, 2]);
  });

  test("decodes production prod_rigged.glb cleanly (52 joints, 60,056 verts) when fixture is present", async () => {
    const prodPath = "/Users/nicknelson/.gemini/antigravity-cli/brain/82f0e1cd-59eb-408c-affa-954668521c21/scratch/prod_rigged.glb";
    let raw: Buffer;
    try {
      if (!existsSync(prodPath)) return;
      raw = readFileSync(prodPath);
    } catch {
      return;
    }
    const ab = new Uint8Array(raw).buffer;
    const asset = await parseSceneModelAsset({ bytes: ab, url: "https://example.com/prod_rigged.glb", format: "glb" }, noopIO);
    expect(asset.jointCount).toBe(52);
    let totalVerts = 0;
    for (const mesh of asset.meshes) {
      totalVerts += mesh.isSkinned
        ? mesh.vertices.byteLength / SceneModelSkinnedVertexLayout.stride
        : mesh.vertices.byteLength / SceneModelVertexLayout.stride;
    }
    expect(totalVerts).toBe(60056);
    expect(asset.meshes.some((m) => m.isSkinned === true)).toBe(true);
  });
});
