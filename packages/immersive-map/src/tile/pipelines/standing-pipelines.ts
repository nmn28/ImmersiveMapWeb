// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The pipelines of what stands on the flat map: the Swift
 * `ExtrudedTilePipeline` (the buildings into the world pass and depth-only
 * into the shadow map) and `TreePipeline` (the trees and their shadows),
 * with the depth-stencil states of `SharedRenderResources` they draw under:
 *
 * - the buildings and the trees: the scene depth (less-equal, written), and
 *   the surface mask bit raised where they land (`extrudedStencilTestState`),
 *   so nothing lying on the ground paints over them;
 * - the casters: the scene depth into the shadow map's depth16unorm slice;
 * - the trees' shadows: none. Each is the tree's model laid flat on the
 *   ground along the sun's rays, written into the ground shadow mask's pass,
 *   the darker of it and what the mask has (a minimum blend).
 *
 * Their frame group (`standingFrameLayout`, tile/shaders/standing-frame.wgsl)
 * holds the camera, the fog, the shadows and the trees' frame. The draws
 * read the shared per-draw records (`drawLayout`), the trees'
 * tile a dynamic uniform offset each (their instance index is the tree's).
 */

import { EXTRUDED_VERTEX_STRIDE } from "../../buildings/building-tile-format.ts";
import groundFog from "../../ground-fog/shaders/ground-fog.wgsl?raw";
import shadowLibrary from "../../shadows/shaders/shadow.wgsl?raw";
import { colorCurveValue } from "../../configuration/zoom-curve.ts";
import type { ImmersiveMapTreePalette } from "../../style/theme.ts";
import { GroundShadowMask } from "../../shadows/ground-shadow-mask.ts";
import { ShadowCascadeAtlas } from "../../shadows/shadow-cascade-atlas.ts";
import standingFrame from "../shaders/standing-frame.wgsl?raw";
import extruded from "../shaders/tile-extruded.wgsl?raw";
import trees from "../shaders/trees.wgsl?raw";
import { TileSourceStencilPriority } from "../drawers/depth-rank.ts";
import { TreeModelContents } from "../trees/tree-model.ts";
import type { TilePipelineContext } from "./tile-pipeline.ts";
import { stageEntry } from "../../render/core/stage-constants.ts";
import { TILE_PALETTE_COLOR_BYTES } from "../palette/tile-palette-layout.ts";
import { ArenaStride } from "../store/tile-gpu.ts";

/** The 16-byte tree instance of the arena (the Swift `TreeInstance`). */
export const TREE_INSTANCE_STRIDE = 16;
/** One tree tile's uniform slot: the dynamic offsets' alignment. */
export const TREE_TILE_SLOT_BYTES = 256;
/**
 * One draw of a tile's trees (trees.wgsl `TreeTile`), of one kind: the
 * tile's matrix, the height scale, which of the tile's trees are the kind's,
 * and the kind's colours.
 */
export const TreeTileUniformLayout = {
  byteLength: 128,
  matrix: 0,
  heightScale: 64,
  share: 68,
  crownColor: 80,
  crownShadeColor: 96,
  trunkColor: 112,
} as const;

/** The trees' frame uniform (standing-frame.wgsl `TreeFrame`): the direction towards the light. */
export const TreeFrameUniformLayout = {
  byteLength: 16,
  lightDirection: 0,
} as const;

/**
 * The extruded vertex: the position fetched as four sint16 (the fourth
 * unused), the normal as snorm8, the style index and the building's ordinal
 * in its tile, which the relief lifts the building by.
 */
const extrudedVertexLayout: GPUVertexBufferLayout = {
  arrayStride: EXTRUDED_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "sint16x4" },
    { shaderLocation: 1, offset: 6, format: "snorm8x2" },
    { shaderLocation: 2, offset: 8, format: "snorm8" },
    { shaderLocation: 3, offset: 9, format: "uint8" },
    { shaderLocation: 4, offset: 10, format: "uint16" },
  ],
};

const extrudedCasterVertexLayout: GPUVertexBufferLayout = {
  arrayStride: EXTRUDED_VERTEX_STRIDE,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "sint16x4" },
    { shaderLocation: 4, offset: 10, format: "uint16" },
  ],
};

