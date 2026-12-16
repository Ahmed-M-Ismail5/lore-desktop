// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Interprets the authLocalUserInfo event stream for a non-local-only repo:
// authless (no auth endpoint), not-authenticated (has auth, no valid token),
// not-authorized (valid token, wrong account), or authenticated.

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { isGrpcTransportLog } from "@shared/loreLogRelevance";

import type {
  LoreAuthUserTokenEvent,
  LoreCompleteEvent,
  LoreEvent,
} from "@lore-vcs/sdk/types/events";

const REAUTH_THRESHOLD_MS = 10 * 60 * 1000; // 10 minutes

// Numeric `status` on the terminal COMPLETE event (not the LoreErrorCode enum).
const COMPLETE_STATUS_OPERATION_NOT_SUPPORTED = 9; // no auth endpoint => authless
const COMPLETE_STATUS_NOT_AUTHENTICATED = 16; // has auth, no valid token
const COMPLETE_STATUS_NOT_AUTHORIZED = 17; // valid token, denied by the server

// Authless reported only as text, in COMPLETE error.message, with a generic status: the SDK has no error code for it
// (LoreErrorCode covers none). Not a legacy-only path: an unreachable remote
// lands here too with status 1, since lore reports a failed gRPC connect as
// "no auth endpoint available".
// Lore error 111: a repository created with --offline has no remote to log into.
const NO_REMOTE_ERROR_MESSAGE = "no remote configured";

const AUTHLESS_ERROR_MESSAGES = [
  NO_REMOTE_ERROR_MESSAGE,
  "no auth endpoint available",
  "no authentication configured on server",
];

export function isNoRemoteError(err: unknown): boolean {
  return (
    err instanceof Error &&
    err.message.toLowerCase().includes(NO_REMOTE_ERROR_MESSAGE)
  );
}

export function isAuthlessErrorMessage(message: string | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return AUTHLESS_ERROR_MESSAGES.some((msg) => lower.includes(msg));
}

export function isAuthlessError(err: unknown): boolean {
  return isAuthlessErrorMessage(err instanceof Error ? err.message : undefined);
}

// The name survives thunk error serialization, unlike an instanceof check.
export const NOT_AUTHENTICATED_ERROR_NAME = "NotAuthenticatedError";

export function createNotAuthenticatedError(): Error {
  const error = new Error("Not authenticated");
  error.name = NOT_AUTHENTICATED_ERROR_NAME;
  return error;
}

export interface AuthResult {
  succeeded: boolean;
  isAuthless: boolean;
  // Server has auth but we hold no valid token: callers show a login prompt
  // rather than a hard error.
  notAuthenticated: boolean;
  // Token rejected by the server — typically the wrong account (personal vs
  // service). Callers must drop the cached identity before logging in again, or
  // lore reuses it and the denial repeats.
  notAuthorized: boolean;
  tokenEvent: LoreAuthUserTokenEvent | undefined;
}

export function interpretAuthEvents(events: LoreEvent[]): AuthResult {
  const completeEvent = events.find(
    (e): e is LoreCompleteEvent => e.tag === LoreEventTag.COMPLETE
  );
  const tokenEvent = events.find((e) => e.tag === LoreEventTag.AUTH_USER_TOKEN);
  const contactedAuthEndpoint = events.some(isGrpcTransportLog);
  const completeStatus = completeEvent?.data.status;
  const statusAuthless =
    completeStatus === COMPLETE_STATUS_OPERATION_NOT_SUPPORTED;
  const explicitAuthless = isAuthlessErrorMessage(
    completeEvent?.data.error?.message
  );
  const succeeded = completeStatus === 0;
  const silentAuthless = succeeded && !tokenEvent && !contactedAuthEndpoint;
  const isAuthless = statusAuthless || silentAuthless || explicitAuthless;
  return {
    succeeded,
    isAuthless,
    // Authless wins: a server without an endpoint can't be "not authenticated".
    notAuthenticated:
      !isAuthless && completeStatus === COMPLETE_STATUS_NOT_AUTHENTICATED,
    notAuthorized:
      !isAuthless && completeStatus === COMPLETE_STATUS_NOT_AUTHORIZED,
    tokenEvent,
  };
}

// Authless wins over status: explicit authless has status:1 but nothing to log
// into.
export function needsReauth(result: AuthResult): boolean {
  if (result.isAuthless) return false;
  if (result.notAuthenticated) return true;
  if (result.notAuthorized) return true;
  if (!result.succeeded) return true;
  if (!result.tokenEvent) return true;
  return result.tokenEvent.data.expires - Date.now() < REAUTH_THRESHOLD_MS;
}
