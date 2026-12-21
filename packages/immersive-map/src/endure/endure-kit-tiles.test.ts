// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

import { deflateRawSync } from "node:zlib";
import { describe, expect, test } from "vitest";
import { ImmersiveMapEndureController } from "./endure-controller.ts";
import {
  computeKitTileDrawCount,
  ENDURE_KIT_TILE_INSTANCE_FLOATS,
  ENDURE_KIT_TILE_VERTEX_STRIDE,
  KIT_FULL_DENSITY_ZOOM,
  KIT_MAX_DRAW_DISTANCE_METRES,
  KIT_MINIMUM_ZOOM,
  kitTileAabbWithinDistance,
} from "./endure-kit-tiles.ts";

function fnv1a64(text: string): bigint {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const b of new TextEncoder().encode(text)) {
    hash ^= BigInt(b);
    hash = (hash * prime) & mask;
  }
  return hash;
}

function sampleVertices(): Float32Array {
  return new Float32Array([
    -2, -2, 0, 0, 0, 1, 0.1, 0.1,
     2, -2, 0, 0, 0, 1, 0.9, 0.1,
     2,  2, 4, 0, 0, 1, 0.9, 0.9,
    -2,  2, 4, 0, 0, 1, 0.1, 0.9,
  ]);
}

function buildImmKitV2(modules: readonly { id: string; vertices: Float32Array; stdIndices: Uint32Array; nightIndices: Uint32Array }[]): Uint8Array {
  const names = modules.map((m) => new TextEncoder().encode(m.id));
  const strParts: Uint8Array[] = [];
  const nameSpans: [number, number][] = [];
  let strCursor = 0;
  for (const n of names) {
    nameSpans.push([strCursor, n.byteLength]);
    strParts.push(n);
    strCursor += n.byteLength;
  }
  const stringTable = new Uint8Array(strCursor);
  let off = 0;
  for (const p of strParts) {
    stringTable.set(p, off);
    off += p.byteLength;
  }

  const encodedPayloads = modules.map((m) => {
    const vBytes = new Uint8Array(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
    const sBytes = new Uint8Array(m.stdIndices.buffer, m.stdIndices.byteOffset, m.stdIndices.byteLength);
    const nBytes = new Uint8Array(m.nightIndices.buffer, m.nightIndices.byteOffset, m.nightIndices.byteLength);
    const raw = new Uint8Array(vBytes.byteLength + sBytes.byteLength + nBytes.byteLength);
    raw.set(vBytes, 0);
    raw.set(sBytes, vBytes.byteLength);
    raw.set(nBytes, vBytes.byteLength + sBytes.byteLength);
    const comp = new Uint8Array(deflateRawSync(raw));
    return { raw, comp };
  });

  const strOffset = 8 + modules.length * 72;
  const dirUncompressed = strOffset + stringTable.byteLength;
  const align256 = (n: number) => (n % 256 === 0 ? n : n + (256 - (n % 256)));

  let firstPayloadOffset = 256;
  let dirComp = new Uint8Array(0);
  let offsets: number[] = [];
  for (;;) {
    const dirBuf = new ArrayBuffer(dirUncompressed);
    const dv = new DataView(dirBuf);
    dv.setUint32(0, strOffset, true);
    dv.setUint32(4, stringTable.byteLength, true);
    let cursor = firstPayloadOffset;
    offsets = [];
    for (let i = 0; i < modules.length; i++) {
      cursor = align256(cursor);
      offsets.push(cursor);
      const m = modules[i]!;
      const ep = encodedPayloads[i]!;
      cursor += ep.comp.byteLength;
      const at = 8 + i * 72;
      dv.setBigUint64(at, fnv1a64(m.id), true);
      dv.setUint32(at + 8, nameSpans[i]![0], true);
      dv.setUint32(at + 12, nameSpans[i]![1], true);
      dv.setBigUint64(at + 16, BigInt(offsets[i]!), true);
      dv.setUint32(at + 24, ep.comp.byteLength, true);
      dv.setUint32(at + 28, ep.raw.byteLength, true);
      dv.setUint32(at + 32, m.vertices.length / 8, true);
      dv.setUint32(at + 36, m.stdIndices.length, true);
      dv.setUint32(at + 40, m.nightIndices.length, true);
      dv.setUint32(at + 44, 1, true);
      dv.setFloat32(at + 48, -2, true);
      dv.setFloat32(at + 52, -2, true);
      dv.setFloat32(at + 56, 0, true);
      dv.setFloat32(at + 60, 2, true);
      dv.setFloat32(at + 64, 2, true);
      dv.setFloat32(at + 68, 4, true);
    }
    new Uint8Array(dirBuf, strOffset).set(stringTable);
    dirComp = new Uint8Array(deflateRawSync(new Uint8Array(dirBuf)));
    const minEnd = 32 + dirComp.byteLength;
    if (minEnd <= firstPayloadOffset) break;
    firstPayloadOffset = align256(minEnd);
  }

  const totalLen = offsets[offsets.length - 1]! + encodedPayloads[encodedPayloads.length - 1]!.comp.byteLength;
  const out = new Uint8Array(totalLen);
  const hdv = new DataView(out.buffer);
  out.set([0x49, 0x4d, 0x4b, 0x54], 0); // IMKT
  hdv.setUint32(4, 2, true);
  hdv.setUint32(8, modules.length, true);
  hdv.setUint32(12, 1, true);
  hdv.setUint32(16, 32, true);
  hdv.setUint32(20, dirComp.byteLength, true);
  hdv.setUint32(24, dirUncompressed, true);
  out.set(dirComp, 32);
  for (let i = 0; i < modules.length; i++) {
    out.set(encodedPayloads[i]!.comp, offsets[i]!);
  }
  return out;
}

function buildImmKitV1(id: string, vertices: Float32Array, stdIndices: Uint32Array): Uint8Array {
  const nameBytes = new TextEncoder().encode(id);
  const align256 = (n: number) => (n % 256 === 0 ? n : n + (256 - (n % 256)));
  const strOff = 24 + 64;
  const vOff = align256(strOff + nameBytes.byteLength);
  const sOff = align256(vOff + vertices.byteLength);
  const out = new Uint8Array(sOff + stdIndices.byteLength);
  const dv = new DataView(out.buffer);
  out.set([0x49, 0x4d, 0x4b, 0x54], 0);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, 1, true);
  dv.setUint32(12, strOff, true);
  dv.setUint32(16, nameBytes.byteLength, true);
  out.set(nameBytes, strOff);
  out.set(new Uint8Array(vertices.buffer, vertices.byteOffset, vertices.byteLength), vOff);
  out.set(new Uint8Array(stdIndices.buffer, stdIndices.byteOffset, stdIndices.byteLength), sOff);
  const at = 24;
  dv.setBigUint64(at, fnv1a64(id), true);
  dv.setUint32(at + 8, 0, true);
  dv.setUint32(at + 12, nameBytes.byteLength, true);
  dv.setUint32(at + 16, vOff, true);
  dv.setUint32(at + 20, vertices.length / 8, true);
  dv.setUint32(at + 24, sOff, true);
  dv.setUint32(at + 28, stdIndices.length, true);
  dv.setUint32(at + 32, 0, true);
  dv.setUint32(at + 36, 0, true);
  dv.setFloat32(at + 40, -2, true);
  dv.setFloat32(at + 44, -2, true);
  dv.setFloat32(at + 48, 0, true);
  dv.setFloat32(at + 52, 2, true);
  dv.setFloat32(at + 56, 2, true);
  dv.setFloat32(at + 60, 4, true);
  return out;
}

