// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";

import {
  interpretAuthEvents,
  isAuthlessErrorMessage,
  needsReauth,
} from "./authResult";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// Minimal event factories. The helpers only inspect `tag` and `data` so we
// cast through unknown to keep the fixtures focused on what matters.
const complete = (status: number): LoreEvent =>
  ({
    userContext: 0,
    tag: LoreEventTag.COMPLETE,
    tagName: "complete",
    data: { status },
  }) as unknown as LoreEvent;

const completeWithError = (status: number, message: string): LoreEvent =>
  ({
    userContext: 0,
    tag: LoreEventTag.COMPLETE,
    tagName: "complete",
    data: { status, error: { errorCode: status, message, traceLocations: [] } },
  }) as unknown as LoreEvent;

const end = (): LoreEvent =>
  ({
    userContext: 0,
    tag: LoreEventTag.END,
    tagName: "end",
    data: { unused: 0 },
  }) as unknown as LoreEvent;

const grpcLog = (message: string): LoreEvent =>
  ({
    userContext: 0,
    tag: LoreEventTag.LOG,
    tagName: "log",
    data: {
      level: LoreLogLevel.DEBUG,
      category: 0,
      timestamp: 0,
      location: "lore_transport::grpc",
      message,
    },
  }) as unknown as LoreEvent;

const tokenEvent = (
  expiresMsFromNow: number,
  { sessionValid = true, refreshable = false } = {}
): LoreEvent =>
  ({
    userContext: 0,
    tag: LoreEventTag.AUTH_USER_TOKEN,
    tagName: "authUserToken",
    data: {
      id: "user-id",
      name: "Test User",
      token: "jwt",
      preferredUsername: "test.user",
      flagServiceAccount: false,
      expires: Date.now() + expiresMsFromNow,
      refreshExpires: refreshable ? Date.now() + 24 * 60 * 60 * 1000 : 0,
      refreshable,
      sessionValid,
    },
  }) as unknown as LoreEvent;

