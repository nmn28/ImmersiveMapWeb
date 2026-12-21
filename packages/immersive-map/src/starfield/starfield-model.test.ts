// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// Ported from the Swift `StarfieldStarCountTests` and
// `StarfieldTransitionFadeTests.testStarfieldStarsDoNotFadeDuringGlobeTransition`.

import { describe, expect, test, vi } from "vitest";
import starfieldSource from "./shaders/starfield-stars.wgsl?raw";
import { StarfieldModel } from "./starfield-model.ts";
import { StarfieldRenderSubsystem } from "./starfield-render-subsystem.ts";
import type { SceneFrameState } from "../render/scene-frame-state.ts";
import { daySettings, starfieldSettings } from "../testing/day-settings.ts";

describe("StarfieldModel", () => {
  test("no stars for a zero or negative count", () => {
    expect(StarfieldModel.makeStars(starfieldSettings({ starCount: 0 }))).toEqual([]);
    expect(StarfieldModel.makeStars(starfieldSettings({ starCount: -5 }))).toEqual([]);
  });

  test("small counts produce exactly the stars requested", () => {
    for (let starCount = 1; starCount <= 24; starCount++) {
      expect(StarfieldModel.makeStars(starfieldSettings({ starCount })).length).toBe(starCount);
    }
  });

  test("the default count produces exactly the stars requested", () => {
    expect(StarfieldModel.makeStars(daySettings.data.scene.starfield).length).toBe(daySettings.data.scene.starfield.starCount);
  });

  test("the model is deterministic and its stars are unit directions in their ranges", () => {
    const config = starfieldSettings({ starCount: 300 });
    const stars = StarfieldModel.makeStars(config);
    expect(StarfieldModel.makeStars(config)).toEqual(stars);
    for (const star of stars) {
      expect(Math.hypot(...star.position)).toBeCloseTo(1, 5);
      expect(star.size).toBeGreaterThanOrEqual(config.sizeMin);
      expect(star.size).toBeLessThanOrEqual(config.sizeMax + 1e-6);
      expect(star.temperature).toBeGreaterThanOrEqual(0);
      expect(star.temperature).toBeLessThanOrEqual(1);
      expect(star.twinklePhase).toBeLessThanOrEqual(Math.PI * 2 + 1e-6);
    }
  });

  test("the vertex data covers every star, eight floats each", () => {
    const stars = StarfieldModel.makeStars(starfieldSettings({ starCount: 7 }));
    expect(StarfieldModel.vertexData(stars).length).toBe(7 * 8);
    expect(StarfieldModel.vertexData([]).length).toBe(0);
  });

  test("the stars keep their full strength through the unroll", () => {
    expect(starfieldSource).not.toContain("transitionAlpha");
    expect(starfieldSource).not.toContain("in.transition");
    expect(starfieldSource).toContain("let alpha = saturate(core * 0.95 + halo * 0.55 + crossGlow) * intensity;");
  });
});

describe("StarfieldRenderSubsystem lazy & cached makeStars (F6.3)", () => {
  function makeMockDevice() {
    const g = globalThis as Record<string, unknown>;
    g["GPUBufferUsage"] ??= { VERTEX: 0x0020, UNIFORM: 0x0040, COPY_DST: 0x0008 };
    g["GPUShaderStage"] ??= { VERTEX: 1, FRAGMENT: 2 };
    const buffers = new Set<GPUBuffer>();
    const device = {
      createShaderModule: () => ({}),
      createBindGroupLayout: () => ({}),
      createPipelineLayout: () => ({}),
      createRenderPipeline: () => ({}),
      createBindGroup: () => ({}),
      createBuffer: (desc: GPUBufferDescriptor) => {
        const buf = {
          label: desc.label,
          size: desc.size,
          destroy: () => {
            buffers.delete(buf);
          },
        } as unknown as GPUBuffer;
        buffers.add(buf);
        return buf;
      },
      queue: { writeBuffer: vi.fn() },
    } as unknown as GPUDevice;
    return { device, buffers };
  }

  function makeScene(mode: "flat" | "spherical", starCount: number): SceneFrameState {
    const settings = {
      ...daySettings.data,
      scene: {
        ...daySettings.data.scene,
        space: { ...daySettings.data.scene.space, isTransparent: false },
        starfield: starfieldSettings({ starCount }),
      },
    };
    const identity = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    return {
      settings: settings as SceneFrameState["settings"],
      cameraFrame: {
        cameraMatrices: { projectionView: identity, view: identity },
        cameraEye: [0, 0, 3],
      } as unknown as SceneFrameState["cameraFrame"],
      presentation: {
        renderSurfaceMode: mode,
        globeRenderState: {
          globeUniform: {
            transition: 1, // mid-transition => frameShowsSky returns true
            radius: 1,
            centerLatitude: 0,
            centerLongitude: 0,
            pan: [0, 0],
            renderMapSize: 1,
            northPole: [0, 1, 0],
          },
        },
      } as unknown as SceneFrameState["presentation"],
      mapColor: { red: 0, green: 0, blue: 0, alpha: 1 },
      timeSeconds: 1,
    };
  }

  test("defers makeStars on construction & flat-mode settings toggles, and caches repeated spherical toggles", () => {
    const { device, buffers } = makeMockDevice();
    const makeStarsSpy = vi.spyOn(StarfieldModel, "makeStars");
    let currentScene: SceneFrameState | undefined = makeScene("flat", 411);

    const starfield = new StarfieldRenderSubsystem(
      { device, colorFormat: "bgra8unorm", depthStencilFormat: "depth24plus-stencil8", sampleCount: 1 },
      starfieldSettings({ starCount: 411 }),
      () => currentScene,
    );

    const frameCtx = { drawWidth: 800, drawHeight: 600 } as Parameters<StarfieldRenderSubsystem["update"]>[0];

    // 1. Constructor & flat-mode update (z=16.5) must NOT invoke makeStars or allocate starBuffer.
    expect(makeStarsSpy).toHaveBeenCalledTimes(0);
    expect(buffers.size).toBe(1); // paramsBuffer only
    starfield.update(frameCtx);
    expect(makeStarsSpy).toHaveBeenCalledTimes(0);

    // 2. Dark/light settings toggle while flat must NOT invoke makeStars.
    currentScene = makeScene("flat", 412);
    starfield.update(frameCtx);
    expect(makeStarsSpy).toHaveBeenCalledTimes(0);

    // 3. First spherical frame with sky visible builds starBuffer lazily once.
    currentScene = makeScene("spherical", 412);
    starfield.update(frameCtx);
    expect(makeStarsSpy).toHaveBeenCalledTimes(1);
    expect(buffers.size).toBe(2); // paramsBuffer + starBuffer

    // 4. Switch settings in spherical mode -> builds once for 411, then toggling back to 412 hits cache!
    currentScene = makeScene("spherical", 411);
    starfield.update(frameCtx);
    expect(makeStarsSpy).toHaveBeenCalledTimes(2);

    currentScene = makeScene("spherical", 412);
    starfield.update(frameCtx);
    expect(makeStarsSpy).toHaveBeenCalledTimes(2); // Cache hit!

    currentScene = makeScene("spherical", 411);
    starfield.update(frameCtx);
    expect(makeStarsSpy).toHaveBeenCalledTimes(2); // Cache hit!

    starfield.destroy();
    expect(buffers.size).toBe(0);
    makeStarsSpy.mockRestore();
  });
});
