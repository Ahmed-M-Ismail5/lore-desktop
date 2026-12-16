// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Pins the revert-all navigation. The effect fires on a >0 -> 0 transition it
// tracks in a ref updated per run, so changing how often it runs can break the
// detection — which is exactly what narrowing its dependencies does.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { buildFileBrowserUrl } from "@renderer/utils/urlHelpers";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SubmitFlowHeaderMenuConnected } from "../SubmitFlowHeaderMenuConnected";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

let resolveDialog: (response: number) => void = () => {};
const resetCalls: unknown[] = [];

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

const REPO_PATH = "/repos/submit-flow";
const REPO_ID = "repo-submit-flow";
const BRANCH_NAME = "main";
const ROUTER_ACTION = "@@router/CALL_HISTORY_METHOD";

const makeFile = (path: string, flagStaged = 1) =>
  ({
    path,
    size: 10,
    action: 2,
    type: 1,
    flagStaged,
    flagMerged: 0,
    flagConflict: 0,
    flagConflictUnresolved: 0,
    flagConflictAutomerged: 0,
    flagConflictMine: 0,
    flagConflictTheirs: 0,
    flagDirty: 1,
    fromPath: "",
  }) as unknown as SliceRepository["statusFiles"][number];

const makePayload = (
  statusFiles: SliceRepository["statusFiles"]
): SliceRepository =>
  ({
    id: REPO_ID,
    repositoryPath: REPO_PATH,
    repositoryName: "submit-flow",
    statusRevision: {
      repository: REPO_ID,
      branch: "b1",
      branchName: BRANCH_NAME,
      revision: "rev-1",
      revisionNumber: 1,
      revisionLocal: "rev-1",
      revisionLocalNumber: 1,
    },
    statusFiles,
    ignoredPaths: [],
    orgName: null,
    serverUrl: null,
  }) as unknown as SliceRepository;

const statusRead = (statusFiles: SliceRepository["statusFiles"]) =>
  loreLoadRepository.fulfilled(makePayload(statusFiles), "req", {
    path: REPO_PATH,
  });

let recorded: UnknownAction[] = [];

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      revisions: revisionsReducer,
      submitFlow: submitFlowReducer,
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });

const navigations = () =>
  recorded.filter((action) => action.type === ROUTER_ACTION);

describe("SubmitFlowHeaderMenuConnected revert-all navigation", () => {
  beforeEach(() => {
    recorded = [];
  });

  const setup = (initialFiles: SliceRepository["statusFiles"]) => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead(initialFiles));
    });
    render(
      <Provider store={store}>
        <SubmitFlowHeaderMenuConnected />
      </Provider>
    );
    recorded = [];
    return store;
  };

  it("navigates to the file browser exactly once when the last file is reverted", () => {
    const store = setup([makeFile("src/a.ts"), makeFile("src/b.ts")]);

    act(() => {
      store.dispatch(statusRead([]));
    });

    expect(navigations()).toHaveLength(1);
    expect(navigations()[0]).toMatchObject({
      payload: {
        method: "push",
        args: [buildFileBrowserUrl(REPO_ID, BRANCH_NAME, "")],
      },
    });
  });

  it("does not navigate again on further empty status reads", () => {
    const store = setup([makeFile("src/a.ts")]);

    act(() => {
      store.dispatch(statusRead([]));
    });
    act(() => {
      store.dispatch(statusRead([]));
    });
    act(() => {
      store.dispatch(statusRead([]));
    });

    expect(navigations()).toHaveLength(1);
  });

  it("does not navigate when files are unstaged but still present", () => {
    const store = setup([makeFile("src/a.ts", 1), makeFile("src/b.ts", 1)]);

    act(() => {
      store.dispatch(
        statusRead([makeFile("src/a.ts", 0), makeFile("src/b.ts", 0)])
      );
    });

    expect(navigations()).toHaveLength(0);
  });

  it("does not navigate when the file count never leaves zero", () => {
    const store = setup([]);

    act(() => {
      store.dispatch(statusRead([]));
    });

    expect(navigations()).toHaveLength(0);
  });
});

