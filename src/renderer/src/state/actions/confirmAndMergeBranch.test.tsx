// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

import { confirmAndMergeBranch } from "./confirmAndMergeBranch";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "./confirmationDialog";
import { loreBranchMerge } from "./loreBranchMerge";
import { lastLoadedRepositorySelectedBranchSelector } from "../selectors/lastLoadedRepositorySelectedBranchSelector";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";

import type * as ConfirmationDialogModule from "./confirmationDialog";

vi.mock("@renderer/utils/i18n", () => ({ default: { t: (k: string) => k } }));

vi.mock("./confirmationDialog", async (importOriginal) => {
  const actual = await importOriginal<typeof ConfirmationDialogModule>();
  return {
    ...actual,
    confirmationDialog: vi.fn(() => ({ __kind: "confirm" })),
  };
});

vi.mock("./loreBranchDiff", () => ({
  loreBranchDiff: vi.fn(() => ({ __kind: "diff" })),
}));

vi.mock("../selectors/lastLoadedRepositorySelectedBranchSelector", () => ({
  lastLoadedRepositorySelectedBranchSelector: vi.fn(),
}));

vi.mock("../selectors/lastLoadedRepositoryCombinedBranches", () => ({
  lastLoadedRepositoryBaseBranchesSelector: vi.fn(() => []),
}));

vi.mock("./loreBranchMerge", () => ({
  loreBranchMerge: vi.fn(() => ({ __kind: "merge" })),
}));

vi.mock("../selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositorySelector: vi.fn(),
}));

const REPO = { id: "repo-1", repositoryPath: "/repo" };

describe("confirmAndMergeBranch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(lastLoadedRepositorySelector).mockReturnValue(
      REPO as unknown as ReturnType<typeof lastLoadedRepositorySelector>
    );
    vi.mocked(lastLoadedRepositorySelectedBranchSelector).mockReturnValue({
      name: "main",
    } as unknown as ReturnType<
      typeof lastLoadedRepositorySelectedBranchSelector
    >);
  });

  it("aborts the diff when the checking dialog is closed", async () => {
    const abort = vi.fn();
    const dispatch = vi.fn((action: { __kind?: string }) => {
      if (action?.__kind === "confirm") {
        const result = Promise.resolve({
          response: ConfirmationDialogResponse.CANCEL,
        });
        return Object.assign(result, { unwrap: () => result });
      }
      return { abort, unwrap: () => Promise.resolve(undefined) };
    });
    await confirmAndMergeBranch({ branchName: "feature" })(
      dispatch,
      vi.fn(() => ({ confirmationDialog: { open: false } })),
      undefined
    );

    expect(abort).toHaveBeenCalled();
  });

  it("opens the dialog with Merge enabled before the diff resolves", async () => {
    let resolveDiff: (v: unknown) => void = () => {};
    const diffPromise = new Promise((r) => (resolveDiff = r));
    const dispatch = vi.fn((action: { __kind?: string }) => {
      if (action?.__kind === "confirm") {
        const result = Promise.resolve({
          response: ConfirmationDialogResponse.CANCEL,
        });
        return Object.assign(result, { unwrap: () => result });
      }
      return { abort: vi.fn(), unwrap: () => diffPromise };
    });
    await confirmAndMergeBranch({ branchName: "feature" })(
      dispatch,
      vi.fn(() => ({ confirmationDialog: { open: true } })),
      undefined
    );

    expect(vi.mocked(confirmationDialog)).toHaveBeenCalledWith(
      expect.objectContaining({ isLoading: false })
    );
    resolveDiff(undefined);
  });

  it("waits for the diff when confirmed early and routes by its conflicts", async () => {
    const diffResult = { conflictsCount: 2, changesCount: 1 };
    const dispatch = vi.fn((action: { __kind?: string }) => {
      if (action?.__kind === "confirm") {
        const result = Promise.resolve({
          response: ConfirmationDialogResponse.CONFIRM,
        });
        return Object.assign(result, { unwrap: () => result });
      }
      if (action?.__kind === "merge") {
        return { unwrap: () => Promise.resolve() };
      }
      return { abort: vi.fn(), unwrap: () => Promise.resolve(diffResult) };
    });
    await confirmAndMergeBranch({ branchName: "feature" })(
      dispatch,
      vi.fn(() => ({ confirmationDialog: { open: true } })),
      undefined
    );

    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: { isMerging: true, expectedConflictsCount: 2 },
      })
    );
    expect(vi.mocked(loreBranchMerge)).toHaveBeenCalled();
  });
});
