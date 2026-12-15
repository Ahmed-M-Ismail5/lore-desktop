// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { escalateSupersededCancels } from "./awaitLoreInvoke";
import { branchListQueueKey } from "./branchListScope";
import { cancelRepositoryScans } from "./cancelRepositoryScans";
import { cancelReads, isSameRepositoryPath } from "./loreReadCancellation";

import type { ScannableRepository } from "./cancelRepositoryScans";

// Status reads and scans of this repository describe the branch being left, and
// their native calls hold the repository lock a switch needs. On a large
// repository the post-switch refresh of the previous switch can still be
// running, so the next switch would stall behind it. Unlike a superseded load's
// cancel, joined reads are cancelled too: every sharer is equally stale.
export function cancelReadsForBranchSwitch(
  repositories: Record<string, ScannableRepository | undefined>,
  repositoryPath: string
): void {
  const isThisRepository = (read: { repositoryPath: string }) =>
    isSameRepositoryPath(read.repositoryPath, repositoryPath);
  cancelReads("revisionHistory", isThisRepository);
  // Opening the branch switcher can start a remote listing that streams for
  // minutes on a large repository; branchListMiddleware relists it once the
  // switch settles.
  const remoteListPrefix = branchListQueueKey("remote", "");
  cancelReads(
    "branchList",
    (read) =>
      isThisRepository(read) &&
      (read.queueKey ?? "").startsWith(remoteListPrefix)
  );
  cancelReads("repositoryStatus", isThisRepository, "branchSwitch");
  escalateSupersededCancels(repositoryPath);
  cancelRepositoryScans(repositories, isThisRepository);
}
