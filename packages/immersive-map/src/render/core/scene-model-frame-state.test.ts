// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import { expect, it } from "vitest";
import { SceneModelFrameState } from "./scene-model-frame-state.ts";

it("starts a frame over with no model drawn, so every building is back", () => {
  const state = new SceneModelFrameState();
  state.drawnModelIDs = new Set(["tower"]);
  state.hasDrawnModels = true;
  state.isRising = true;
  state.reset();
  expect(state).toEqual(new SceneModelFrameState());
  expect(state.drawnModelIDs.size).toBe(0);
});
