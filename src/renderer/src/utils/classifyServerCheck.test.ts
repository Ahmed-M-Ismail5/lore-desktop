// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { classifyServerCheck } from "./classifyServerCheck";

import type {
  ServerCheckClassification,
  ServerCheckEvidence,
  ServerRemoteFields,
} from "./classifyServerCheck";

const reachable: ServerRemoteFields = {
  remoteAvailable: true,
  remoteAuthorized: true,
  remoteUnauthenticated: false,
};
// What Lore reports, with exit status 0, for a server that never answers.
const unavailable: ServerRemoteFields = {
  remoteAvailable: false,
  remoteAuthorized: false,
  remoteUnauthenticated: false,
};
const unauthorized: ServerRemoteFields = {
  ...reachable,
  remoteAuthorized: false,
};
const unauthenticated: ServerRemoteFields = {
  remoteAvailable: false,
  remoteAuthorized: false,
  remoteUnauthenticated: true,
};
// Every remote field is zero on a local read.
const localRead: ServerRemoteFields = unavailable;

const evidence = (
  overrides: Partial<ServerCheckEvidence>
): ServerCheckEvidence => ({
  notLoggedInLog: false,
  isAuthless: false,
  ...overrides,
});

describe("classifyServerCheck", () => {
  it.each<[string, Partial<ServerCheckEvidence>, ServerCheckClassification]>([
    ["refused", { failure: "refused" }, "refused"],
    [
      "refused, even with a not-logged-in log",
      { failure: "refused", notLoggedInLog: true },
      "refused",
    ],
    ["a thrown failure", { failure: "error" }, "unreachable"],
    [
      "a thrown failure after an available event",
      { failure: "error", remote: reachable },
      "unreachable",
    ],
    [
      "a thrown failure with a not-logged-in log",
      { failure: "error", notLoggedInLog: true },
      "notLoggedIn",
    ],
    [
      "a thrown failure with remoteUnauthenticated",
      { failure: "error", remote: unauthenticated },
      "notLoggedIn",
    ],
    [
      "a not-logged-in log on a successful exit",
      { notLoggedInLog: true, remote: unavailable },
      "notLoggedIn",
    ],
    [
      "remoteUnauthenticated on a successful exit",
      { remote: unauthenticated },
      "notLoggedIn",
    ],
    [
      "authless with a not-logged-in log",
      { isAuthless: true, notLoggedInLog: true, remote: unavailable },
      "authless",
    ],
    [
      "authless with remoteUnauthenticated",
      { isAuthless: true, remote: unauthenticated },
      "authless",
    ],
    [
      "authless with remoteUnauthenticated on a thrown failure",
      { isAuthless: true, failure: "error", remote: unauthenticated },
      "authless",
    ],
    [
      "remoteAvailable false on a successful exit",
      { remote: unavailable },
      "unreachable",
    ],
    [
      "authless with remoteAvailable false and no unauthenticated signal",
      { isAuthless: true, remote: unavailable },
      "unreachable",
    ],
    ["available but not authorized", { remote: unauthorized }, "unreachable"],
    ["no revision event on a successful exit", {}, "unreachable"],
    ["a local read's zeroed fields", { remote: localRead }, "unreachable"],
    ["available and authorized", { remote: reachable }, "reachable"],
    [
      "authless, available and authorized",
      { isAuthless: true, remote: reachable },
      "reachable",
    ],
  ])("%s", (_label, overrides, expected) => {
    expect(classifyServerCheck(evidence(overrides))).toBe(expected);
  });
});
