// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { LoreRepositoryStatusRevisionEventData } from "@lore-vcs/sdk/types/events";

export type ServerRemoteFields = Pick<
  LoreRepositoryStatusRevisionEventData,
  "remoteAvailable" | "remoteAuthorized" | "remoteUnauthenticated"
>;

export interface ServerCheckEvidence {
  // The status call threw; `refused` when it was a WouldBlockError.
  failure?: "refused" | "error";
  // The status call logged that no session reached the server.
  notLoggedInLog: boolean;
  // Remote fields of its last REPOSITORY_STATUS_REVISION event, if any.
  remote?: ServerRemoteFields;
  isAuthless: boolean;
}

// refused: another process held the repository, so the server was never asked.
// authless: the server takes no sign-in, so its "not authenticated" is expected.
// notLoggedIn still needs the sign-in confirmation before it is final.
export type ServerCheckClassification =
  | "reachable"
  | "unreachable"
  | "notLoggedIn"
  | "authless"
  | "refused";

// With an unreachable server Lore's status call still exits 0 and reports the
// failure only in the revision event, so reachable needs positive evidence:
// the server was available and gave an authoritative (authorized) answer.
export function classifyServerCheck({
  failure,
  notLoggedInLog,
  remote,
  isAuthless,
}: ServerCheckEvidence): ServerCheckClassification {
  if (failure === "refused") return "refused";
  if (notLoggedInLog || remote?.remoteUnauthenticated) {
    // Authless servers always answer "not authenticated".
    return isAuthless ? "authless" : "notLoggedIn";
  }
  if (failure) return "unreachable";
  if (!remote?.remoteAvailable || !remote.remoteAuthorized) {
    return "unreachable";
  }
  return "reachable";
}
