// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { assertNoCommandKeyCollisions } from "../commandKeyCollisions";

const fn = () => undefined;

describe("assertNoCommandKeyCollisions", () => {
  it("accepts disjoint registrations", () => {
    expect(() =>
      assertNoCommandKeyCollisions(
        ["app.versions"],
        [{ commands: { "repository.open": fn } }, {}]
      )
    ).not.toThrow();
  });

  it("ignores $-prefixed metadata keys", () => {
    expect(() =>
      assertNoCommandKeyCollisions(["$meta"], [{ commands: { $meta: fn } }])
    ).not.toThrow();
  });

  it("throws naming the colliding key", () => {
    expect(() =>
      assertNoCommandKeyCollisions(
        ["app.versions", "a.b"],
        [{ commands: { "x.y": fn } }, { commands: { "app.versions": fn } }]
      )
    ).toThrow(
      /both main and renderer domains: "app\.versions"\. Dispatch would depend on which process/
    );
  });

  it("does not treat prototype names as collisions", () => {
    expect(() =>
      assertNoCommandKeyCollisions(["a"], [{ commands: { toString: fn } }])
    ).not.toThrow();
  });
});
