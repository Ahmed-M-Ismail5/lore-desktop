// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import deepmerge from "@fastify/deepmerge";
import { ADOPTED_SCOPED_SLICE_KEYS } from "@shared/reduxStateSlices";

import type { RootState } from "./store";
import type { ReduxStateSlices } from "@shared/reduxStateSlices";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Replaces each slice rather than merging into the live one, so the result is
// what a fresh launch on the repository restores. Merged over the defaults
// only, as at boot: merging over live state would concatenate view rules.
export const restoreScopedSlices = (
  state: RootState,
  slices: ReduxStateSlices,
  defaults: RootState
): RootState => {
  const next: Record<string, unknown> = { ...state };
  for (const key of ADOPTED_SCOPED_SLICE_KEYS) {
    const value = slices[key];
    if (!isRecord(value)) continue;
    next[key] = deepmerge()(defaults[key], value);
  }
  return next as RootState;
};
