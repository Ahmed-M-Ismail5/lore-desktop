// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { ICullBounds } from "./culling";
import type { IViewportDimensions } from "../../types/types";
import type { IViewportState } from "../hooks/useViewport";

export const CULL_BUFFER_PX = 200;
const CULL_STEP_SCREEN_PX = 200;

const UNBOUNDED: ICullBounds = {
  minX: -Infinity,
  maxX: Infinity,
  minY: -Infinity,
  maxY: Infinity,
};

const snapDown = (value: number, step: number) =>
  Math.floor(value / step) * step;
// A fixed span from the snapped near edge moves both edges in the same frame;
// snapping each edge on its own would cull twice per step.
const gridSpan = (visible: number, step: number) =>
  Math.ceil((visible + 2 * CULL_BUFFER_PX + step) / step) * step;

// Culling walks every node and edge, which on a repository with thousands of
// branches costs more than a frame. Bounds snapped outward to a screen-space
// grid stay equal across small pans, so the cull reruns only once per step.
export const cullBoundsForViewport = (
  viewport: IViewportState,
  dimensions: IViewportDimensions
): ICullBounds => {
  if (dimensions.width === 0 || dimensions.height === 0) return UNBOUNDED;
  const { scale } = viewport;
  const step = CULL_STEP_SCREEN_PX / scale;
  const minX = snapDown(-viewport.x / scale - CULL_BUFFER_PX, step);
  const minY = snapDown(-viewport.y / scale - CULL_BUFFER_PX, step);
  return {
    minX,
    maxX: minX + gridSpan(dimensions.width / scale, step),
    minY,
    maxY: minY + gridSpan(dimensions.height / scale, step),
  };
};

export const sameCullBounds = (a: ICullBounds, b: ICullBounds): boolean =>
  a.minX === b.minX &&
  a.maxX === b.maxX &&
  a.minY === b.minY &&
  a.maxY === b.maxY;
