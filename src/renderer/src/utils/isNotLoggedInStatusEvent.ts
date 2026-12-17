// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { isNotAuthenticatedLog } from "@shared/loreLogRelevance";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// Whether a repositoryStatus event says the session is signed out. Every
// status reader decides this here, so they cannot disagree.
export function isNotLoggedInStatusEvent(event: LoreEvent): boolean {
  return isNotAuthenticatedLog(event);
}
