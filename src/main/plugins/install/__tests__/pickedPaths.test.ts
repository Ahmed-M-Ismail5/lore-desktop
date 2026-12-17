// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { createPickedPaths } from "../pickedPaths";

const FP = "a".repeat(64);

describe("pickedPaths", () => {
  it("keeps the issued fingerprint when the same path is picked again", () => {
    const picked = createPickedPaths();
    picked.record("/a.zip");
    picked.issue("/a.zip", FP);
    picked.record("/a.zip");
    expect(picked.isIssued("/a.zip", FP)).toBe(true);
  });

  it("keeps an earlier fingerprint valid when a stale inspection issues later", () => {
    const picked = createPickedPaths();
    const newer = "b".repeat(64);
    picked.record("/a.zip");
    picked.issue("/a.zip", newer);
    picked.issue("/a.zip", FP);
    expect(picked.isIssued("/a.zip", newer)).toBe(true);
    expect(picked.isIssued("/a.zip", FP)).toBe(true);
    expect(picked.isIssued("/a.zip", "c".repeat(64))).toBe(false);
  });
});
