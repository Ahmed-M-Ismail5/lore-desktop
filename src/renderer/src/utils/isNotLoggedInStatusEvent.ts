// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { isNotAuthenticatedLog } from "@shared/loreLogRelevance";

import type {
  LoreEvent,
  LoreRepositoryStatusRevisionEvent,
} from "@lore-vcs/sdk/types/events";

// Lore reports a signed-out session on a repositoryStatus read in one of two
// ways, and a reader must check both.

// Older lore's "not authenticated" LOG. It stands even if the read then fails.
export function isNotLoggedInStatusEvent(event: LoreEvent): boolean {
  return isNotAuthenticatedLog(event);
}

// Newer lore completes the read normally and sets remoteUnauthenticated on the
// revision event instead. The event arrives before COMPLETE, so callers count
// it only once the read succeeds; a read that then fails keeps its own error.
// A local read zeroes every remote field, so it never reports this.
export function isUnauthenticatedStatusRevision(
  event: LoreEvent,
  { local }: { local: boolean }
): boolean {
  return (
    !local &&
    event.tag === LoreEventTag.REPOSITORY_STATUS_REVISION &&
    Boolean(
      (event as LoreRepositoryStatusRevisionEvent).data.remoteUnauthenticated
    )
  );
}
