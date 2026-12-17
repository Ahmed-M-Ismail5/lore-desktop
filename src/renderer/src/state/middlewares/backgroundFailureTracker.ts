// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export interface BackgroundFailureTracker {
  // Returns true when this failure is the one that crosses the warn threshold.
  recordFailure: (now: number) => boolean;
  hasReachedThreshold: () => boolean;
  // Clears counted rounds: on success (data is fresh) and on repo switch
  // (the old repo's rounds say nothing about the new one).
  reset: () => void;
}

// A round is one trigger's burst: a sync fans out to four reads that fail as
// each gives up, from a few hundred ms (status) to ~4.7s (remote branch-list).
// The window must clear the slowest or one sync counts as several rounds and
// trips the threshold alone. Measured from the round's FIRST failure, so a
// trickle cannot extend a round indefinitely.
//
// Accepted limit: an unresolvable host can stall one call ~30s, splitting an
// action in two and warning a round early — harmless for genuinely stale data.
const BURST_WINDOW_MS = 10_000;

// Two failed rounds, not one: a single blip is not worth a banner, and the next
// background refresh usually lands within seconds anyway.
const WARN_AFTER_ROUNDS = 2;

export function createBackgroundFailureTracker(): BackgroundFailureTracker {
  let roundStartedAt: number | undefined;
  let failedRounds = 0;

  return {
    recordFailure: (now: number) => {
      const isSameRound =
        roundStartedAt !== undefined && now - roundStartedAt < BURST_WINDOW_MS;
      if (isSameRound) return false;

      roundStartedAt = now;

      failedRounds += 1;
      // Equality, not >=: warn on the crossing round only, even if the user
      // dismissed the banner. A success resets, so a later relapse warns again.
      return failedRounds === WARN_AFTER_ROUNDS;
    },
    hasReachedThreshold: () => failedRounds >= WARN_AFTER_ROUNDS,
    reset: () => {
      roundStartedAt = undefined;
      failedRounds = 0;
    },
  };
}
