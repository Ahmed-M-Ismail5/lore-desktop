// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Cancel with conflicts aborts the merge, which must not happen while a commit
// is in flight, even from a dialog opened just before the commit began.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { confirmationDialog } from "@renderer/state/actions/confirmationDialog";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

const REPO_PATH = "/repos/cancel-lock";
const REPO_ID = "repo-cancel-lock";
const COMMIT_ARGS = {
  repositoryPath: REPO_PATH,
  message: "msg",
  repositoryId: REPO_ID,
};
const ROUTER_ACTION = "@@router/CALL_HISTORY_METHOD";

let resolveDialog: (response: number) => void = () => {};
const abortCalls: unknown[] = [];
let recorded: UnknownAction[] = [];
let latestButtonOnClick: (() => unknown) | undefined;

vi.mock("@epicgames/eds-react", async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  const OriginalButton = original.Button as React.ComponentType<
    Record<string, unknown>
  >;
  return {
    ...original,
    Button: (props: Record<string, unknown>) => {
      latestButtonOnClick = props.onClick as () => unknown;
      return <OriginalButton {...props} />;
    },
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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

vi.mock(
  "@renderer/state/actions/loreBranchMergeAbort",
  async (importOriginal) => {
    const original =
      await importOriginal<Record<string, Record<string, unknown>>>();
    return {
      ...original,
      loreBranchMergeAbort: Object.assign(
        vi.fn((arg) => {
          abortCalls.push(arg);
          return () => {
            const promise = Promise.resolve();
            return Object.assign(promise, { unwrap: () => promise });
          };
        }),
        {
          pending: original.loreBranchMergeAbort.pending,
          fulfilled: original.loreBranchMergeAbort.fulfilled,
          rejected: original.loreBranchMergeAbort.rejected,
        }
      ),
    };
  }
);

const { CancelFlowButtonConnected } =
  await import("../CancelFlowButtonConnected");

const makeFile = (path: string, flagConflict: number) =>
  ({
    path,
    size: 1,
    action: 2,
    type: 1,
    flagStaged: 0,
    flagMerged: 0,
    flagConflict,
    flagConflictUnresolved: flagConflict,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

const mount = (hasConflicts: boolean) => {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      revisions: revisionsReducer,
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });
  act(() => {
    store.dispatch(
      loreLoadRepository.fulfilled(
        {
          id: REPO_ID,
          repositoryPath: REPO_PATH,
          repositoryName: "cancel-lock",
          statusRevision: {
            repository: REPO_ID,
            branch: "b1",
            branchName: "main",
            revision: "rev-1",
            revisionNumber: 1,
            revisionLocal: "rev-1",
            revisionLocalNumber: 1,
          },
          statusFiles: [makeFile("src/a.ts", hasConflicts ? 1 : 0)],
          ignoredPaths: [],
          orgName: null,
          serverUrl: null,
        } as unknown as SliceRepository,
        "req",
        { path: REPO_PATH }
      )
    );
  });
  render(
    <Provider store={store}>
      <CancelFlowButtonConnected />
    </Provider>
  );
  recorded = [];
  return store;
};

const cancelButton = () =>
  screen.getByText("cancel").closest("button") as HTMLButtonElement;

const captureCancelHandler = () => {
  const handler = latestButtonOnClick as () => Promise<void>;
  return handler;
};

const startCommit = (store: ReturnType<typeof mount>) =>
  act(() => {
    store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
  });

const navigations = () => recorded.filter((a) => a.type === ROUTER_ACTION);

describe("CancelFlowButtonConnected commit lock", () => {
  beforeEach(() => {
    abortCalls.length = 0;
    latestButtonOnClick = undefined;
    recorded = [];
    vi.mocked(confirmationDialog).mockClear();
  });

  it("enables Cancel when no commit is running", () => {
    mount(false);
    expect(cancelButton().disabled).toBe(false);
  });

  it("disables Cancel while a commit is running", () => {
    const store = mount(false);
    startCommit(store);

    expect(cancelButton().disabled).toBe(true);
    fireEvent.click(cancelButton());
    expect(navigations()).toHaveLength(0);
  });

  it("ignores the Cancel handler while a commit is running", async () => {
    const store = mount(true);
    const staleHandler = captureCancelHandler();
    startCommit(store);
    await act(async () => {
      await staleHandler();
    });

    expect(abortCalls).toHaveLength(0);
    expect(navigations()).toHaveLength(0);
    expect(confirmationDialog).not.toHaveBeenCalled();
  });

  it("re-enables Cancel after the commit succeeds", () => {
    const store = mount(false);
    startCommit(store);
    act(() => {
      store.dispatch(
        loreRevisionCommit.fulfilled(undefined, "commit", COMMIT_ARGS)
      );
    });

    expect(cancelButton().disabled).toBe(false);
  });

  it("re-enables Cancel after the commit fails", () => {
    const store = mount(false);
    startCommit(store);
    act(() => {
      store.dispatch(
        loreRevisionCommit.rejected(new Error("boom"), "commit", COMMIT_ARGS)
      );
    });

    expect(cancelButton().disabled).toBe(false);
  });

  it("does not abort the merge when a pre-opened dialog is confirmed mid-commit", async () => {
    const store = mount(true);
    fireEvent.click(cancelButton());
    startCommit(store);
    await act(async () => {
      resolveDialog(1);
    });

    expect(abortCalls).toHaveLength(0);
    expect(navigations()).toHaveLength(0);
  });

  it("aborts the merge when the dialog is confirmed with no commit running", async () => {
    mount(true);
    fireEvent.click(cancelButton());
    await act(async () => {
      resolveDialog(1);
    });

    expect(abortCalls).toHaveLength(1);
  });
});
