// Copyright (c) 2025-2026 Endure / ImmersiveMapWeb.
// SPDX-License-Identifier: MIT

/**
 * Mountain View 3D main-thread proof exercising `WorkerTilePipeline`
 * (`src/worker/pool.ts` + compiled `src/worker/tile-worker.ts` + `worker_wasm`)
 * across real Node `worker_threads` against real Mountain View + Palo Alto MVTs
 * (`14/2634/6354`, `15/5268/12708`, `15/5269/12708`, ...) and real AWS
 * Terrarium DEM PNGs (`14/2634/6354`, `14/2634/6353`, ...) at pitch 60°, z16.
 *
 * Skips gracefully when local git-ignored fixtures (`fixtures/mountain-view`) or
 * `dist/worker/tile-worker.js` are not present.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker as NodeWorker } from "node:worker_threads";
import { afterEach, describe, expect, test, vi } from "vitest";
import { FrameCameraStateResolver } from "../camera/frame-camera-state-resolver.ts";
import { ImmersiveMapCameraPosition } from "../camera/immersive-map-camera-position.ts";
import { MapPresentationStateController } from "../presentation/map-presentation-state-controller.ts";
import { daySettings } from "../testing/day-settings.ts";
import { tileParserConfig } from "../tile/loading/tile-parser-config.ts";
import { FrameVisibilityResolver } from "../tile/visibility/frame-visibility-resolver.ts";
import { WorkerTilePipeline } from "./pool.ts";
import type { WorkerArchives, WorkerSetup } from "./protocol.ts";

interface FixtureManifest {
  readonly mvt: ReadonlyArray<{ readonly z: number; readonly x: number; readonly y: number; readonly label: string; readonly file: string; readonly bytes: number }>;
  readonly terrain: ReadonlyArray<{ readonly z: number; readonly x: number; readonly y: number; readonly file: string; readonly bytes: number }>;
}

interface MainThreadTaskRecord {
  readonly label: string;
  readonly durationMs: number;
}

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../../..");
const fixtureDir = join(repoRoot, "fixtures/mountain-view");
const manifestPath = join(fixtureDir, "manifest.json");
const compiledTileWorkerPath = join(repoRoot, "packages/immersive-map/dist/worker/tile-worker.js");

const hasFixtures = existsSync(manifestPath) && existsSync(compiledTileWorkerPath);

/**
 * Bootstrap script run inside each real Node `worker_thread` to host the
 * unmodified compiled `dist/worker/tile-worker.js` + `worker_wasm`.
 */
const WORKER_BOOTSTRAP_ESM = `
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parentPort, workerData } from "node:worker_threads";

const { workerScriptUrl, fixtureDir } = workerData;

globalThis.self = globalThis;
globalThis.postMessage = (message, transfer) => {
  parentPort.postMessage(message, transfer);
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const urlStr = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (urlStr.startsWith("file://")) {
    const bytes = await readFile(fileURLToPath(urlStr));
    const type = urlStr.endsWith(".wasm") ? "application/wasm" : "application/octet-stream";
    return new Response(bytes, { status: 200, headers: { "content-type": type } });
  }
  const mvtMatch = /^https:\\/\\/fixtures\\.local\\/mvt\\/(\\d+)\\/(\\d+)\\/(\\d+)\\.mvt\\.gz$/.exec(urlStr);
  if (mvtMatch) {
    const [, z, x, y] = mvtMatch;
    try {
      const bytes = await readFile(join(fixtureDir, "mvt", z + "-" + x + "-" + y + ".mvt.gz"));
      return new Response(bytes, { status: 200, headers: { "content-type": "application/vnd.mapbox-vector-tile" } });
    } catch {
      return new Response(null, { status: 404 });
    }
  }
  const terrainMatch = /^https:\\/\\/fixtures\\.local\\/terrain\\/(\\d+)\\/(\\d+)\\/(\\d+)\\.png$/.exec(urlStr);
  if (terrainMatch) {
    const [, z, x, y] = terrainMatch;
    try {
      const bytes = await readFile(join(fixtureDir, "terrain", z + "-" + x + "-" + y + ".png"));
      return new Response(bytes, { status: 200, headers: { "content-type": "image/png" } });
    } catch {
      return new Response(null, { status: 404 });
    }
  }
  return realFetch(input, init);
};

const queued = [];
let loaded = false;
parentPort.on("message", (data) => {
  if (!loaded) {
    queued.push(data);
    return;
  }
  globalThis.onmessage?.({ data });
});

await import(workerScriptUrl);
loaded = true;
for (const data of queued) {
  globalThis.onmessage?.({ data });
}
`;

