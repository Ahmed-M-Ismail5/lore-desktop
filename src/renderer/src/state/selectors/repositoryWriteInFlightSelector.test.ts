// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { repositoryWriteInFlightSelector } from "./repositoryWriteInFlightSelector";

import type { RootState } from "../store";

const stateWith = (branches: object): RootState =>
  ({
    revisions: { isCommitting: false, isSyncing: false },
    branches: { isSwitchingBranch: false, ...branches },
  }) as unknown as RootState;

describe("repositoryWriteInFlightSelector merge", () => {
  it("is busy while the merge invoke is running", () => {
    expect(
      repositoryWriteInFlightSelector(
        stateWith({ isMergingBranch: true, mergeReleaseCandidates: null })
      )
    ).toBe(true);
  });

  it("is idle once the merge settled, though the gate awaits a refresh", () => {
    expect(
      repositoryWriteInFlightSelector(
        stateWith({ isMergingBranch: true, mergeReleaseCandidates: {} })
      )
    ).toBe(false);
  });
});