/** The buildings' lift uniform (tile-extruded.wgsl `BuildingLift`): the world units a metre rises by, the datum, the strength. */
export const BUILDING_LIFT_UNIFORM_BYTES = 16;

/** The model file's 20-byte vertex (`TreeModelContents`): the position, the normal and the shading. */
const treeModelVertexLayout: GPUVertexBufferLayout = {
  arrayStride: TreeModelContents.vertexStride,
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x3" },
    { shaderLocation: 1, offset: 12, format: "snorm8x4" },
    { shaderLocation: 2, offset: 16, format: "unorm8x4" },
  ],
};

const treeInstanceLayout: GPUVertexBufferLayout = {
  arrayStride: TREE_INSTANCE_STRIDE,
  stepMode: "instance",
  attributes: [
    { shaderLocation: 3, offset: 0, format: "float32x2" },
    { shaderLocation: 4, offset: 8, format: "float32" },
    { shaderLocation: 5, offset: 12, format: "uint32" },
  ],
};

/** The scene depth with the surface mask bit raised where the surface lands. */
function surfaceMaskDepthStencil(format: GPUTextureFormat): GPUDepthStencilState {
  const face: GPUStencilFaceState = { compare: "always", failOp: "keep", depthFailOp: "keep", passOp: "replace" };
  return {
    format,
    depthWriteEnabled: true,
    depthCompare: "less-equal",
    stencilFront: face,
    stencilBack: face,
    stencilReadMask: TileSourceStencilPriority.priorityMask,
    stencilWriteMask: TileSourceStencilPriority.surfaceMaskBit,
  };
}

/** The darker of two shadows: nothing on the ground darkens twice. */
const darkerBlend: GPUBlendState = {
  color: { operation: "min", srcFactor: "one", dstFactor: "one" },
  alpha: { operation: "min", srcFactor: "one", dstFactor: "one" },
};

export class StandingPipelines {
  readonly standingFrameLayout: GPUBindGroupLayout;
  readonly extrudedStylesLayout: GPUBindGroupLayout;
  readonly treeTileLayout: GPUBindGroupLayout;
  /** The casters' group 0: they read nothing of the frame. */
  readonly emptyLayout: GPUBindGroupLayout;
  readonly emptyGroup: GPUBindGroup;
  /** A tile's lifts over the relief and the frame's lift uniform (the extruded pipelines' group 3, `kExtrudedRelief`). */
  readonly liftsLayout: GPUBindGroupLayout;
  private built:
    | { building: GPURenderPipeline; buildingRelief: GPURenderPipeline; caster: GPURenderPipeline; casterRelief: GPURenderPipeline; tree: GPURenderPipeline; treeShadow: GPURenderPipeline }
    | undefined;

