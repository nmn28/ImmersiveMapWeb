// Copyright (c) 2025-2026 Artem Bobkin.
// SPDX-License-Identifier: MIT

import type { LabelOpacityFrame } from "../../style/theme.ts";
import type { PreparedLabelTextStyle } from "../../tile/store/prepared-labels.ts";
import { smooth } from "../../math/scalar.ts";

/** The opacity a label of the style draws at: its own under the frame's factor for its kind (the Swift `LabelOpacityFrame.opacity(of:)`). */
export function labelOpacityOf(style: PreparedLabelTextStyle, frame: LabelOpacityFrame): number {
  return style.opacity * (style.isPointOfInterest ? frame.pois : frame.names);
}

/**
 * The share of the overview's content drawn at a camera zoom (the Swift
 * `ImmersiveMapZoomFade.overview`, a fade in from zoom 0 to 1): the labels
 * of the first zoom level come in as the camera leaves the whole planet.
 */
export function overviewFadeAlpha(zoom: number): number {
  return smooth(zoom);
}