describe("interpretAuthEvents", () => {
  it("flags authless when complete(status:0) + no token + no gRPC traffic", () => {
    const result = interpretAuthEvents([complete(0), end()]);
    expect(result).toEqual({
      succeeded: true,
      isAuthless: true,
      notAuthenticated: false,
      notAuthorized: false,
      tokenEvent: undefined,
    });
  });

  it("flags authless on complete status 9 (operation not supported: no auth endpoint)", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: lores://someserver.example.net/"),
      grpcLog("gRPC connected in 100ms"),
      complete(9),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
    expect(result.notAuthenticated).toBe(false);
    expect(needsReauth(result)).toBe(false);
  });

  // 18 means token not found now; must not count as "no login needed".
  it("does not flag authless on complete status 18 (token not found, unrelated)", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: lores://someserver.example.net/"),
      grpcLog("gRPC connected in 100ms"),
      complete(18),
      end(),
    ]);
    expect(result.isAuthless).toBe(false);
  });

  // Status 18 used to be misread as authless (no auth endpoint), which skipped
  // the login prompt; a no-token server must still trigger one.
  it("needs reauth on complete status 18 (no saved login)", () => {
    const result = interpretAuthEvents([complete(18), end()]);
    expect(needsReauth(result)).toBe(true);
  });

  it("flags not-authenticated (needs login) on complete status 16", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: lores://someserver.example.net/"),
      grpcLog("gRPC connected in 100ms"),
      complete(16),
      end(),
    ]);
    expect(result.isAuthless).toBe(false);
    expect(result.notAuthenticated).toBe(true);
    expect(result.succeeded).toBe(false);
    expect(needsReauth(result)).toBe(true);
  });

  // The old, wrong value this check used to compare against, before Lore's
  // 2026-08-28 error code renumbering (status 18, TokenNotFound, now sits here).
  it("does not flag not-authenticated on complete status 12 (unrelated)", () => {
    const result = interpretAuthEvents([complete(12), end()]);
    expect(result.notAuthenticated).toBe(false);
  });

  it("flags not-authorized (wrong account) on complete status 17", () => {
    // Logged in with the wrong account (e.g. service vs personal): the token is
    // valid, the server just denies it.
    const token = tokenEvent(60 * 60 * 1000);
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: lores://someserver.example.net/"),
      grpcLog("gRPC connected in 100ms"),
      token,
      complete(17),
      end(),
    ]);
    expect(result.notAuthorized).toBe(true);
    expect(result.isAuthless).toBe(false);
    expect(result.notAuthenticated).toBe(false);
    expect(result.succeeded).toBe(false);
    // The caller scopes the logout to this identity before logging in again.
    expect(result.tokenEvent).toBe(token);
    expect(needsReauth(result)).toBe(true);
  });

  // The old, wrong value this check used to compare against.
  it("does not flag not-authorized on complete status 7 (unrelated)", () => {
    const result = interpretAuthEvents([complete(7), end()]);
    expect(result.notAuthorized).toBe(false);
  });

  it("keeps authless winning over status 17", () => {
    const result = interpretAuthEvents([
      completeWithError(17, "No authentication configured on server"),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
    expect(result.notAuthorized).toBe(false);
    expect(needsReauth(result)).toBe(false);
  });

  it("does NOT flag not-authorized for other failure statuses", () => {
    const result = interpretAuthEvents([complete(1), end()]);
    expect(result.notAuthorized).toBe(false);
  });

  it("does NOT flag authless when gRPC traffic was observed (auth-required server with missing identity)", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: https://urc.example.net/"),
      grpcLog("gRPC connected in 100ms"),
      complete(0),
      end(),
    ]);
    expect(result.isAuthless).toBe(false);
    expect(result.succeeded).toBe(true);
    expect(result.tokenEvent).toBeUndefined();
  });

  it("returns the token event when present", () => {
    const token = tokenEvent(60 * 60 * 1000);
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      token,
      complete(0),
      end(),
    ]);
    expect(result.tokenEvent).toBe(token);
    expect(result.isAuthless).toBe(false);
    expect(result.succeeded).toBe(true);
  });

  it("reports failure when complete status is non-zero with no auth-endpoint signal", () => {
    const result = interpretAuthEvents([complete(1), end()]);
    expect(result.succeeded).toBe(false);
    expect(result.isAuthless).toBe(false);
  });

  it("reports failure when no complete event is present", () => {
    const result = interpretAuthEvents([end()]);
    expect(result.succeeded).toBe(false);
    expect(result.isAuthless).toBe(false);
  });

  it("flags explicit authless when SDK reports 'No auth endpoint available'", () => {
    const result = interpretAuthEvents([
      completeWithError(1, "No auth endpoint available"),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
    // status:1 but authless wins downstream.
    expect(result.succeeded).toBe(false);
    expect(result.tokenEvent).toBeUndefined();
  });

  it("flags explicit authless even when the message has different casing", () => {
    const result = interpretAuthEvents([
      completeWithError(1, "NO AUTH ENDPOINT AVAILABLE"),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
  });

  it("flags authless when the server reports auth is disabled, even after gRPC traffic", () => {
    // A reachable server with auth turned off: gRPC traffic occurs, then the
    // SDK reports "No authentication configured on server". Must be authless so
    // the clone/load flow skips the login it cannot complete.
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: urcs://localhost:41337/"),
      grpcLog("gRPC connected in 100ms"),
      completeWithError(1, "No authentication configured on server"),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
    expect(needsReauth(result)).toBe(false);
  });

  it("flags authless when only the COMPLETE error message says so", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting: lores://localhost:41337/"),
      completeWithError(-1, "No authentication configured on server"),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
    expect(result.notAuthenticated).toBe(false);
    expect(needsReauth(result)).toBe(false);
  });

  it("keeps authless winning over status 16 when the COMPLETE message says so", () => {
    const result = interpretAuthEvents([
      completeWithError(16, "No authentication configured on server"),
      end(),
    ]);
    expect(result.isAuthless).toBe(true);
    expect(result.notAuthenticated).toBe(false);
  });

  it("does NOT flag authless for an unrelated COMPLETE error message", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      completeWithError(-1, "Failed to exchange token"),
      end(),
    ]);
    expect(result.isAuthless).toBe(false);
    expect(needsReauth(result)).toBe(true);
  });
});

