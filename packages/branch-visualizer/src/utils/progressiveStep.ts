// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  PROGRESSIVE_ROUND_REVISION_TARGET,
  PROGRESSIVE_STEP_MAX_FACTOR,
  PROGRESSIVE_STEP_MIN_MS,
} from "./graph/constants";

export const firstProgressiveStep = (
  initialTimeSpan: number | null,
  revisionsLoaded: number
): number => {
  const span = initialTimeSpan ?? 0;
  const step =
    revisionsLoaded > 0
      ? (span * PROGRESSIVE_ROUND_REVISION_TARGET) / revisionsLoaded
      : span;
  return Math.max(PROGRESSIVE_STEP_MIN_MS, step);
};

export const scaleProgressiveStep = (
  step: number,
  revisionsAdded: number
): number => {
  const wanted =
    revisionsAdded > 0
      ? (step * PROGRESSIVE_ROUND_REVISION_TARGET) / revisionsAdded
      : Infinity;
  const limited = Math.min(
    step * PROGRESSIVE_STEP_MAX_FACTOR,
    Math.max(step / PROGRESSIVE_STEP_MAX_FACTOR, wanted)
  );
  return Math.max(PROGRESSIVE_STEP_MIN_MS, limited);
};
