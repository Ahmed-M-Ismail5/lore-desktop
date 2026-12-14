// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import {
  ConfirmationDialogResponse,
  confirmationDialog,
} from "@renderer/state/actions/confirmationDialog";
import { endMergeFlow } from "@renderer/state/actions/mergeFlowGuard";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { BranchListItemCTAConnected } from "../BranchListItemCTAConnected";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type * as ConfirmationDialogModule from "@renderer/state/actions/confirmationDialog";

const { dispatchMock, currentBranch, switchState } = vi.hoisted(() => ({
  dispatchMock: vi.fn(),
  switchState: { isSwitchingBranch: false },
  currentBranch: { id: "b-main", name: "main" },
}));

vi.mock("@renderer/utils/i18n", () => ({ default: { t: (k: string) => k } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  Trans: () => null,
}));
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      confirmationDialog: { open: true },
      branches: { isSwitchingBranch: switchState.isSwitchingBranch },
    }),
}));
vi.mock(
  "@renderer/state/actions/confirmationDialog",
  async (importOriginal) => {
    const actual = await importOriginal<typeof ConfirmationDialogModule>();
    return {
      ...actual,
      confirmationDialog: vi.fn(() => ({ __kind: "confirm" })),
    };
  }
);
vi.mock("@renderer/state/actions/loreBranchDiff", () => ({
  loreBranchDiff: vi.fn(() => ({ __kind: "diff" })),
}));
vi.mock(
  "@renderer/state/selectors/lastLoadedRepositoryHasConflictsSelector",
  () => ({ lastLoadedRepositoryHasConflictsSelector: () => false })
);
vi.mock(
  "@renderer/state/selectors/lastLoadedRepositorySelectedBranchSelector",
  () => ({ lastLoadedRepositorySelectedBranchSelector: () => currentBranch })
);
vi.mock(
  "@renderer/state/selectors/lastLoadedRepositorySelector",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    lastLoadedRepositoryDefaultBranchIdSelector: () => "b-main",
    lastLoadedRepositoryDefaultBranchNameSelector: () => "main",
    lastLoadedRepositoryIdSelector: () => "repo-1",
    lastLoadedRepositoryRepositoryPathSelector: () => "/repo",
  })
);

const BRANCH = {
  id: "b-feature",
  name: "feature",
} as LoreBranchListEntryEventData;

const clickMerge = async () => {
  render(<BranchListItemCTAConnected branch={BRANCH} />);
  const mergeButton = await screen.findByRole("button", { name: "merge" });
  await act(async () => {
    fireEvent.click(mergeButton);
  });
};

describe("BranchListItemCTAConnected merge check", () => {
  beforeEach(() => {
    endMergeFlow();
    vi.clearAllMocks();
    switchState.isSwitchingBranch = false;
  });

  it("disables the switch button and does not dispatch while a switch runs", async () => {
    switchState.isSwitchingBranch = true;
    render(<BranchListItemCTAConnected branch={BRANCH} />);
    const switchButton = await screen.findByRole("button", { name: "switch" });

    expect(switchButton).toHaveProperty("disabled", true);
    await act(async () => {
      fireEvent.click(switchButton);
    });
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  it("aborts the diff when the checking dialog is closed", async () => {
    const abort = vi.fn();
    dispatchMock.mockImplementation((action: { __kind?: string }) => {
      if (action.__kind !== "confirm") {
        return { abort, unwrap: () => new Promise(() => {}) };
      }
      const closed = Promise.resolve({
        response: ConfirmationDialogResponse.CANCEL,
      });
      return Object.assign(closed, { unwrap: () => closed });
    });

    await clickMerge();

    expect(abort).toHaveBeenCalled();
  });

  it("opens the dialog with Merge enabled while the diff is still running", async () => {
    dispatchMock.mockImplementation((action: { __kind?: string }) =>
      action.__kind === "confirm"
        ? Object.assign(new Promise(() => {}), {
            unwrap: () => new Promise(() => {}),
          })
        : { abort: vi.fn(), unwrap: () => new Promise(() => {}) }
    );

    await clickMerge();

    expect(confirmationDialog).toHaveBeenCalledWith(
      expect.objectContaining({ isLoading: false })
    );
  });

  it("neither logs nor shows an error when the diff is cancelled", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    dispatchMock.mockImplementation((action: { __kind?: string }) =>
      action.__kind === "confirm"
        ? Object.assign(new Promise(() => {}), {
            unwrap: () => new Promise(() => {}),
          })
        : {
            abort: vi.fn(),
            unwrap: () =>
              Promise.reject({ name: "AbortError", message: "Aborted" }),
          }
    );

    await clickMerge();

    expect(errorSpy).not.toHaveBeenCalled();
    expect(confirmationDialog).toHaveBeenCalledTimes(1);
  });
});