describe("isAuthlessErrorMessage", () => {
  it("matches the auth-disabled server message", () => {
    expect(
      isAuthlessErrorMessage("No authentication configured on server")
    ).toBe(true);
  });

  it("matches the no-endpoint message", () => {
    expect(isAuthlessErrorMessage("No auth endpoint available")).toBe(true);
  });

  it("matches regardless of casing or surrounding text", () => {
    expect(
      isAuthlessErrorMessage(
        "relay: NO AUTHENTICATION CONFIGURED ON SERVER (code 7)"
      )
    ).toBe(true);
  });

  it("does not match unrelated errors or missing messages", () => {
    expect(
      isAuthlessErrorMessage("This repository name is already taken.")
    ).toBe(false);
    expect(isAuthlessErrorMessage(undefined)).toBe(false);
    expect(isAuthlessErrorMessage("")).toBe(false);
  });
});

describe("needsReauth", () => {
  it("returns false for authless results", () => {
    const result = interpretAuthEvents([complete(0), end()]);
    expect(needsReauth(result)).toBe(false);
  });

  it("returns false for a valid token with plenty of runway", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      tokenEvent(60 * 60 * 1000),
      complete(0),
      end(),
    ]);
    expect(needsReauth(result)).toBe(false);
  });

  it("[sessionValid] returns false for a valid session whose token expires in 5 minutes", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      tokenEvent(5 * 60 * 1000),
      complete(0),
      end(),
    ]);
    expect(needsReauth(result)).toBe(false);
  });

  it("[sessionValid] returns false for an expired token the refresh token can still renew", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      tokenEvent(-60 * 1000, { refreshable: true }),
      complete(0),
      end(),
    ]);
    expect(needsReauth(result)).toBe(false);
  });

  it("[sessionValid] returns true for an invalid session even with an hour left on the token", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      tokenEvent(60 * 60 * 1000, { sessionValid: false }),
      complete(0),
      end(),
    ]);
    expect(needsReauth(result)).toBe(true);
  });

  it("returns true when contacted an auth endpoint but got no token", () => {
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      complete(0),
      end(),
    ]);
    expect(needsReauth(result)).toBe(true);
  });

  it("returns true on failed call without explicit authless signal", () => {
    const result = interpretAuthEvents([complete(1), end()]);
    expect(needsReauth(result)).toBe(true);
  });

  it("returns false for explicit authless even though status is non-zero", () => {
    const result = interpretAuthEvents([
      completeWithError(1, "No auth endpoint available"),
      end(),
    ]);
    expect(needsReauth(result)).toBe(false);
  });

  it("returns true on complete status 16 (not authenticated)", () => {
    const result = interpretAuthEvents([complete(16), end()]);
    expect(needsReauth(result)).toBe(true);
  });

  it("[sessionValid] returns true on complete status 17 (not authorized) even with a valid session", () => {
    // The session is valid, so only the status-17 branch can force the
    // re-login that lets the user switch accounts.
    const result = interpretAuthEvents([
      grpcLog("gRPC connecting"),
      tokenEvent(60 * 60 * 1000, { sessionValid: true }),
      complete(17),
      end(),
    ]);
    expect(needsReauth(result)).toBe(true);
  });

  it("returns false on complete status 9 (authless server)", () => {
    const result = interpretAuthEvents([complete(9), end()]);
    expect(needsReauth(result)).toBe(false);
  });
});
