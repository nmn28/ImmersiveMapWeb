// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The engine's tree models on the GPU, a port of the Swift `TreeModelMesh`
 * and `TreeModelStore`: a model a kind (`TreeKind`), each the package's
 * `.immtree`, fetched once, read and checked (`TreeModelContents.read`), and
 * put into one buffer as it is, the levels drawn by their offsets into it.
 * The table of the zones the kinds stand in comes the same way
 * (`TreeZones`). The trees of a kind draw once its model has landed, and a
 * model that cannot be loaded leaves out its kind alone. Nothing draws
 * before the table has answered, so no tile changes its kind in view.
 */

import { type TreeKind, treeKinds } from "../../style/theme.ts";
import { TreeModelContents } from "./tree-model.ts";
import { bundledTreeZonesURL, TreeZones } from "./tree-zones.ts";

/** The model files shipped in the package, by the kind each is of. */
export const bundledTreeModelURLs: Readonly<Record<TreeKind, string>> = Object.freeze({
  broadleaf: new URL("../../../assets/tree_broadleaf.immtree", import.meta.url).href,
  palm: new URL("../../../assets/tree_palm.immtree", import.meta.url).href,
  conifer: new URL("../../../assets/tree_conifer.immtree", import.meta.url).href,
  umbrellaPine: new URL("../../../assets/tree_umbrella_pine.immtree", import.meta.url).href,
  acacia: new URL("../../../assets/tree_acacia.immtree", import.meta.url).href,
});

export interface TreeModelMesh {
  readonly contents: TreeModelContents;
  /** The whole file: vertices and indices at the levels' offsets. */
  readonly buffer: GPUBuffer;
}

export class TreeModelStore {
  private readonly loaded = new Map<TreeKind, TreeModelMesh>();
  private table: TreeZones | undefined;
  private hasAnswered = false;
  private destroyed = false;

  /** Starts the loads. `onLoaded` asks the map for a frame. What cannot be loaded says why. */
  constructor(
    private readonly device: GPUDevice,
    private readonly onLoaded: () => void,
    urls: Readonly<Record<TreeKind, string>> = bundledTreeModelURLs,
    zonesURL: string = bundledTreeZonesURL,
  ) {
    for (const kind of treeKinds) void this.load(urls[kind], `its model of the ${kind} trees`, (bytes) => this.loaded.set(kind, this.upload(kind, bytes)));
    void this.load(zonesURL, "the zones of its trees", (bytes) => {
      this.table = TreeZones.read(new Uint8Array(bytes));
      if (this.table === undefined) throw new Error("the table is not one this engine reads");
    }).then(() => {
      this.hasAnswered = true;
      if (!this.destroyed) this.onLoaded();
    });
  }

  /** The models that have landed, none until the zones have answered. */
  get meshes(): ReadonlyMap<TreeKind, TreeModelMesh> {
    return this.hasAnswered ? this.loaded : noMeshes;
  }

  /** The zones' table, `undefined` when it could not be read: every tile then stands the broadleaf. */
  get zones(): TreeZones | undefined {
    return this.table;
  }

  destroy(): void {
    this.destroyed = true;
    for (const mesh of this.loaded.values()) mesh.buffer.destroy();
    this.loaded.clear();
    this.table?.destroy();
    this.table = undefined;
  }

  private async load(url: string, what: string, take: (bytes: ArrayBuffer) => void): Promise<void> {
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await response.arrayBuffer();
      if (this.destroyed) return;
      take(bytes);
      this.onLoaded();
    } catch (error) {
      if (!this.destroyed) console.error(`ImmersiveMap could not load ${what} ${url}: ${String(error)}`);
    }
  }

  private upload(kind: TreeKind, bytes: ArrayBuffer): TreeModelMesh {
    const contents = TreeModelContents.read(bytes);
    const buffer = this.device.createBuffer({
      label: `tree model ${kind}`,
      size: Math.ceil(contents.byteCount / 4) * 4,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX,
      mappedAtCreation: true,
    });
    new Uint8Array(buffer.getMappedRange(), 0, contents.byteCount).set(new Uint8Array(bytes, 0, contents.byteCount));
    buffer.unmap();
    return { contents, buffer };
  }
}

const noMeshes: ReadonlyMap<TreeKind, TreeModelMesh> = new Map();
