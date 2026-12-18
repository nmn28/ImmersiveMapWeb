// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import type { Rgb, Rgba } from "./color.ts";
import { smooth } from "../math/scalar.ts";

/**
 * How a curve runs between two stops. `smooth` is a smoothstep of the zoom
 * from one value to the next: it starts and arrives at rest. `linear` runs
 * evenly with the zoom. `step` does not run: a stop's value holds up to the
 * next stop and changes there at once. `geometric` is the same ratio for
 * every step of zoom, the way the map's scale changes (twice per zoom
 * level): for a length on the ground, so two stops a few zooms apart follow
 * the map in between. It falls back to `smooth` where a stop is not above
 * zero, and is not for a colour.
 */
export type ZoomCurveInterpolation = "smooth" | "linear" | "step" | "geometric";

/** The stops of a curve by zoom, with how it runs between them: `smooth` where it says nothing. */
export interface ZoomCurveStops<Value> {
  readonly [zoom: number]: Value;
  readonly interpolation?: ZoomCurveInterpolation;
}

/**
 * A value that follows the camera zoom: stops of a value at a zoom, as
 * `{ zoom: value }`, and a way to run between neighbouring stops
 * (`ZoomCurveInterpolation`). Below the first stop the value is the first
 * stop's, above the last the last's. A single value is a curve with one
 * stop (at zoom 0), the same at every zoom.
 *
 * Between two stops the value runs on a smoothstep of the zoom, the curve
 * `ImmersiveMapZoomFade` runs on, unless the curve states another
 * `interpolation`: a zoom gesture crossing a stop sees no kink, and a
 * setting reached at a stop holds there instead of overshooting it.
 * Evaluated against the camera zoom each frame, so a zoom gesture plays the
 * change.
 *
 * Every setting that takes a curve takes either form (`ZoomCurveInput`):
 *
 * ```ts
 * settings.shadows({ strength: 0.3 });
 * settings.groundFog({ heightMeters: { 13: 400, 14: 100, 15: 15, interpolation: "geometric" } });
 * ```
 *
 * and stores the stops form, its keys the zooms written canonically
 * (`"15.5"`) and a `smooth` interpolation left out, so two equal curves are
 * equal field by field.
 */
export type ImmersiveMapZoomCurve = ZoomCurveStops<number>;

/** Either form of a curve: one value at every zoom, or stops by zoom in any order. */
export type ZoomCurveInput = number | ImmersiveMapZoomCurve;

/**
 * A colour that follows the camera zoom: the bare colour where it is one at
 * every zoom, or its stops by zoom, in the form of any curve:
 *
 * ```ts
 * theme.labels.city.fillColor = { 0: [0, 0, 0], 5: [1, 1, 1], 7: [0.5, 0, 0.5], interpolation: "step" };
 * ```
 */
export type RgbCurve = Rgb | ZoomCurveStops<Rgb>;
/** A colour with its opacity that follows the camera zoom (`RgbCurve`). */
export type RgbaCurve = Rgba | ZoomCurveStops<Rgba>;

/** One stop of a curve. */
export interface ZoomCurveStop<Value = number> {
  readonly zoom: number;
  readonly value: Value;
}

/**
 * The curve of either form. A number is one stop at zoom 0. Stops need at
 * least one entry and finite zooms, and since an object holds a key once,
 * two stops never lie at one zoom (which would be a jump, what a curve in
 * steps is for). Throws a `RangeError` otherwise, as the Swift curve traps.
 */
export function zoomCurve(input: ZoomCurveInput): ImmersiveMapZoomCurve {
  if (typeof input === "number") {
    return Object.freeze({ 0: input });
  }
  const stops: ZoomCurveStop[] = [];
  for (const [key, value] of Object.entries(input) as [string, unknown][]) {
    if (key === "interpolation") continue;
    const zoom = Number(key);
    if (!Number.isFinite(zoom)) {
      throw new RangeError(`A zoom curve's stops lie at finite zooms, got "${key}"`);
    }
    if (typeof value !== "number") {
      throw new RangeError(`A zoom curve's stop at zoom ${key} is not a number`);
    }
    stops.push({ zoom, value });
  }
  if (stops.length === 0) {
    throw new RangeError("A zoom curve needs at least one stop");
  }
  return zoomCurveOfStops(stops, zoomCurveInterpolation(input));
}

