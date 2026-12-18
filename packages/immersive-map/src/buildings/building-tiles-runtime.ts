// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

/**
 * The map's side of its building tiles: the store of the settings' source
 * (the Swift `BuildingTileStore`), loaded by the tile workers. A change of
 * the source on the open map is another store, and workers started again
 * for another style too, whose store takes over the tiles drawn so far, so
 * the buildings stand until their own are in.
 */

import { buildingTileSource } from "../configuration/building-tiles-settings.ts";
import type { ImmersiveMapSettings } from "../configuration/immersive-map-settings.ts";
import { VersionedTileLoadFailure, VersionedTileStore } from "../tile/loading/versioned/versioned-tile-store.ts";
import type { Tile } from "../tile/tile.ts";
import { StableFNV1aHasher } from "../utils/fnv1a.ts";
import { BuildingTile } from "./building-tile.ts";
import type { BuildingTileAnswer, BuildingTileWorkerSource } from "./building-tile-loader.ts";

/** The tile workers, as far as the buildings use them (`WorkerTilePipeline`). */
export interface BuildingTileWorkers {
  setBuildingSource(source: BuildingTileWorkerSource | undefined): void;
  loadBuilding(tile: Tile): Promise<BuildingTileAnswer>;
}

/** More than a store's default: a building tile is small, and a street view stands a few dozen of them. */
const concurrentBuildingLoads = 8;

/**
 * Names a source on disk: the address or the archive, and the names of the
 * headers. The URL is hashed, since a key may live in it, and the headers'
 * values are left out, since a token that changes is the same source.
 */
export function buildingTileSourceIdentity(url: string, requestHeaders: Readonly<Record<string, string>>): string {
  const hasher = new StableFNV1aHasher().combineString(url);
  for (const field of Object.keys(requestHeaders).sort()) hasher.combineString(`header:${field}`);
  return `b${hasher.finalize().toString(16)}`;
}

/** What the workers read the settings' building tiles by, `undefined` for a map without a source of them. */
export function buildingTileWorkerSource(settings: ImmersiveMapSettings, page: string): BuildingTileWorkerSource | undefined {
  const { requestHeaders, diskCacheSizeInBytes } = settings.data.buildingTiles;
  const named = buildingTileSource(settings.data.buildingTiles);
  if (named === null) return undefined;
  const source = "archiveURL" in named ? { archiveURL: new URL(named.archiveURL, page).href } : named;
  const url = "archiveURL" in source ? source.archiveURL : new URL(source.tileURLTemplate, page).href;
  return {
    source,
    base: page,
    requestHeaders: { ...requestHeaders },
    identity: buildingTileSourceIdentity(url, requestHeaders),
    diskCacheSizeInBytes: settings.tiles.cache.preparedTileCacheEnabled ? diskCacheSizeInBytes : 0,
  };
}

export class BuildingTilesRuntime {
  private current: VersionedTileStore<BuildingTile> | undefined;
  private workers: BuildingTileWorkers | undefined;
  /** What the store was made of (`buildingTileWorkerSource`). */
  private madeOf = "";

  constructor(
    private readonly device: GPUDevice,
    private readonly requestFrame: () => void,
    /** The page's URL, which the settings' relative ones are resolved against. */
    private readonly page: string,
  ) {}

  /** The source's store, `undefined` for a map without a source of buildings. */
  get store(): VersionedTileStore<BuildingTile> | undefined {
    return this.current;
  }

  /** Workers started on `settings`, the first or others in place of the last: what is drawn stays until they have it again. */
  connect(workers: BuildingTileWorkers, settings: ImmersiveMapSettings): void {
    this.workers = workers;
    this.replaceStore(settings);
  }

  /** Settings applied to the open map: another source replaces the store, and another budget trims it. */
  applySettings(settings: ImmersiveMapSettings): void {
    if (JSON.stringify(buildingTileWorkerSource(settings, this.page) ?? null) !== this.madeOf) {
      this.replaceStore(settings);
      this.requestFrame();
      return;
    }
    this.current?.setCostLimit(settings.data.buildingTiles.memoryBudgetInBytes);
  }

  /** The network is back after being away: the building tiles that failed without it are asked again. */
  networkDidReturn(): void {
    this.current?.networkDidReturn();
  }

  destroy(): void {
    this.current?.destroy();
    this.current = undefined;
  }

  private replaceStore(settings: ImmersiveMapSettings): void {
    const { workers } = this;
    if (workers === undefined) return;
    const source = buildingTileWorkerSource(settings, this.page);
    const predecessor = this.current;
    this.madeOf = JSON.stringify(source ?? null);
    workers.setBuildingSource(source);
    this.current =
      source === undefined
        ? undefined
        : new VersionedTileStore<BuildingTile>({
            costLimitBytes: settings.data.buildingTiles.memoryBudgetInBytes,
            concurrentLoads: concurrentBuildingLoads,
            predecessor,
            invalidate: this.requestFrame,
            load: (tile) => this.load(workers, tile),
            notice: ({ z, x, y }, { kind, reason }) =>
              kind === "unreadable"
                ? `ImmersiveMap: building tile ${z}/${x}/${y} cannot be read (${reason}). Its buildings are not drawn.`
                : `ImmersiveMap: the building tiles could not be read (${reason}). The map stands without them until they are. Check that buildingTiles points at building tiles.`,
          });
    predecessor?.destroy();
  }

  private async load(workers: BuildingTileWorkers, tile: Tile): Promise<{ kind: "contents"; contents: BuildingTile } | { kind: "missing" } | { kind: "zoomMissing" }> {
    const answer = await workers.loadBuilding(tile);
    if (answer.kind === "failed") throw new VersionedTileLoadFailure(answer.failure, answer.reason, answer.retryAfter);
    if (answer.kind !== "tile") return answer;
    const contents = BuildingTile.make(this.device, tile, answer.tile);
    if (contents === undefined) throw new VersionedTileLoadFailure("unreadable", "the prepared tile is not whole");
    return { kind: "contents", contents };
  }
}