function createThreadWorkerClass(
  workerScriptUrl: string,
  fixturesPath: string,
  tasks: MainThreadTaskRecord[],
): typeof Worker {
  return class NodeThreadWebWorker extends EventTarget {
    private readonly thread: NodeWorker;
    private readonly name: string;

    constructor(_url: string | URL, options?: WorkerOptions) {
      super();
      this.name = options?.name ?? "tile-worker";
      const t0 = performance.now();
      this.thread = new NodeWorker(WORKER_BOOTSTRAP_ESM, {
        eval: true,
        workerData: { workerScriptUrl, fixtureDir: fixturesPath },
      });
      tasks.push({ label: `spawn-worker:${this.name}`, durationMs: performance.now() - t0 });

      this.thread.on("message", (data: { readonly type?: string }) => {
        const start = performance.now();
        this.dispatchEvent(new MessageEvent("message", { data }));
        const dur = performance.now() - start;
        tasks.push({ label: `worker-msg:${data?.type ?? "unknown"}`, durationMs: dur });
      });
      this.thread.on("error", (err: Error) => {
        const ev = Object.assign(new Event("error", { cancelable: true }), { message: err.message });
        this.dispatchEvent(ev);
      });
    }

    postMessage(message: unknown, transfer?: Transferable[]): void {
      const start = performance.now();
      this.thread.postMessage(message, transfer as never);
      tasks.push({
        label: `post-msg:${(message as { type?: string })?.type ?? "unknown"}`,
        durationMs: performance.now() - start,
      });
    }

    terminate(): void {
      void this.thread.terminate();
    }
  } as unknown as typeof Worker;
}

