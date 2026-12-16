// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreErrorCode, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it, vi } from "vitest";

import { isLoreRepository } from "./isLoreRepository";

const { repositoryStatus, hasRepositoryMarkerAsync, MockLoreError } =
  vi.hoisted(() => ({
    repositoryStatus: vi.fn(),
    hasRepositoryMarkerAsync: vi.fn(async () => false),
    MockLoreError: class extends Error {
      constructor(
        public returnCode: number,
        public errorDetail?: { errorCode: number }
      ) {
        super("lore error");
      }
    },
  }));

vi.mock("../utils/repositoryMarker", () => ({ hasRepositoryMarkerAsync }));

vi.mock("@lore-vcs/sdk", () => ({
  lore: { repositoryStatus },
  LoreError: MockLoreError,
}));

function withThrow(error: unknown) {
  repositoryStatus.mockReturnValue({
    asyncIter: async function* () {
      yield* [];
      throw error;
    },
  });
}

function withEvents(events: Array<{ tag: number; data?: unknown }>) {
  repositoryStatus.mockReturnValue({
    asyncIter: async function* () {
      yield* events;
    },
  });
}

describe("isLoreRepository", () => {
  it("asks only for a revision-only status, not a full diff", async () => {
    withEvents([{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }]);

    await isLoreRepository("/repos/game");

    expect(repositoryStatus).toHaveBeenCalledWith(
      { repositoryPath: "/repos/game" },
      { staged: false, revisionOnly: true }
    );
  });

  it("is true when the status completes clean", async () => {
    withEvents([{ tag: LoreEventTag.COMPLETE, data: { status: 0 } }]);

    expect(await isLoreRepository("/repos/game")).toBe(true);
  });

  it("is false when the status completes with an error", async () => {
    withEvents([{ tag: LoreEventTag.COMPLETE, data: { status: 1 } }]);

    expect(await isLoreRepository("/repos/game")).toBe(false);
  });

  it("is false for a plain folder, where the SDK throws a non-transient LoreError", async () => {
    withThrow(
      new MockLoreError(1, { errorCode: LoreErrorCode.REPOSITORY_NOT_FOUND })
    );

    expect(await isLoreRepository("/plain/folder")).toBe(false);
  });

  it("propagates REPOSITORY_NOT_FOUND when the folder has a repository marker", async () => {
    hasRepositoryMarkerAsync.mockResolvedValueOnce(true);
    withThrow(
      new MockLoreError(1, { errorCode: LoreErrorCode.REPOSITORY_NOT_FOUND })
    );

    await expect(isLoreRepository("/marked")).rejects.toBeInstanceOf(
      MockLoreError
    );
  });

  it("stays pending while the marker lookup is pending", async () => {
    hasRepositoryMarkerAsync.mockReturnValueOnce(new Promise(() => {}));
    withThrow(
      new MockLoreError(1, { errorCode: LoreErrorCode.REPOSITORY_NOT_FOUND })
    );

    const outcome = await Promise.race([
      isLoreRepository("/stalled"),
      new Promise((resolve) => setTimeout(() => resolve("pending"), 20)),
    ]);

    expect(outcome).toBe("pending");
  });

  it("propagates an unrelated LoreError code", async () => {
    withThrow(
      new MockLoreError(1, { errorCode: LoreErrorCode.INVALID_ARGUMENTS })
    );

    await expect(isLoreRepository("/plain/folder")).rejects.toBeInstanceOf(
      MockLoreError
    );
  });

  it.each([
    LoreErrorCode.SERVICE_UNAVAILABLE,
    LoreErrorCode.DISCONNECTED,
    LoreErrorCode.INTERNAL,
  ])("propagates a transient LoreError (code %s)", async (errorCode) => {
    withThrow(new MockLoreError(1, { errorCode }));

    await expect(isLoreRepository("/share/repo")).rejects.toBeInstanceOf(
      MockLoreError
    );
  });

  it("propagates a LoreError with no detail", async () => {
    withThrow(new MockLoreError(1));

    await expect(isLoreRepository("/share/repo")).rejects.toBeInstanceOf(
      MockLoreError
    );
  });

  // Not swallowed to false: isRepositoryWithTimeout treats a rejection here
  // as inconclusive, distinct from a confirmed "not a repository".
  it("propagates when the SDK call throws", async () => {
    repositoryStatus.mockImplementation(() => {
      throw new Error("boom");
    });

    await expect(isLoreRepository("/repos/game")).rejects.toThrow("boom");
  });
});