  constructor(
    private readonly context: TilePipelineContext,
    /** The per-draw records' layout (`FlatTilePipelines.drawLayout`). */
    readonly drawLayout: GPUBindGroupLayout,
  ) {
    const { device } = context;
    const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const fragment = GPUShaderStage.FRAGMENT;
    this.standingFrameLayout = device.createBindGroupLayout({
      label: "standing frame",
      entries: [
        { binding: 0, visibility: both, buffer: {} },
        { binding: 1, visibility: fragment, buffer: {} },
        { binding: 2, visibility: fragment, buffer: {} },
        { binding: 3, visibility: fragment, texture: { sampleType: "depth", viewDimension: "2d-array" } },
        { binding: 4, visibility: fragment, sampler: { type: "comparison" } },
        { binding: 5, visibility: both, buffer: {} },
        // The frame's palette (tile/palette/tile-palette.ts): the buildings' colours among it.
        { binding: 7, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage", minBindingSize: TILE_PALETTE_COLOR_BYTES } },
      ],
    });
    this.extrudedStylesLayout = device.createBindGroupLayout({
      label: "extruded styles",
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage", minBindingSize: ArenaStride.polygonStyle } }],
    });
    this.treeTileLayout = device.createBindGroupLayout({
      label: "tree tile",
      entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { hasDynamicOffset: true, minBindingSize: TreeTileUniformLayout.byteLength } }],
    });
    this.liftsLayout = device.createBindGroupLayout({
      label: "building lifts",
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage", minBindingSize: 4 } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { minBindingSize: BUILDING_LIFT_UNIFORM_BYTES } },
      ],
    });
    this.emptyLayout = device.createBindGroupLayout({ label: "empty", entries: [] });
    this.emptyGroup = device.createBindGroup({ label: "empty", layout: this.emptyLayout, entries: [] });
  }

  get building(): GPURenderPipeline {
    return this.pipelines().building;
  }

  get caster(): GPURenderPipeline {
    return this.pipelines().caster;
  }

  /** The buildings on the relief, each lifted by its tile's lifts. */
  get buildingRelief(): GPURenderPipeline {
    return this.pipelines().buildingRelief;
  }

  get casterRelief(): GPURenderPipeline {
    return this.pipelines().casterRelief;
  }

  get tree(): GPURenderPipeline {
    return this.pipelines().tree;
  }

  get treeShadow(): GPURenderPipeline {
    return this.pipelines().treeShadow;
  }

  /** Builds every pipeline up front, so no frame stalls on a compile. */
  async prewarm(): Promise<void> {
    if (this.built) return;
    const d = this.descriptors();
    const { device } = this.context;
    const [building, buildingRelief, caster, casterRelief, tree, treeShadow] = await Promise.all(
      [d.building, d.buildingRelief, d.caster, d.casterRelief, d.tree, d.treeShadow].map((x) => device.createRenderPipelineAsync(x)),
    );
    this.built ??= { building: building!, buildingRelief: buildingRelief!, caster: caster!, casterRelief: casterRelief!, tree: tree!, treeShadow: treeShadow! };
  }

  private pipelines(): NonNullable<StandingPipelines["built"]> {
    if (!this.built) {
      const d = this.descriptors();
      const { device } = this.context;
      this.built = {
        building: device.createRenderPipeline(d.building),
        buildingRelief: device.createRenderPipeline(d.buildingRelief),
        caster: device.createRenderPipeline(d.caster),
        casterRelief: device.createRenderPipeline(d.casterRelief),
        tree: device.createRenderPipeline(d.tree),
        treeShadow: device.createRenderPipeline(d.treeShadow),
      };
    }
    return this.built;
  }

  private descriptors(): Record<"building" | "buildingRelief" | "caster" | "casterRelief" | "tree" | "treeShadow", GPURenderPipelineDescriptor> {
    const { device, colorFormat, depthStencilFormat, sampleCount } = this.context;
    const prefix = [shadowLibrary, groundFog, standingFrame].join("\n");
    const extrudedCode = prefix + "\n" + extruded;
    const extrudedModule = device.createShaderModule({ label: "tile extruded", code: extrudedCode });
    const treeModule = device.createShaderModule({ label: "trees", code: prefix + "\n" + trees });
    const worldLayout = device.createPipelineLayout({ bindGroupLayouts: [this.standingFrameLayout, this.drawLayout, this.extrudedStylesLayout, this.liftsLayout] });
    const casterLayout = device.createPipelineLayout({ bindGroupLayouts: [this.emptyLayout, this.drawLayout, this.emptyLayout, this.liftsLayout] });
    const treeLayout = device.createPipelineLayout({ bindGroupLayouts: [this.standingFrameLayout, this.treeTileLayout] });
    const multisample = { count: sampleCount };
    // The walls and the lids are wound clockwise (the exterior ring is
    // forced clockwise by the parser), so their front face is clockwise.
    const building = (relief: boolean): GPURenderPipelineDescriptor => ({
      label: `tile extruded${relief ? " relief" : ""}`,
      layout: worldLayout,
      vertex: { module: extrudedModule, ...stageEntry(extrudedCode, "tileExtrudedVertex", { kExtrudedRelief: relief ? 1 : 0 }), buffers: [extrudedVertexLayout] },
      fragment: { module: extrudedModule, entryPoint: "tileExtrudedFragment", targets: [{ format: colorFormat }] },
      primitive: { topology: "triangle-list", frontFace: "cw", cullMode: "back" },
      depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
      multisample,
    });
    // Both faces, depth only: drawing both partly covers the wall quads
    // missing on tile boundaries. No depth bias: the receivers carry it.
    const caster = (relief: boolean): GPURenderPipelineDescriptor => ({
      label: `tile extruded caster${relief ? " relief" : ""}`,
      layout: casterLayout,
      vertex: { module: extrudedModule, ...stageEntry(extrudedCode, "tileExtrudedShadowVertex", { kExtrudedRelief: relief ? 1 : 0 }), buffers: [extrudedCasterVertexLayout] },
      primitive: { topology: "triangle-list", cullMode: "none" },
      depthStencil: { format: ShadowCascadeAtlas.depthFormat, depthWriteEnabled: true, depthCompare: "less-equal" },
    });
    return {
      building: building(false),
      buildingRelief: building(true),
      caster: caster(false),
      casterRelief: caster(true),
      // The model's triangles are wound counter-clockwise seen from outside.
      tree: {
        label: "trees",
        layout: treeLayout,
        vertex: { module: treeModule, entryPoint: "treeVertex", buffers: [treeModelVertexLayout, treeInstanceLayout] },
        fragment: { module: treeModule, entryPoint: "treeFragment", targets: [{ format: colorFormat }] },
        primitive: { topology: "triangle-list", frontFace: "ccw", cullMode: "back" },
        depthStencil: surfaceMaskDepthStencil(depthStencilFormat),
        multisample,
      },
      treeShadow: {
        label: "tree shadows",
        layout: treeLayout,
        vertex: { module: treeModule, entryPoint: "treeShadowVertex", buffers: [treeModelVertexLayout, treeInstanceLayout] },
        fragment: { module: treeModule, entryPoint: "treeShadowFragment", targets: [{ format: GroundShadowMask.format, blend: darkerBlend }] },
        primitive: { topology: "triangle-list", cullMode: "none" },
      },
    };
  }
}

