// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { createBackgroundFailureTracker } from "./backgroundFailureTracker";

describe("createBackgroundFailureTracker", () => {
  it("treats one trigger's burst of failures as a single round", () => {
    const tracker = createBackgroundFailureTracker();

    // A sync fans out to four background reads that all fail together.
    expect(tracker.recordFailure(1000)).toBe(false);
    expect(tracker.recordFailure(1010)).toBe(false);
    expect(tracker.recordFailure(1020)).toBe(false);
    expect(tracker.recordFailure(1030)).toBe(false);
  });

  // One trigger's calls fail as each gives up — a status read in a few hundred
  // ms, the remote branch-list at ~4.7s. A narrower window would split one
  // action into several rounds and trip the threshold on the first.
  it("keeps a trigger's fast and slow failures in the same round", () => {
    const tracker = createBackgroundFailureTracker();

    expect(tracker.recordFailure(0)).toBe(false);
    expect(tracker.recordFailure(300)).toBe(false);
    expect(tracker.recordFailure(4_700)).toBe(false);
  });

  // Pins the accepted limit rather than hiding it: a ~30s stall does start a new
  // round, warning one round early — harmless for genuinely stale data.
  it("does start a new round when a single call stalls far longer", () => {
    const tracker = createBackgroundFailureTracker();

    tracker.recordFailure(0);

    expect(tracker.recordFailure(30_000)).toBe(true);
  });

  it("warns once a second, separate round fails", () => {
    const tracker = createBackgroundFailureTracker();

    tracker.recordFailure(1000);

    expect(tracker.recordFailure(60_000)).toBe(true);
  });

  it("does not warn again on further failed rounds", () => {
    const tracker = createBackgroundFailureTracker();

    tracker.recordFailure(1000);
    tracker.recordFailure(60_000);

    expect(tracker.recordFailure(120_000)).toBe(false);
  });

  it("starts over after a reset", () => {
    const tracker = createBackgroundFailureTracker();

    tracker.recordFailure(1000);
    tracker.reset();

    expect(tracker.recordFailure(60_000)).toBe(false);
  });

  // Unlike recordFailure, stays true past the crossing round, so a success of
  // the other cause can tell this one still holds the banner.
  it("reports the threshold as reached from the crossing round until a reset", () => {
    const tracker = createBackgroundFailureTracker();

    tracker.recordFailure(1000);
    expect(tracker.hasReachedThreshold()).toBe(false);
    tracker.recordFailure(60_000);
    expect(tracker.hasReachedThreshold()).toBe(true);
    tracker.recordFailure(120_000);
    expect(tracker.hasReachedThreshold()).toBe(true);
    tracker.reset();
    expect(tracker.hasReachedThreshold()).toBe(false);
  });
});
