// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The map's side of the 3D models, the Swift `ImmersiveMapSceneModelRuntime`
 * and the model archive's part of the renderer graph: the app's scene models
 * (the controller attached to one map, their mesh store, their subsystem and
 * their selection) and the models of the model archive (the model tile
 * worker, the store, the uploader and their subsystem), with the frame's
 * model state both write and the buildings read (`SceneModelFrameState`).
 *
 * The scene models are registered before the buildings' subsystem, since
 * they start the frame's model state over, and the model tiles after it,
 * since a model takes the height of the buildings it comes in over.
 */

import { modelDepthBias } from "../configuration/model-archive-settings.ts";
import type { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import type { GpuContext } from "../render/core/gpu-context.ts";
import { SceneModelFrameState } from "../render/core/scene-model-frame-state.ts";
import type { FrameEngine } from "../render/frame-engine.ts";
import type { ImmersiveMapSceneModelTapEvent } from "../scene-models/immersive-map-scene-model-tap-event.ts";
import type { ResolvedSceneModelSource } from "../scene-models/immersive-map-scene-model.ts";
import { ImmersiveMapSceneModelsController } from "../scene-models/immersive-map-scene-models-controller.ts";
import { resolveModelTileSourceConfig } from "../scene-models/model-tiles/addressed-model-tiles.ts";
import { ModelTileMesh, ModelTileUploader } from "../scene-models/model-tiles/model-tile-mesh.ts";
import { type ModelTileFrameInput, ModelTileRenderSubsystem } from "../scene-models/model-tiles/model-tile-render-subsystem.ts";
import { ModelTileSource } from "../scene-models/model-tiles/model-tile-source.ts";
import { ModelTileTriangleCuller } from "../scene-models/model-tiles/model-tile-triangle-culler.ts";
import { ModelPipelines } from "../scene-models/pipelines/model-pipelines.ts";
import { SceneModelGpuMesh, SceneModelGpuMeshFactory } from "../scene-models/scene-model-gpu-mesh.ts";
import { SceneModelMeshStore } from "../scene-models/scene-model-mesh-store.ts";
import { type SceneModelFrameInput, SceneModelRenderSubsystem } from "../scene-models/scene-model-render-subsystem.ts";
import { SceneModelSelection } from "../scene-models/selection/scene-model-selection.ts";
import type { SelectionPickData } from "../selection/selectable-map-feature.ts";
import { VersionedTileStore } from "../tile/loading/versioned/versioned-tile-store.ts";
import type { StandingPipelines } from "../tile/pipelines/standing-pipelines.ts";
import type { TilePipelineContext } from "../tile/pipelines/tile-pipeline.ts";
import { tileKey } from "../tile/tile.ts";
import type { StandingFrame } from "../tile/subsystems/standing-frame.ts";

export interface ImmersiveMapModelRuntimeOptions {
  readonly gpu: GpuContext;
  readonly pipeline: TilePipelineContext;
  readonly standingPipelines: StandingPipelines;
  readonly standingFrame: StandingFrame;
  readonly settings: () => ImmersiveMapSettings;
  /** The app's controller, a new one when left out. */
  readonly controller: ImmersiveMapSceneModelsController | undefined;
  readonly sceneModelFrame: () => SceneModelFrameInput;
  readonly modelTileFrame: () => ModelTileFrameInput;
  /** Asks the map for a frame: a mesh or a tile landed, a retry is due, the app changed its models. */
  readonly requestFrame: () => void;
  /** The app's models changed: a selected model that is gone is let go. */
  readonly syncSelection: () => void;
}

/** What a model archive's store is made of: another value of it replaces the store. */
function archiveIdentity(settings: ImmersiveMapSettings): string {
  const archive = settings.data.modelArchive;
  const cache = settings.tiles.cache;
  return JSON.stringify([archive.archiveURL, archive.requestHeaders, cache.preparedTileCacheEnabled ? archive.diskCacheSizeInBytes : 0, cache.clearDiskCachesOnLaunch]);
}

function landmarkArchiveIdentity(settings: ImmersiveMapSettings): string {
  const landmark = settings.data.landmarkArchive;
  const archive = settings.data.modelArchive;
  const cache = settings.tiles.cache;
  return JSON.stringify([landmark?.archiveURL ?? null, landmark?.requestHeaders ?? {}, cache.preparedTileCacheEnabled ? archive.diskCacheSizeInBytes : 0, cache.clearDiskCachesOnLaunch]);
}

export class ImmersiveMapModelRuntime {
  /** The app's scene models (`ImmersiveMap.sceneModels`). */
  readonly controller: ImmersiveMapSceneModelsController;
  /** The frame's model state: the scene models start it over, the model tiles add to it, the buildings read it. */
  readonly state = new SceneModelFrameState();
  readonly sceneModels: SceneModelRenderSubsystem;
  readonly modelTiles: ModelTileRenderSubsystem;
  /** The archive's tiles, undefined for a map without a model archive. */
  private modelTileStore: VersionedTileStore<ModelTileMesh> | undefined;
  /** Optional dedicated distant-horizon landmark archive store (`settings.landmarkArchive`). */
  private horizonStore: VersionedTileStore<ModelTileMesh> | undefined;
  readonly selection: SceneModelSelection;
  private readonly tapListeners = new Set<(event: ImmersiveMapSceneModelTapEvent) => void>();
  private readonly meshFactory: SceneModelGpuMeshFactory;

  constructor(private readonly options: ImmersiveMapModelRuntimeOptions) {
    const { gpu } = options;
    const { device } = gpu;
    const pipelines = new ModelPipelines(options.pipeline, options.standingPipelines, gpu.capabilities.clipDistances);
    // Built off the frame: the first model that loads finds them made.
    void pipelines.prewarm();
    this.controller = options.controller ?? new ImmersiveMapSceneModelsController();
    this.controller.setChangeHandler(() => {
      options.requestFrame();
      options.syncSelection();
    }, this);
    this.controller.markSnapshotDirty();
    this.meshFactory = new SceneModelGpuMeshFactory(device, pipelines);
    const factory = this.meshFactory;
    const meshes = new SceneModelMeshStore<ResolvedSceneModelSource, SceneModelGpuMesh>({ load: (source) => factory.load(source), invalidate: options.requestFrame });
    this.sceneModels = new SceneModelRenderSubsystem(device, pipelines, options.standingFrame, meshes, () => this.controller, options.sceneModelFrame, this.state, document.baseURI);
    const controller = this.controller;
    this.selection = new SceneModelSelection({ model: (id) => controller.model(id) });
    this.selection.tapAction = (event) => {
      for (const listener of this.tapListeners) listener(event);
    };

    this.pipelines = pipelines;
    const { store, uploader } = this.makeArchive(options.settings());
    const horizon = this.makeHorizonArchive(options.settings());
    this.modelTiles = new ModelTileRenderSubsystem(
      device,
      pipelines,
      options.standingFrame,
      store,
      uploader,
      () => {
        const settings = options.settings();
        const modelArchive = settings.data.modelArchive;
        return { zooms: modelArchive, riseSeconds: settings.scene.extrusion.riseSeconds, depthBias: (zoom) => modelDepthBias(modelArchive, zoom) };
      },
      options.modelTileFrame,
      this.state,
      // The culled draws name their record as the indirect draw's first instance, and the culling ranks by subgroup ballots.
      gpu.capabilities.indirectFirstInstance && gpu.capabilities.subgroups ? new ModelTileTriangleCuller(device, options.standingFrame.cameraBuffer) : undefined,
      options.pipeline.sampleCount,
      horizon.store,
      horizon.uploader,
    );
  }

  private destroySource: () => void = () => undefined;
  private destroyHorizonSource: () => void = () => undefined;
  private readonly pipelines: ModelPipelines;
  /** What the archive's store, source and uploader were made of (`archiveIdentity`). */
  private archiveMadeOf: string | undefined;
  private horizonMadeOf: string | undefined;

  /**
   * The model archive's settings applied to the open map: a new budget
   * trims the loaded tiles, and another archive (its URL, its headers, its
   * disk cache) replaces the store, the source and the uploader, the
   * pipelines kept. How the models draw is read each frame already.
   */
  applySettings(settings: ImmersiveMapSettings): void {
    let changed = false;
    if (archiveIdentity(settings) !== this.archiveMadeOf) {
      this.destroySource();
      this.destroySource = () => undefined;
      const { store, uploader } = this.makeArchive(settings);
      this.modelTiles.replaceArchive(store, uploader);
      changed = true;
    } else {
      this.modelTileStore?.setCostLimit(settings.data.modelArchive.memoryBudgetInBytes);
    }
    if (landmarkArchiveIdentity(settings) !== this.horizonMadeOf) {
      this.destroyHorizonSource();
      this.destroyHorizonSource = () => undefined;
      const { store, uploader } = this.makeHorizonArchive(settings);
      this.modelTiles.replaceHorizonArchive(store, uploader);
      changed = true;
    } else {
      this.horizonStore?.setCostLimit(settings.data.modelArchive.memoryBudgetInBytes);
    }
    if (changed) this.options.requestFrame();
  }

  /** The archive's store and uploader for the settings, none for a map without one (`modelArchive(null)`). */
  private makeArchive(settings: ImmersiveMapSettings): { store: VersionedTileStore<ModelTileMesh> | undefined; uploader: ModelTileUploader | undefined } {
    this.archiveMadeOf = archiveIdentity(settings);
    this.modelTileStore = undefined;
    const archive = settings.data.modelArchive;
    const built = this.buildArchiveStore(settings, archive.archiveURL, archive.requestHeaders);
    this.destroySource = built.destroySource;
    this.modelTileStore = built.store;
    return { store: built.store, uploader: built.uploader };
  }

  /** The dedicated landmark horizon store and uploader (`settings.landmarkArchive(url, headers)`). */
  private makeHorizonArchive(settings: ImmersiveMapSettings): { store: VersionedTileStore<ModelTileMesh> | undefined; uploader: ModelTileUploader | undefined } {
    this.horizonMadeOf = landmarkArchiveIdentity(settings);
    this.horizonStore = undefined;
    const landmark = settings.data.landmarkArchive;
    const built = this.buildArchiveStore(settings, landmark?.archiveURL ?? null, landmark?.requestHeaders ?? {});
    this.destroyHorizonSource = built.destroySource;
    this.horizonStore = built.store;
    return { store: built.store, uploader: built.uploader };
  }

  private buildArchiveStore(
    settings: ImmersiveMapSettings,
    archiveURL: string | null,
    requestHeaders: Readonly<Record<string, string>>,
  ): { store: VersionedTileStore<ModelTileMesh> | undefined; uploader: ModelTileUploader | undefined; destroySource: () => void } {
    if (archiveURL === null || archiveURL.trim() === "") {
      return { store: undefined, uploader: undefined, destroySource: () => undefined };
    }
    const { options, pipelines } = this;
    const { device } = options.gpu;
    const archive = settings.data.modelArchive;
    const resolved = resolveModelTileSourceConfig(archiveURL, location.href);
    const source = new ModelTileSource({
      archiveURL: resolved.archiveURL,
      tileAddresses: resolved.tileAddresses,
      cacheNamespace: resolved.cacheNamespace,
      requestHeaders: { ...requestHeaders },
      diskCacheSizeInBytes: settings.tiles.cache.preparedTileCacheEnabled ? archive.diskCacheSizeInBytes : 0,
      clearsDiskCache: settings.tiles.cache.clearDiskCachesOnLaunch,
      textureMode: options.gpu.capabilities.textureCompressionASTC ? "astc" : "rgba8",
    });
    const uploader = new ModelTileUploader(device, pipelines.modelTileTextureLayout, pipelines.modelTileSampler, options.requestFrame);
    const store = new VersionedTileStore<ModelTileMesh>({
      costLimitBytes: archive.memoryBudgetInBytes,
      invalidate: options.requestFrame,
      notice: (tile, { kind, reason }) => {
        if (kind === "unreadable") return `ImmersiveMap: model tile ${tileKey(tile)} cannot be read (${reason}). Its models are not drawn. Check that the model archive was baked for this version of the engine.`;
        return reason.startsWith("archive unreadable") ? `ImmersiveMap: the model archive could not be read (${reason}). Check that modelArchive points at a PMTiles v3 archive of model tiles.` : undefined;
      },
      load: async (tile) => {
        const answer = await source.load(tile);
        if (answer.kind !== "tile") return answer;
        return { kind: "contents", contents: await uploader.upload(answer.tile) };
      },
    });
    return { store, uploader, destroySource: () => source.destroy() };
  }

  /** Registers the subsystems, what stands between them registered by `between`. */
  register(engine: FrameEngine, between: () => void): void {
    engine.register(this.sceneModels);
    between();
    engine.register(this.modelTiles);
    engine.registerFlush(() => this.sceneModels.flush());
    engine.registerFlush(() => this.modelTiles.flush());
  }

  /** Every tap on a scene model (`ImmersiveMapSceneModelTapEvent`). Returns the function that stops the listening. */
  onSceneModelTap(listener: (event: ImmersiveMapSceneModelTapEvent) => void): () => void {
    this.tapListeners.add(listener);
    return () => this.tapListeners.delete(listener);
  }

  /** What the scene models drew in the last frame, for the selection. */
  pickData(): SelectionPickData | null {
    return this.sceneModels.selectionSnapshot;
  }

  /** After the frame: the flights that ended tell the controller where they stopped, and their completions fire. */
  frameDrawn(): void {
    const results = this.sceneModels.consumePathAnimationResults();
    if (results.length > 0) this.controller.applyPathAnimationResults(results);
  }

  /** The models still on their way: the app's meshes and the archive's tiles (a capture waits for both). */
  get pendingCount(): number {
    return this.sceneModels.pendingCount + this.modelTiles.pendingCount;
  }

  /** A model moving, a tile rising or being written: the frames keep coming. */
  get isAnimating(): boolean {
    return this.sceneModels.hasActiveAnimations || this.modelTiles.isActive;
  }

  /** The network is back after being away: the model tiles that failed without it are asked again. */
  networkDidReturn(): void {
    this.modelTileStore?.networkDidReturn();
    this.horizonStore?.networkDidReturn();
  }

  destroy(): void {
    this.controller.clearChangeHandler(this);
    this.tapListeners.clear();
    this.sceneModels.destroy();
    this.modelTiles.destroy();
    this.destroySource();
    this.destroyHorizonSource();
    this.meshFactory.destroy();
  }
}