describe("Pack-building kits (IMKT v1/v2, refcounted LRU, thinning, 600 m cull)", () => {
  test("parses IMKT v2 header/directory, decodes chunks with zero kitCpuPackBytes", () => {
    const endure = new ImmersiveMapEndureController();
    const pack = buildImmKitV2([
      { id: "alpine_chalet", vertices: sampleVertices(), stdIndices: new Uint32Array([0, 1, 2]), nightIndices: new Uint32Array([0, 2, 3]) },
      { id: "alpine_barn", vertices: sampleVertices(), stdIndices: new Uint32Array([0, 1, 2, 0, 2, 3]), nightIndices: new Uint32Array(0) },
    ]);

    const hdr = endure.parseImmKitV2Header(pack.subarray(0, 32));
    expect(hdr.moduleCount).toBe(2);
    expect(hdr.dirOffset).toBe(32);
    expect(hdr.dirEndOffset).toBeGreaterThan(32);

    const dir = endure.parseImmKitV2Directory(pack.subarray(0, hdr.dirEndOffset));
    expect(dir.modules).toHaveLength(2);
    const chalet = dir.modules[0]!;
    expect(chalet.id).toBe("alpine_chalet");

    const chunk = pack.subarray(chalet.payloadOffset, chalet.payloadOffset + chalet.compressedBytes);
    const ok = endure.registerKitModuleImmKitV2Chunk(
      "alpine/chalet",
      "alpine_pal",
      chalet.vertexCount,
      chalet.stdIndexCount,
      chalet.nightIndexCount,
      chalet.moduleCodec,
      chunk,
    );
    expect(ok).toBe(true);
    expect(endure.hasKitModule("alpine/chalet")).toBe(true);

    const stats = endure.getGpuStats();
    expect(stats.kitCpuPackBytes).toBe(0);
    expect(stats.kitModuleCount).toBe(1);
    expect(stats.kitModuleBytes).toBe(4 * ENDURE_KIT_TILE_VERTEX_STRIDE + 3 * 4 + 3 * 4);
  });

  test("refcounted + drawn-this-frame LRU never evicts pinned or active-frame modules", () => {
    const endure = new ImmersiveMapEndureController();
    const verts = sampleVertices();
    const idx = new Uint32Array([0, 1, 2]);
    // Each module is 4*32 + 3*4 = 140 bytes.
    expect(endure.registerKitModule("mod_a", "pal", { vertices: verts, stdIndices: idx })).toBe(true);
    expect(endure.registerKitModule("mod_b", "pal", { vertices: verts, stdIndices: idx })).toBe(true);
    expect(endure.registerKitModule("mod_c", "pal", { vertices: verts, stdIndices: idx })).toBe(true);

    // Pin mod_a via a loaded tile, and mark mod_b drawn in frame 7.
    const inst = new Float32Array(ENDURE_KIT_TILE_INSTANCE_FLOATS);
    inst[0] = 1;
    inst[5] = 1;
    inst[10] = 1;
    endure.upsertKitTileInstances("15/1/2", {
      tileLat: 37.386,
      tileLng: -122.084,
      instances: inst,
      ranges: [{ moduleKey: "mod_a", firstInstance: 0, instanceCount: 1 }],
    });
    endure.kitTiles.beginFrame(7);
    endure.kitTiles.markModuleDrawn("mod_b", 7);

    // Shrink budget to 150 bytes (fits only 1 module): mod_c is unreferenced and not drawn -> evicted,
    // while mod_a (refcount=1) and mod_b (drawn in frame 7) stay resident!
    endure.setKitMeshBudgetBytes(150);
    expect(endure.hasKitModule("mod_a")).toBe(true);
    expect(endure.hasKitModule("mod_b")).toBe(true);
    expect(endure.hasKitModule("mod_c")).toBe(false);
    expect(endure.getGpuStats().kitModuleEvictionsTotal).toBe(1);
    expect(endure.getGpuStats().kitModuleRefcountedCount).toBe(1);

    // Advance to frame 8 and unpin mod_a: both mod_a and mod_b can now be evicted down to budget.
    endure.kitTiles.beginFrame(8);
    endure.removeKitTileInstances("15/1/2");
    expect(endure.getGpuStats().kitModuleRefcountedCount).toBe(0);
    expect(endure.getGpuStats().kitModuleCount).toBe(1);
    expect(endure.getGpuStats().kitModuleEvictionsTotal).toBe(2);

    // D-06: Installing a brand-new refcount=0 module when already at/over budget must NEVER self-evict it.
    endure.setKitMeshBudgetBytes(100);
    expect(endure.registerKitModule("mod_fresh", "pal", { vertices: verts, stdIndices: idx })).toBe(true);
    expect(endure.hasKitModule("mod_fresh")).toBe(true);
  });

  test("legacy IMKT v1 load/register/unload tracks kitCpuPackBytes accurately", () => {
    const endure = new ImmersiveMapEndureController();
    const v1 = buildImmKitV1("shed_01", sampleVertices(), new Uint32Array([0, 1, 2]));
    expect(endure.loadKitPackImmKit("pack_v1", v1)).toBe(1);
    expect(endure.hasKitPackImmKit("pack_v1")).toBe(true);
    expect(endure.getGpuStats().kitCpuPackBytes).toBe(v1.byteLength);

    expect(endure.registerKitModuleFromImmKit("pack_v1", "shed_01", "v1/shed", "pal_v1")).toBe(true);
    expect(endure.hasKitModule("v1/shed")).toBe(true);

    endure.unloadKitPackImmKit("pack_v1");
    expect(endure.hasKitPackImmKit("pack_v1")).toBe(false);
    expect(endure.getGpuStats().kitCpuPackBytes).toBe(0);
  });

  test("thinning and 600 m AABB distance culling match tree-pattern rules", () => {
    expect(computeKitTileDrawCount(100, KIT_MINIMUM_ZOOM - 0.1)).toBe(0);
    expect(computeKitTileDrawCount(100, KIT_FULL_DENSITY_ZOOM)).toBe(100);
    expect(computeKitTileDrawCount(100, KIT_FULL_DENSITY_ZOOM - 1)).toBe(50);
    expect(computeKitTileDrawCount(100, KIT_MINIMUM_ZOOM)).toBe(25);

    expect(
      kitTileAabbWithinDistance(0, 0, 0, 1, [-10, -10, 0], [10, 10, 20], 500, 0, 0, 1, KIT_MAX_DRAW_DISTANCE_METRES),
    ).toBe(true);
    expect(
      kitTileAabbWithinDistance(0, 0, 0, 1, [-10, -10, 0], [10, 10, 20], 650, 0, 0, 1, KIT_MAX_DRAW_DISTANCE_METRES),
    ).toBe(false);
  });
});