describe("SubmitFlowHeaderMenuConnected commit lock", () => {
  // jsdom lacks CSS.escape, which react-aria (EDS Menu) calls on mount.
  beforeAll(() => {
    if (typeof globalThis.CSS === "undefined") {
      (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
        escape: (s: string) => s,
      };
    } else if (typeof globalThis.CSS.escape !== "function") {
      globalThis.CSS.escape = (s: string) => s;
    }
  });

  const commitArgs = {
    repositoryPath: REPO_PATH,
    message: "msg",
    repositoryId: REPO_ID,
  };

  // EDSProvider suspends on a lazy I18nProvider, so the trigger appears async.
  const unstageAllItem = async () => {
    fireEvent.click(
      await screen.findByRole("button", { name: "submit-flow-menu-trigger" })
    );
    return screen
      .getAllByRole("menuitem")
      .find((item) => item.getAttribute("data-key") === "unstage-all");
  };

  const mountWithStagedFile = () => {
    const store = makeStore();
    act(() => {
      store.dispatch(statusRead([makeFile("src/a.ts", 1)]));
    });
    render(
      <Provider store={store}>
        <SubmitFlowHeaderMenuConnected />
      </Provider>
    );
    return store;
  };

  it("disables Unstage all while a commit is running", async () => {
    const store = mountWithStagedFile();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", commitArgs));
    });

    expect((await unstageAllItem())?.getAttribute("aria-disabled")).toBe(
      "true"
    );
  });

  it("re-enables Unstage all once the commit settles", async () => {
    const store = mountWithStagedFile();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", commitArgs));
    });
    act(() => {
      store.dispatch(
        loreRevisionCommit.fulfilled(undefined, "commit", commitArgs)
      );
    });

    const item = await unstageAllItem();
    expect(item).toBeDefined();
    expect(item?.getAttribute("aria-disabled")).not.toBe("true");
  });

  const menuItem = async (key: string) => {
    fireEvent.click(
      await screen.findByRole("button", { name: "submit-flow-menu-trigger" })
    );
    return screen
      .getAllByRole("menuitem")
      .find((item) => item.getAttribute("data-key") === key);
  };

  it("disables Revert all while a commit is running", async () => {
    const store = mountWithStagedFile();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", commitArgs));
    });

    expect((await menuItem("revert-all"))?.getAttribute("aria-disabled")).toBe(
      "true"
    );
  });

  it("re-enables Revert all after the commit succeeds", async () => {
    const store = mountWithStagedFile();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", commitArgs));
    });
    act(() => {
      store.dispatch(
        loreRevisionCommit.fulfilled(undefined, "commit", commitArgs)
      );
    });

    const item = await menuItem("revert-all");
    expect(item).toBeDefined();
    expect(item?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("re-enables Revert all after the commit fails", async () => {
    const store = mountWithStagedFile();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", commitArgs));
    });
    act(() => {
      store.dispatch(
        loreRevisionCommit.rejected(new Error("boom"), "commit", commitArgs)
      );
    });

    const item = await menuItem("revert-all");
    expect(item).toBeDefined();
    expect(item?.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("does not reset when a pre-opened dialog is confirmed mid-commit", async () => {
    resetCalls.length = 0;
    const store = mountWithStagedFile();
    fireEvent.click((await menuItem("revert-all"))!);
    await act(async () => {
      await Promise.resolve();
    });
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", commitArgs));
    });
    await act(async () => {
      resolveDialog(1);
    });

    expect(resetCalls).toHaveLength(0);
  });

  it("resets when the dialog is confirmed with no commit running", async () => {
    resetCalls.length = 0;
    mountWithStagedFile();
    fireEvent.click((await menuItem("revert-all"))!);
    await act(async () => {
      await Promise.resolve();
    });
    await act(async () => {
      resolveDialog(1);
    });

    expect(resetCalls).toHaveLength(1);
  });
});
