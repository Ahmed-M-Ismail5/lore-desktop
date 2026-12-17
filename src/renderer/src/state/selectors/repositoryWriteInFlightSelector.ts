// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { RootState } from "../store";

// Thunk-level flags cover the gaps between a multi-step write's invokes, which
// the per-invoke write counter cannot see.
export const repositoryWriteInFlightSelector = (state: RootState): boolean =>
  Boolean(
    state.revisions?.isCommitting ||
    state.revisions?.isSyncing ||
    state.branches?.isSwitchingBranch ||
    // Candidates open once the merge invoke settles; after that the flag only
    // waits on a status refresh that route exit suppresses.
    (state.branches?.isMergingBranch && !state.branches?.mergeReleaseCandidates)
  );
