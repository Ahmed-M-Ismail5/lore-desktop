// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { mayAdvanceEpoch } from "./epochAdvancingCalls";

describe("mayAdvanceEpoch", () => {
  it.each([
    "revisionHistory",
    "branchList",
    "revisionInfo",
    "fileDiff",
    "notificationSubscribe",
  ])("treats %s as a read", (call) => {
    expect(mayAdvanceEpoch(call, {})).toBe(false);
  });

  it.each([
    "fileStage",
    "fileDirty",
    "revisionCommit",
    "branchSwitch",
    "revisionSync",
    "toString",
  ])("treats %s as a possible write", (call) => {
    expect(mayAdvanceEpoch(call, {})).toBe(true);
  });

  it("treats a plain status as a read", () => {
    expect(mayAdvanceEpoch("repositoryStatus", { staged: true })).toBe(false);
    expect(mayAdvanceEpoch("repositoryStatus", undefined)).toBe(false);
  });

  it.each(["checkDirty", "scan", "reset"])(
    "treats a status with %s as a possible write",
    (flag) => {
      expect(mayAdvanceEpoch("repositoryStatus", { [flag]: true })).toBe(true);
    }
  );
});