/** The curve of stops, in any order, run between in this way. */
export function zoomCurveOfStops(stops: readonly ZoomCurveStop[], interpolation: ZoomCurveInterpolation): ImmersiveMapZoomCurve {
  const out: Record<number, number> & { interpolation?: ZoomCurveInterpolation } = {};
  for (const stop of stops) out[stop.zoom] = stop.value;
  if (interpolation !== "smooth") out.interpolation = interpolation;
  return Object.freeze(out);
}

/** The stops of a curve, in increasing zoom. */
export function zoomCurveStops<Value>(curve: ZoomCurveStops<Value>): ZoomCurveStop<Value>[] {
  return (Object.entries(curve) as [string, Value][])
    .filter(([key]) => key !== "interpolation")
    .map(([key, value]) => ({ zoom: Number(key), value }))
    .sort((a, b) => a.zoom - b.zoom);
}

/** How a curve runs between its stops. */
export function zoomCurveInterpolation(curve: ZoomCurveStops<unknown>): ZoomCurveInterpolation {
  return curve.interpolation ?? "smooth";
}

/** The value at a camera zoom, `undefined` for an empty curve. `mix` moves a value toward another by a share of the way, `ratio` by an even ratio. */
function valueAt<Value>(
  curve: ZoomCurveStops<Value>,
  zoom: number,
  mix: (from: Value, to: Value, share: number) => Value,
  ratio?: (from: Value, to: Value, share: number) => Value | undefined,
): Value | undefined {
  const stops = zoomCurveStops(curve);
  // The segment the zoom lies in: the first stop past it and the one
  // before. A curve holds a handful of stops, so a linear scan.
  const upper = stops.findIndex((stop) => stop.zoom > zoom);
  const to = stops[upper];
  const from = stops[to === undefined ? stops.length - 1 : upper - 1];
  if (from === undefined) return to?.value;
  if (to === undefined) return from.value;
  const t = (zoom - from.zoom) / (to.zoom - from.zoom);
  const smoothly = () => mix(from.value, to.value, smooth(t));
  switch (zoomCurveInterpolation(curve)) {
    case "smooth":
      return smoothly();
    case "linear":
      return mix(from.value, to.value, t);
    case "step":
      return from.value;
    case "geometric":
      return ratio?.(from.value, to.value, t) ?? smoothly();
  }
}

const mixNumbers = (from: number, to: number, share: number): number => from + (to - from) * share;

/** The value of a curve at a camera zoom. An empty curve is 0. */
export function zoomCurveValue(curve: ImmersiveMapZoomCurve, zoom: number): number {
  const ratio = (from: number, to: number, share: number) => (from > 0 && to > 0 ? from * Math.pow(to / from, share) : undefined);
  return valueAt(curve, zoom, mixNumbers, ratio) ?? 0;
}

/** The colour of a curve at a camera zoom. */
export function colorCurveValue<Color extends Rgb | Rgba>(curve: Color | ZoomCurveStops<Color>, zoom: number): Color {
  if (Array.isArray(curve)) return curve as unknown as Color;
  const mix = (from: Color, to: Color, share: number) => from.map((value, index) => mixNumbers(value, to[index]!, share)) as unknown as Color;
  const color = valueAt(curve as ZoomCurveStops<Color>, zoom, mix);
  if (color === undefined) throw new RangeError("A zoom curve needs at least one stop");
  return color;
}

/** The value, when the curve is the same at every zoom (one stop), and null otherwise. */
export function zoomCurveConstantValue(curve: ImmersiveMapZoomCurve): number | null {
  const stops = zoomCurveStops(curve);
  return stops.length === 1 && stops[0] !== undefined ? stops[0].value : null;
}

/** The curve with `change` applied to the value of every stop. */
export function mapZoomCurve(curve: ImmersiveMapZoomCurve, change: (value: number) => number): ImmersiveMapZoomCurve {
  return zoomCurveOfStops(zoomCurveStops(curve).map((stop) => ({ zoom: stop.zoom, value: change(stop.value) })), zoomCurveInterpolation(curve));
}