describe("Mountain View 3D WorkerTilePipeline main-thread proof", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test.skipIf(!hasFixtures)(
    "loads Mountain View + Palo Alto MVTs and AWS Terrarium DEMs at pitch 60°, z16 with longest main-thread task < 16 ms",
    async () => {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as FixtureManifest;
      expect(manifest.mvt.length).toBeGreaterThanOrEqual(3);
      expect(manifest.terrain.length).toBeGreaterThanOrEqual(2);

      // Verify required Mountain View tiles + Terrarium DEMs are present.
      const mvtKeys = new Set(manifest.mvt.map((t) => `${t.z}/${t.x}/${t.y}`));
      expect(mvtKeys.has("14/2634/6354")).toBe(true);
      expect(mvtKeys.has("15/5268/12708")).toBe(true);
      expect(mvtKeys.has("15/5269/12708")).toBe(true);
      const terrainKeys = new Set(manifest.terrain.map((t) => `${t.z}/${t.x}/${t.y}`));
      expect(terrainKeys.has("14/2634/6354")).toBe(true);
      expect(terrainKeys.has("14/2634/6353")).toBe(true);

      const tasks: MainThreadTaskRecord[] = [];
      const loopMonitor = monitorEventLoopDelay({ resolution: 1 });
      loopMonitor.enable();

      // 1. Resolve 3D Mountain View frame visibility at pitch 60°, z16 (1280x720).
      const mvSettings = daySettings.groundRelief({ isEnabled: true });
      const tVisStart = performance.now();
      const camera = new FrameCameraStateResolver(mvSettings);
      camera.setCameraPosition(ImmersiveMapCameraPosition.make(37.3861, -122.0839, 16, 0, Math.PI / 3));
      const presentationController = new MapPresentationStateController(mvSettings);
      const presentation = presentationController.resolve(camera.currentCameraState());
      const cameraFrame = camera.makeFrameState(1280, 720, presentation.presentationState.transition);
      expect(cameraFrame).not.toBeNull();
      const visibility = new FrameVisibilityResolver();
      const visibleContent = visibility.resolve({
        cameraFrameState: cameraFrame!,
        resolvedPresentation: presentation,
        tiles: mvSettings.tiles,
      });
      tasks.push({ label: "frame-visibility:mv-z16-p60", durationMs: performance.now() - tVisStart });
      expect(visibleContent.visibleTiles.length).toBeGreaterThan(0);

      // 2. Boot real WorkerTilePipeline with 4 real OS worker threads running tile-worker.js + worker_wasm.
      const ThreadWorker = createThreadWorkerClass(pathToFileURL(compiledTileWorkerPath).href, fixtureDir, tasks);
      vi.stubGlobal("Worker", ThreadWorker);

      const tConfig = performance.now();
      const parseConfig = tileParserConfig(mvSettings, []);
      tasks.push({ label: "tile-parser-config", durationMs: performance.now() - tConfig });

      const archives: WorkerArchives = {
        archive: {
          template: "https://fixtures.local/mvt/{z}/{x}/{y}.mvt.gz",
          base: "https://fixtures.local/",
          maximumZoom: 15,
        },
        requestHeaders: {},
        overviewEnabled: false,
        overviewURL: "",
        cacheEnabled: false,
      };
      const setup: WorkerSetup = { cache: undefined, parse: parseConfig, glyphs: "baked" };

      const pipeline = new WorkerTilePipeline(archives, setup, 4);
      const workerParseTimings: Array<{ readonly tile: string; readonly parseMs: number }> = [];
      let totalArenaBytes = 0;
      let materializedCount = 0;

      pipeline.onParsed = (tile, timings) => {
        workerParseTimings.push({ tile: `${tile.z}/${tile.x}/${tile.y}`, parseMs: timings.parse });
      };
      pipeline.materialize = (tile, prepared) => {
        const start = performance.now();
        // Representative main-thread GPU upload preparation: validate arena + metadata header views.
        const arenaView = new Uint8Array(prepared.arena);
        totalArenaBytes += arenaView.byteLength;
        const metaObj = prepared.meta as Record<string, unknown>;
        if (!metaObj || typeof metaObj !== "object") return "allocationOrStoreFailed";
        materializedCount++;
        tasks.push({
          label: `materialize:${tile.z}/${tile.x}/${tile.y}`,
          durationMs: performance.now() - start,
        });
        return "materialized";
      };

      try {
        await pipeline.ready;

        // Reset task log after worker pool boot to measure steady-state 3D Mountain View tile loading
        // (we also preserve boot timing separately).
        const loadTasksStartIndex = tasks.length;
        loopMonitor.reset();
        const loadWallStart = performance.now();

        const abort = new AbortController();

        // Concurrently load all 13 real Mountain View + Palo Alto MVTs and all 4 real AWS Terrarium DEM PNGs.
        const mvtJobs = manifest.mvt.map(async (entry) => {
          const tile = { z: entry.z, x: entry.x, y: entry.y };
          const dl = await pipeline.download(tile, abort.signal);
          expect(dl.ok).toBe(true);
          if (!dl.ok) return;
          const prep = await pipeline.prepare(tile, { handle: dl.handle, etag: dl.etag }, abort.signal);
          expect(prep.ok).toBe(true);
          if (prep.ok) expect(prep.materialize).toBe("materialized");
        });

        const terrainResults: Array<{ readonly key: string; readonly size: number; readonly minMetres: number; readonly maxMetres: number }> = [];
        const terrainJobs = manifest.terrain.map(async (entry) => {
          const tile = { z: entry.z, x: entry.x, y: entry.y };
          const res = await pipeline.loadTerrain(
            tile,
            { tileURLTemplate: "https://fixtures.local/terrain/{z}/{x}/{y}.png", encoding: "terrarium" },
            abort.signal,
          );
          expect(res.kind).toBe("heights");
          if (res.kind === "heights") {
            const start = performance.now();
            // Main-thread upload staging check of transferred Float16Array terrain height grid.
            expect(res.size).toBe(256);
            expect(res.halves.length).toBe(256 * 256);
            terrainResults.push({
              key: `${tile.z}/${tile.x}/${tile.y}`,
              size: res.size,
              minMetres: res.minMetres,
              maxMetres: res.maxMetres,
            });
            tasks.push({
              label: `terrain-stage:${tile.z}/${tile.x}/${tile.y}`,
              durationMs: performance.now() - start,
            });
          }
        });

        await Promise.all([...mvtJobs, ...terrainJobs]);
        const loadWallMs = performance.now() - loadWallStart;
        loopMonitor.disable();

        // Include the pitch-60 z16 visibility frame task in the load-phase main-thread task ranking.
        const loadTasks = [
          tasks[0]!, // frame-visibility:mv-z16-p60
          ...tasks.slice(loadTasksStartIndex),
        ];
        const sortedDesc = [...loadTasks].sort((a, b) => b.durationMs - a.durationMs);
        const top5 = sortedDesc.slice(0, 5);
        const longestMainThreadTaskMs = top5[0]?.durationMs ?? 0;
        const totalTilesLoaded = materializedCount + terrainResults.length;
        const tilesPerSec = totalTilesLoaded / (loadWallMs / 1000);
        const totalWorkerParseMs = workerParseTimings.reduce((acc, item) => acc + item.parseMs, 0);
        const eventLoopMaxMs = loopMonitor.max / 1e6;

        console.log(
          [
            "",
            "=== Mountain View 3D Main-Thread Proof (pitch=60°, z=16, 4 worker_threads) ===",
            `Visible tiles planned (z16, pitch 60°): ${visibleContent.visibleTiles.length}`,
            `MVT tiles parsed & materialized:        ${materializedCount} (${(totalArenaBytes / 1024 / 1024).toFixed(2)} MiB GPU arena)`,
            `Terrarium DEM tiles decoded:            ${terrainResults.length} (${terrainResults.map((r) => `${r.key}=[${r.minMetres.toFixed(1)}m..${r.maxMetres.toFixed(1)}m]`).join(", ")})`,
            `Worker-side WASM MVT parse sum:         ${totalWorkerParseMs.toFixed(2)} ms (off main thread)`,
            `Wall-clock load time (${totalTilesLoaded} tiles):       ${loadWallMs.toFixed(2)} ms (${tilesPerSec.toFixed(1)} tiles/sec)`,
            `Longest main-thread task:               ${longestMainThreadTaskMs.toFixed(3)} ms (budget < 16.000 ms)`,
            `Event-loop max delay (1ms res):         ${eventLoopMaxMs.toFixed(3)} ms`,
            "Top 5 main-thread tasks:",
            ...top5.map((t, i) => `  ${i + 1}. ${t.label.padEnd(32)} ${t.durationMs.toFixed(3)} ms`),
            "==============================================================================",
          ].join("\n"),
        );

        expect(materializedCount).toBe(manifest.mvt.length);
        expect(terrainResults.length).toBe(manifest.terrain.length);
        expect(totalArenaBytes).toBeGreaterThan(100_000);
        // Mountain View / Palo Alto elevations are realistic coastal/foothill heights (near sea level to foothills).
        for (const t of terrainResults) {
          expect(t.minMetres).toBeGreaterThan(-50);
          expect(t.maxMetres).toBeLessThan(1500);
        }
        // Core requirement: longest main-thread task strictly under one 60 Hz frame (16 ms).
        expect(longestMainThreadTaskMs).toBeLessThan(16);
      } finally {
        pipeline.destroy();
      }
    },
    30_000,
  );
});
