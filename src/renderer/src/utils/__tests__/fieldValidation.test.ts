// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { checkString, type FlatErrors } from "../fieldValidation";

describe("checkString", () => {
  it("counts supplementary characters as one character", () => {
    const errors: FlatErrors = {};
    checkString(errors, "a", "😀".repeat(3), { maxLength: 3 });
    expect(errors).toEqual({});
  });

  it("rejects when code points exceed maxLength", () => {
    const errors: FlatErrors = {};
    checkString(errors, "a", "😀".repeat(4), { maxLength: 3 });
    expect(errors.a?.type).toBe("maxLength");
  });

  it("applies minLength by code points", () => {
    const errors: FlatErrors = {};
    checkString(errors, "a", "😀", { minLength: 2 });
    expect(errors.a?.type).toBe("minLength");
  });
});
