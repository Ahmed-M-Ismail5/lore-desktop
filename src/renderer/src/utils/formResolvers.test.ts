// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { FIELD_LIMITS } from "@renderer/utils/fieldLimits";
import {
  createRepositoryResolver,
  newBranchResolver,
  submitChangesResolver,
} from "@renderer/utils/formResolvers";
import { describe, expect, it } from "vitest";

const options = { shouldUseNativeValidation: false, fields: {} } as never;

const run = async (
  resolver: (v: never, c: unknown, o: never) => unknown,
  values: unknown
) =>
  (await resolver(values as never, {}, options)) as {
    values: Record<string, unknown>;
    errors: Record<string, { message?: string; type?: string }>;
  };

describe("submitChangesResolver", () => {
  it("accepts valid input", async () => {
    const r = await run(submitChangesResolver, {
      summary: "s",
      description: "",
    });
    expect(r.errors).toEqual({});
    expect(r.values).toEqual({ summary: "s", description: "" });
  });

  it("rejects an empty summary with the i18n key", async () => {
    const r = await run(submitChangesResolver, {
      summary: "",
      description: "",
    });
    expect(r.errors.summary?.message).toBe("submit.errors.summary.required");
    expect(r.values).toEqual({});
  });

  it("rejects a whitespace-only summary with the i18n key", async () => {
    const r = await run(submitChangesResolver, {
      summary: " \t\n",
      description: "",
    });
    expect(r.errors.summary?.message).toBe("submit.errors.summary.required");
  });

  it("rejects over-long summary and description", async () => {
    const r = await run(submitChangesResolver, {
      summary: "a".repeat(FIELD_LIMITS.COMMIT_SUMMARY + 1),
      description: "a".repeat(FIELD_LIMITS.COMMIT_DESCRIPTION + 1),
    });
    expect(r.errors.summary?.message).toBe(
      `must NOT have more than ${FIELD_LIMITS.COMMIT_SUMMARY} characters`
    );
    expect(r.errors.description?.message).toBe(
      `must NOT have more than ${FIELD_LIMITS.COMMIT_DESCRIPTION} characters`
    );
  });

  it("reports missing and non-string fields", async () => {
    const r = await run(submitChangesResolver, { summary: 3 });
    expect(r.errors.summary?.message).toBe("must be string");
    expect(r.errors.description?.message).toBe(
      "must have required property 'description'"
    );
  });
});

describe("createRepositoryResolver", () => {
  it("accepts valid input", async () => {
    const r = await run(createRepositoryResolver, {
      repoName: "repo",
      locationOnDisk: "",
    });
    expect(r.errors).toEqual({});
  });

  it("rejects empty and over-long names", async () => {
    const empty = await run(createRepositoryResolver, {
      repoName: "",
      locationOnDisk: "/x",
    });
    expect(empty.errors.repoName?.message).toBe(
      "must NOT have fewer than 1 characters"
    );
    const long = await run(createRepositoryResolver, {
      repoName: "a".repeat(FIELD_LIMITS.REPOSITORY_NAME + 1),
      locationOnDisk: "/x",
    });
    expect(long.errors.repoName?.message).toBe(
      `must NOT have more than ${FIELD_LIMITS.REPOSITORY_NAME} characters`
    );
  });

  it("rejects missing and non-string location", async () => {
    const missing = await run(createRepositoryResolver, { repoName: "r" });
    expect(missing.errors.locationOnDisk?.message).toBe(
      "must have required property 'locationOnDisk'"
    );
    const wrong = await run(createRepositoryResolver, {
      repoName: "r",
      locationOnDisk: 1,
    });
    expect(wrong.errors.locationOnDisk?.message).toBe("must be string");
  });
});

describe("newBranchResolver", () => {
  const base = { value: "main", label: "main" };

  it("accepts valid input, with or without a base", async () => {
    expect(
      (
        await run(newBranchResolver, {
          branchBaseValue: base,
          branchNewValue: "",
        })
      ).errors
    ).toEqual({});
    expect(
      (await run(newBranchResolver, { branchNewValue: "x" })).errors
    ).toEqual({});
    expect(
      (
        await run(newBranchResolver, {
          branchBaseValue: { ...base, disabled: false },
          branchNewValue: "x",
        })
      ).errors
    ).toEqual({});
  });

  it("requires branchNewValue and caps its length", async () => {
    const missing = await run(newBranchResolver, { branchBaseValue: base });
    expect(missing.errors.branchNewValue?.message).toBe(
      "must have required property 'branchNewValue'"
    );
    const long = await run(newBranchResolver, {
      branchBaseValue: base,
      branchNewValue: "a".repeat(FIELD_LIMITS.BRANCH_NAME + 1),
    });
    expect(long.errors.branchNewValue?.message).toBe(
      `must NOT have more than ${FIELD_LIMITS.BRANCH_NAME} characters`
    );
  });

  it("validates the base option shape", async () => {
    const r = await run(newBranchResolver, {
      branchBaseValue: { label: 1, disabled: "no" },
      branchNewValue: "x",
    });
    const nested = r.errors.branchBaseValue as unknown as Record<
      string,
      { message?: string }
    >;
    expect(nested.label?.message).toBe("must be string");
    expect(nested.value?.message).toBe("must have required property 'value'");
    expect(nested.disabled?.message).toBe("must be boolean");
    const notObject = await run(newBranchResolver, {
      branchBaseValue: "main",
      branchNewValue: "x",
    });
    expect(notObject.errors.branchBaseValue?.message).toBe("must be object");
  });
});
