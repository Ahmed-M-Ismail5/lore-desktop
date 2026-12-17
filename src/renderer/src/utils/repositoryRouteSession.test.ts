// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import {
  clearSkippedCheckDirty,
  hasSkippedCheckDirty,
  recordSkippedCheckDirty,
} from "./repositoryRouteSession";

describe("skipped checkDirty", () => {
  it("is consumed once per repository path", () => {
    recordSkippedCheckDirty("/repo/a");
    expect(hasSkippedCheckDirty("/repo/b")).toBe(false);
    expect(hasSkippedCheckDirty("/repo/a")).toBe(true);
    expect(hasSkippedCheckDirty("/repo/a")).toBe(true);
    clearSkippedCheckDirty("/repo/a");
    expect(hasSkippedCheckDirty("/repo/a")).toBe(false);
  });
});
