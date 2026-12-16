// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Revert unstages paths before resetting them, so it must not run while a
// commit is in flight, even from a dialog opened just before the commit began.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

const REPO_PATH = "/repos/revert-lock";
const REPO_ID = "repo-revert-lock";
const COMMIT_ARGS = {
  repositoryPath: REPO_PATH,
  message: "msg",
  repositoryId: REPO_ID,
};

let resolveDialog: (response: number) => void = () => {};
const resetCalls: unknown[] = [];

vi.mock("react-i18next", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@renderer/components/AttributeContextMenu", () => ({
  AttributeContextMenu: ({
    children,
  }: {
    children: (args: Record<string, unknown>) => React.ReactNode;
  }) =>
    children({
      x: 0,
      y: 0,
      attributeValue: `${REPO_PATH}/src/a.ts`,
      target: { getAttribute: () => "file" },
      hide: vi.fn(),
    }),
}));

vi.mock("@renderer/state/actions/confirmationDialog", () => ({
  ConfirmationDialogResponse: { CANCEL: 0, CONFIRM: 1 },
  confirmationDialog: vi.fn(() => () => {
    const promise = new Promise((resolve) => {
      resolveDialog = (response) => resolve({ response });
    });
    return Object.assign(promise, { unwrap: () => promise });
  }),
}));

vi.mock("@renderer/state/actions/loreFileReset", async (importOriginal) => {
  const original =
    await importOriginal<Record<string, Record<string, unknown>>>();
  return {
    ...original,
    loreFileReset: Object.assign(
      vi.fn((arg) => {
        resetCalls.push(arg);
        return () => {
          const promise = Promise.resolve();
          return Object.assign(promise, { unwrap: () => promise });
        };
      }),
      {
        pending: original.loreFileReset.pending,
        fulfilled: original.loreFileReset.fulfilled,
        rejected: original.loreFileReset.rejected,
      }
    ),
  };
});

const { FilesTreeContextMenuConnected } =
  await import("../FilesTreeContextMenuConnected");

const makeFile = (path: string) =>
  ({
    path,
    size: 1,
    action: 2,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

const makeStore = () => {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      revisions: revisionsReducer,
      submitFlow: submitFlowReducer,
      router: (state: { location?: unknown } = {}) => state,
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }),
  });
  act(() => {
    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: REPO_ID,
          repositoryPath: REPO_PATH,
          repositoryName: "revert-lock",
          statusRevision: {
            repository: REPO_ID,
            branch: "b1",
            branchName: "main",
            revision: "rev-1",
            revisionNumber: 1,
            revisionLocal: "rev-1",
            revisionLocalNumber: 1,
          },
          statusFiles: [makeFile("src/a.ts")],
          ignoredPaths: [],
          orgName: null,
          serverUrl: null,
        } as unknown as SliceRepository,
        "req",
        { path: REPO_PATH }
      )
    );
  });
  return store;
};

const mount = () => {
  const store = makeStore();
  render(
    <Provider store={store}>
      <FilesTreeContextMenuConnected />
    </Provider>
  );
  return store;
};

const revertButton = () =>
  screen.getByText("revert.changes").closest("button") as HTMLButtonElement;

const startCommit = (store: ReturnType<typeof makeStore>) =>
  act(() => {
    store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
  });

describe("FilesTreeContextMenuConnected revert commit lock", () => {
  beforeEach(() => {
    resetCalls.length = 0;
  });

  it("enables Revert when no commit is running", () => {
    mount();
    expect(revertButton().disabled).toBe(false);
  });

  it("disables Revert while a commit is running", () => {
    const store = mount();
    startCommit(store);

    expect(revertButton().disabled).toBe(true);
    fireEvent.click(revertButton());
    expect(resetCalls).toHaveLength(0);
  });

  it("re-enables Revert after the commit succeeds", () => {
    const store = mount();
    startCommit(store);
    act(() => {
      store.dispatch(
        loreRevisionCommit.fulfilled(undefined, "commit", COMMIT_ARGS)
      );
    });

    expect(revertButton().disabled).toBe(false);
  });

  it("re-enables Revert after the commit fails", () => {
    const store = mount();
    startCommit(store);
    act(() => {
      store.dispatch(
        loreRevisionCommit.rejected(new Error("boom"), "commit", COMMIT_ARGS)
      );
    });

    expect(revertButton().disabled).toBe(false);
  });

  it("does not reset when a pre-opened dialog is confirmed mid-commit", async () => {
    const store = mount();
    fireEvent.click(revertButton());
    startCommit(store);
    await act(async () => {
      resolveDialog(1);
    });

    expect(resetCalls).toHaveLength(0);
  });

  it("resets when the dialog is confirmed with no commit running", async () => {
    mount();
    fireEvent.click(revertButton());
    await act(async () => {
      resolveDialog(1);
    });

    expect(resetCalls).toHaveLength(1);
  });
});
