// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { lore, LoreError } from "@lore-vcs/sdk";
import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";

import { hasRepositoryMarkerAsync } from "../utils/repositoryMarker";

// Asks the SDK rather than checking for `.lore`/`.urc` on disk, which a
// renderer-chosen folder could spoof. revisionOnly: only the resolve result
// matters here, not a diff, so this stays cheap on every call.
// The SDK's iterator throws a LoreError once a command completes non-zero, so a
// plain folder surfaces as a throw, not as a failed COMPLETE. Only REPOSITORY_NOT_FOUND on
// a folder with no .lore/.urc marker counts as "not a repository"; any other
// failure is rethrown so isRepositoryWithTimeout treats it as inconclusive and
// retryable.
async function isDefinitiveSdkRefusal(
  error: unknown,
  repoPath: string
): Promise<boolean> {
  if (!(error instanceof LoreError)) return false;
  return (
    error.errorDetail?.errorCode === LoreErrorCode.REPOSITORY_NOT_FOUND &&
    !(await hasRepositoryMarkerAsync(repoPath))
  );
}

export async function isLoreRepository(repoPath: string): Promise<boolean> {
  let completeStatus: number | undefined;
  try {
    const iter = lore
      .repositoryStatus(
        { repositoryPath: repoPath },
        { staged: false, revisionOnly: true }
      )
      .asyncIter();
    for await (const event of iter) {
      if (event.tag === LoreEventTag.COMPLETE) {
        completeStatus = event.data.status;
      }
    }
  } catch (error) {
    if (await isDefinitiveSdkRefusal(error, repoPath)) return false;
    throw error;
  }
  return completeStatus === 0;
}
