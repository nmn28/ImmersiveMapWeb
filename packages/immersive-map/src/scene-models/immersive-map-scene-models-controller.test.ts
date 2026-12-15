// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

// Ported from the Swift `ImmersiveMapSceneModelsControllerTests`.

import { describe, expect, test } from "vitest";
import { ImmersiveMapGeoPath } from "../geo/immersive-map-geo-path.ts";
import { ImmersiveMapSceneModel } from "./immersive-map-scene-model.ts";
import { ImmersiveMapSceneModelsController } from "./immersive-map-scene-models-controller.ts";

function makeModel(id: number, latitude = 10, longitude = 20): ImmersiveMapSceneModel {
  return ImmersiveMapSceneModel.make({ id, source: `models/m${id}.glb`, coordinate: { latitude, longitude } });
}

const straightPath = ImmersiveMapGeoPath.between({ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 40 });

function makeAnimatableModel(): ImmersiveMapSceneModel {
  return makeModel(1, 0, 0);
}

/** Lets the queued completions run: they are delivered in microtasks. */
async function flushCompletions(): Promise<void> {
  await Promise.resolve();
}

describe("ImmersiveMapSceneModelsController", () => {
  test("a snapshot is null without changes, and consuming it is destructive", () => {
    const controller = new ImmersiveMapSceneModelsController();
    expect(controller.consumeSnapshot()).toBeNull();
    controller.add(makeModel(1));
    expect(controller.consumeSnapshot()?.models.map((model) => model.id)).toEqual([1]);
    expect(controller.consumeSnapshot()).toBeNull();
  });

  test("a removal drains into removedIds once", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeModel(1));
    controller.consumeSnapshot();
    controller.remove(1);
    const snapshot = controller.consumeSnapshot();
    expect(snapshot?.models).toHaveLength(0);
    expect(snapshot?.removedIds).toEqual([1]);
    controller.markSnapshotDirty();
    expect(controller.consumeSnapshot()?.removedIds).toEqual([]);
  });

  test("set fully replaces and reports the vanished ids", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add([makeModel(1), makeModel(2)]);
    controller.consumeSnapshot();
    controller.set([makeModel(2), makeModel(3)]);
    const snapshot = controller.consumeSnapshot();
    expect(snapshot?.models.map((model) => model.id).sort()).toEqual([2, 3]);
    expect(snapshot?.removedIds).toEqual([1]);
  });

  test("transform mutations carry their durations, the latest winning, and drain", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeModel(7));
    controller.consumeSnapshot();
    controller.setScale(7, 2.5, 0.5);
    controller.setOrientation(7, { headingDegrees: 90 }, 0.8);
    const snapshot = controller.consumeSnapshot();
    expect(snapshot?.transformAnimationDurationsById.get(7)).toBe(0.8);
    expect(snapshot?.models[0]?.scale).toBe(2.5);
    expect(snapshot?.models[0]?.headingDegrees).toBe(90);
    controller.markSnapshotDirty();
    expect(controller.consumeSnapshot()?.transformAnimationDurationsById.size).toBe(0);
  });

  test("an orientation change keeps the values left out", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(ImmersiveMapSceneModel.make({ id: 1, source: "m.glb", coordinate: { latitude: 0, longitude: 0 }, pitchDegrees: 12, rollDegrees: 4 }));
    controller.setOrientation(1, { headingDegrees: 30 });
    const model = controller.model(1)!;
    expect([model.headingDegrees, model.pitchDegrees, model.rollDegrees]).toEqual([30, 12, 4]);
    expect(controller.consumeSnapshot()?.transformAnimationDurationsById.get(1)).toBe(0.3);
  });

  test("a negative duration snaps", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeModel(1));
    controller.setAltitude(1, 30, -1);
    expect(controller.consumeSnapshot()?.transformAnimationDurationsById.get(1)).toBe(0);
  });

  test("a move updates only the coordinate", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeModel(3, 10, 20));
    controller.consumeSnapshot();
    controller.move(3, { latitude: 11, longitude: 21 });
    const snapshot = controller.consumeSnapshot();
    expect(snapshot?.models[0]?.coordinate).toEqual({ latitude: 11, longitude: 21 });
    expect(snapshot?.transformAnimationDurationsById.size).toBe(0);
  });

  test("mutations of an unknown id change nothing", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.move(9, { latitude: 1, longitude: 1 });
    controller.setScale(9, 2);
    expect(controller.consumeSnapshot()).toBeNull();
  });

  test("the version grows monotonically", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeModel(1));
    const first = controller.consumeSnapshot()?.version ?? 0;
    controller.move(1, { latitude: 12, longitude: 20 });
    controller.setAltitude(1, 50, 0);
    const second = controller.consumeSnapshot()?.version ?? 0;
    expect(second).toBeGreaterThan(first);
  });

  test("the change handler is owner-scoped", () => {
    const controller = new ImmersiveMapSceneModelsController();
    const ownerA = {};
    const ownerB = {};
    let count = 0;
    controller.setChangeHandler(() => (count += 1), ownerA);
    controller.add(makeModel(1));
    expect(count).toBe(1);
    // A stale owner must not detach the handler another owner installed.
    controller.clearChangeHandler(ownerB);
    controller.add(makeModel(2));
    expect(count).toBe(2);
    controller.clearChangeHandler(ownerA);
    controller.add(makeModel(3));
    expect(count).toBe(2);
  });

  // Path animation completions

  test("superseding an animation completes the old one once with false", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    const calls: boolean[] = [];
    controller.animate(1, straightPath, 5, {}, (finished) => calls.push(finished));
    controller.animate(1, straightPath, 5);
    // Never from inside the call that ended the animation.
    expect(calls).toEqual([]);
    await flushCompletions();
    expect(calls).toEqual([false]);
  });

  test("animate lands the descriptor on the path's end", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    controller.animate(1, straightPath, 5, { appliesPitch: false });
    const snapshot = controller.consumeSnapshot()!;
    const model = snapshot.models[0]!;
    expect(model.coordinate.longitude).toBeCloseTo(40, 9);
    expect(model.headingDegrees).toBeCloseTo(90, 6);
    const request = snapshot.pathAnimationsById.get(1)!;
    expect(request.curve).toBe("easeOut");
    expect(request.appliesHeading).toBe(true);
    expect(request.appliesPitch).toBe(false);
  });

  test("animating a missing model or along a degenerate path completes with false", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    const calls: boolean[] = [];
    controller.animate(2, straightPath, 5, {}, (finished) => calls.push(finished));
    controller.animate(1, ImmersiveMapGeoPath.make([{ latitude: 0, longitude: 0 }]), 5, {}, (finished) => calls.push(finished));
    await flushCompletions();
    expect(calls).toEqual([false, false]);
    expect(controller.consumeSnapshot()?.pathAnimationsById.size).toBe(0);
  });

  test("cancelling before the first frame restores the descriptor", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    controller.consumeSnapshot();
    let completed: boolean | null = null;
    controller.animate(1, straightPath, 5, {}, (finished) => (completed = finished));
    controller.cancelPathAnimation(1);
    const snapshot = controller.consumeSnapshot()!;
    expect(snapshot.models[0]!.coordinate.longitude).toBeCloseTo(0, 9);
    expect(snapshot.pathAnimationsById.size).toBe(0);
    await flushCompletions();
    expect(completed).toBe(false);
  });

  test("cancelling after the renderer took the request is handed on as a cancellation", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    controller.animate(1, straightPath, 5);
    controller.consumeSnapshot();
    controller.cancelPathAnimation(1);
    expect(controller.consumeSnapshot()?.cancelledPathAnimationIds).toEqual([1]);
  });

  test("a stale result does not complete a newer animation", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    controller.animate(1, straightPath, 5);
    const stale = controller.consumeSnapshot()!.pathAnimationsById.get(1)!;
    let newer: boolean | null = null;
    controller.animate(1, straightPath, 5, {}, (finished) => (newer = finished));
    controller.applyPathAnimationResults([
      { id: 1, generation: stale.generation, finished: true, coordinate: { latitude: 0, longitude: 20 }, altitudeMeters: 0, headingDegrees: 90, pitchDegrees: 0 },
    ]);
    await flushCompletions();
    expect(newer).toBeNull();
  });

  test("a result updates the descriptor without dirtying the snapshot", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    let completed: boolean | null = null;
    controller.animate(1, straightPath, 5, {}, (finished) => (completed = finished));
    const request = controller.consumeSnapshot()!.pathAnimationsById.get(1)!;
    controller.applyPathAnimationResults([
      { id: 1, generation: request.generation, finished: false, coordinate: { latitude: 0, longitude: 17 }, altitudeMeters: 1234, headingDegrees: 90, pitchDegrees: 0 },
    ]);
    await flushCompletions();
    expect(completed).toBe(false);
    expect(controller.consumeSnapshot()).toBeNull();
    controller.markSnapshotDirty();
    const model = controller.consumeSnapshot()!.models[0]!;
    expect(model.coordinate.longitude).toBeCloseTo(17, 9);
    expect(model.altitudeMeters).toBeCloseTo(1234, 9);
  });

  test("removing, replacing, clearing and dropping all deliver false exactly once", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add([makeModel(1, 0, 0), makeModel(2, 0, 0), makeModel(3, 0, 0), makeModel(4, 0, 0)]);
    const calls: [number, boolean][] = [];
    for (const id of [1, 2, 3, 4]) controller.animate(id, straightPath, 5, {}, (finished) => calls.push([id, finished]));
    controller.remove(1);
    controller.set([makeModel(3, 0, 0), makeModel(4, 0, 0)]);
    controller.cancelAllPathAnimations();
    controller.clear();
    await flushCompletions();
    expect(calls.sort((a, b) => a[0] - b[0])).toEqual([
      [1, false],
      [2, false],
      [3, false],
      [4, false],
    ]);
  });

  test("a finished result completes with true", async () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeAnimatableModel());
    const calls: boolean[] = [];
    controller.animate(1, straightPath, 5, {}, (finished) => calls.push(finished));
    const request = controller.consumeSnapshot()!.pathAnimationsById.get(1)!;
    const result = { id: 1, generation: request.generation, finished: true, coordinate: { latitude: 0, longitude: 40 }, altitudeMeters: 0, headingDegrees: 90, pitchDegrees: 0 };
    controller.applyPathAnimationResults([result]);
    controller.applyPathAnimationResults([result]);
    await flushCompletions();
    expect(calls).toEqual([true]);
  });

  test("setJointMatrices and clearJointMatrices store matrices, notify listeners, and clean up on removal", () => {
    const controller = new ImmersiveMapSceneModelsController();
    let notifications = 0;
    controller.setChangeHandler(() => (notifications += 1), {});
    controller.add(makeModel(42));
    notifications = 0;

    const m1 = new Float32Array(16).fill(1);
    controller.setJointMatrices(42, m1);
    expect(notifications).toBe(1);
    expect(controller.jointMatrices(42)?.[0]).toBe(1);
    // Mutating caller's buffer does not affect stored snapshot.
    m1[0] = 99;
    expect(controller.jointMatrices("42")?.[0]).toBe(1);

    // String numeric id updates the same slot and triggers redraw.
    const m2 = new Float32Array(32).fill(2);
    controller.setJointMatrices("42", m2);
    expect(notifications).toBe(2);
    expect(controller.jointMatrices(42)?.length).toBe(32);
    expect(controller.jointMatrices(42)?.[0]).toBe(2);

    controller.clearJointMatrices("42");
    expect(notifications).toBe(3);
    expect(controller.jointMatrices(42)).toBeUndefined();

    // Non-numeric string id also works and notifies.
    controller.setJointMatrices("avatar-a", m1);
    expect(notifications).toBe(4);
    expect(controller.jointMatrices("avatar-a")?.length).toBe(16);
    controller.clearJointMatrices("avatar-a");
    expect(notifications).toBe(5);
    expect(controller.jointMatrices("avatar-a")).toBeUndefined();

    // Removing the model cleans up its stored joint matrices.
    controller.setJointMatrices(42, m1);
    controller.remove(42);
    expect(controller.jointMatrices(42)).toBeUndefined();
  });

  test("localBounds exposes resolved asset bounds by numeric or string id and clears on remove/set/clear/source-change", () => {
    const controller = new ImmersiveMapSceneModelsController();
    controller.add(makeModel(7));
    expect(controller.localBounds(7)).toBeUndefined();
    expect(controller.localBounds("7")).toBeUndefined();

    // Unknown id is ignored.
    controller.updateLocalBounds(99, { minimum: [-1, -1, -1], maximum: [1, 1, 1] });
    expect(controller.localBounds(99)).toBeUndefined();

    controller.updateLocalBounds(7, { minimum: [-0.884, -0.9505, -0.16], maximum: [0.85, 0.9988, 0.233] });
    const bounds = controller.localBounds("7");
    expect(bounds).toBeDefined();
    expect(bounds?.minimum).toEqual([-0.884, -0.9505, -0.16]);
    expect(bounds?.maximum).toEqual([0.85, 0.9988, 0.233]);
    expect(bounds?.heightMeters).toBeCloseTo(1.9493, 4);
    expect(bounds?.footOffsetMeters).toBeCloseTo(0.9505, 4);
    expect(controller.localBounds(7)).toBe(bounds);

    // Identical bounds update preserves cached object reference.
    controller.updateLocalBounds(7, { minimum: [-0.884, -0.9505, -0.16], maximum: [0.85, 0.9988, 0.233] });
    expect(controller.localBounds(7)).toBe(bounds);

    // Upserting same id with a different source clears stale bounds until the new asset resolves.
    controller.upsert([ImmersiveMapSceneModel.make({ id: 7, source: "models/other.glb", coordinate: { latitude: 10, longitude: 20 } })]);
    expect(controller.localBounds(7)).toBeUndefined();

    // Repopulate and verify remove, set, and clear cleanup.
    controller.add(makeModel(8));
    controller.updateLocalBounds(7, { minimum: [0, 0.2, 0], maximum: [1, 2.2, 1] });
    controller.updateLocalBounds(8, { minimum: [-0.5, -0.5, -0.5], maximum: [0.5, 0.5, 0.5] });
    expect(controller.localBounds(7)?.footOffsetMeters).toBe(0);
    expect(controller.localBounds(7)?.heightMeters).toBeCloseTo(2.0, 6);

    controller.remove(7);
    expect(controller.localBounds(7)).toBeUndefined();
    expect(controller.localBounds(8)).toBeDefined();

    controller.set([makeModel(8)]);
    expect(controller.localBounds(8)).toBeDefined();
    controller.set([makeModel(9)]);
    expect(controller.localBounds(8)).toBeUndefined();

    controller.updateLocalBounds(9, { minimum: [-1, -1, -1], maximum: [1, 1, 1] });
    expect(controller.localBounds(9)).toBeDefined();
    controller.clear();
    expect(controller.localBounds(9)).toBeUndefined();
  });
});