/** Writes the trees' frame uniform: the light normalized. */
export function writeTreeFrameUniform(target: Float32Array, light: readonly [number, number, number]): void {
  const length = Math.hypot(light[0], light[1], light[2]) || 1;
  target.set([light[0] / length, light[1] / length, light[2] / length, 0], TreeFrameUniformLayout.lightDirection / 4);
}

/** One draw of a tile's trees, as `writeTreeTileUniform` takes it. */
export interface TreeTileDraw {
  /** The tile's corner and its side in the flat world. */
  readonly origin: readonly [number, number];
  readonly size: number;
  /** How far the tile has risen, 0 to 1. */
  readonly riseScale: number;
  /** Which of the tile's trees the draw takes (`TreeStand.share`). */
  readonly share: number;
  /** The height of the kind's model. */
  readonly heightMetres: number;
  /** The kind's colours, read at `zoom`. */
  readonly palette: ImmersiveMapTreePalette;
  readonly zoom: number;
}

/** Writes one draw's uniform at `byteOffset` of a buffer seen as floats and as integers. */
export function writeTreeTileUniform(floats: Float32Array, integers: Uint32Array, byteOffset: number, draw: TreeTileDraw): void {
  const L = TreeTileUniformLayout;
  const at = (offset: number): number => (byteOffset + offset) / 4;
  const scale = draw.size / 4096;
  floats.fill(0, at(0), at(L.byteLength));
  const matrix = at(L.matrix);
  floats[matrix] = scale;
  floats[matrix + 5] = scale;
  floats[matrix + 10] = scale;
  floats[matrix + 12] = draw.origin[0];
  floats[matrix + 13] = draw.origin[1];
  floats[matrix + 15] = 1;
  floats[at(L.heightScale)] = draw.riseScale / draw.heightMetres;
  integers[at(L.share)] = draw.share;
  floats.set([...colorCurveValue(draw.palette.crownColor, draw.zoom), 1], at(L.crownColor));
  floats.set([...colorCurveValue(draw.palette.crownShadeColor, draw.zoom), 1], at(L.crownShadeColor));
  floats.set([...colorCurveValue(draw.palette.trunkColor, draw.zoom), 1], at(L.trunkColor));
}
