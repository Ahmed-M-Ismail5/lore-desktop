// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// revisionCommit takes no paths: it commits whatever the SDK has staged, and on
// success optimisticStaging is wiped. A checkbox toggled mid-commit therefore
// never reaches the commit and then vanishes, so staging is locked while
// isCommitting. FilesTree's own test covers the row checkbox's DOM state.
//
// @vitest-environment jsdom

import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { loreRevisionCommit } from "@renderer/state/actions/loreRevisionCommit";
import branchesReducer from "@renderer/state/slices/branchesSlice";
import filesTreeReducer from "@renderer/state/slices/filesTreeSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import revisionsReducer from "@renderer/state/slices/revisionsSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { FsNode } from "@shared/fs";

const capturedTree: Array<Record<string, unknown>> = [];
const capturedCheckbox: Array<Record<string, unknown>> = [];

vi.mock("../../../FilesTree", () => ({
  FilesTree: (props: Record<string, unknown>) => {
    capturedTree.push(props);
    return null;
  },
}));

vi.mock("../../FilesTreeContextMenuConnected", () => ({
  FilesTreeContextMenuConnected: () => null,
}));

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  Checkbox: (props: Record<string, unknown>) => {
    capturedCheckbox.push(props);
    return (
      <input
        type="checkbox"
        aria-label="stage-all"
        disabled={props.disabled as boolean}
        readOnly
      />
    );
  },
}));

const { SubmitFlowFilesTreeConnected, __resetSubmitFlowLoadGuardForTests } =
  await import("../SubmitFlowFilesTreeConnected");

const REPO_PATH = "/repos/commit-lock";
const REPO_ID = "repo-commit-lock";
const COMMIT_ARGS = {
  repositoryPath: REPO_PATH,
  message: "msg",
  repositoryId: REPO_ID,
};

const makeFile = (path: string, flagStaged = 0) =>
  ({
    path,
    size: 1,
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

const statusRead = (statusFiles: SliceRepository["statusFiles"]) =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "commit-lock",
      statusRevision: {
        repository: REPO_ID,
        branch: "b1",
        branchName: "main",
        revision: "rev-1",
        revisionNumber: 1,
        revisionLocal: "rev-1",
        revisionLocalNumber: 1,
      },
      statusFiles,
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

const fileNode: FsNode = {
  name: "a.ts",
  relativePath: "src/a.ts",
  fullPath: `${REPO_PATH}/src/a.ts`,
  type: "file",
};

const dirNode: FsNode = {
  name: "src",
  relativePath: "src",
  fullPath: `${REPO_PATH}/src`,
  type: "directory",
};

let recorded: UnknownAction[] = [];

const makeStore = () =>
  configureStore({
    reducer: {
      repositories: repositoriesReducer,
      revisions: revisionsReducer,
      filesTree: filesTreeReducer,
      submitFlow: submitFlowReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    middleware: (getDefault) =>
      getDefault({ serializableCheck: false, immutableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });

async function mountLoaded() {
  const store = makeStore();
  act(() => {
    store.dispatch(statusRead([makeFile("src/a.ts"), makeFile("src/b.ts")]));
  });
  render(
    <Provider store={store}>
      <SubmitFlowFilesTreeConnected />
    </Provider>
  );
  await act(async () => {});
  return store;
}

const lastTree = () => capturedTree[capturedTree.length - 1];
const lastStageAll = () => capturedCheckbox[capturedCheckbox.length - 1];

const stagingDispatches = () =>
  recorded.filter(
    (a) =>
      a.type === "submitFlow/setOptimisticStaging" ||
      a.type === "submitFlow/setOptimisticStagingBulk"
  );

function toggleEverything() {
  const onSelectedClick = lastTree().onSelectedClick as (
    node: FsNode,
    selected: boolean
  ) => void;
  const onStageAll = lastStageAll().onChange as (selected: boolean) => void;
  act(() => {
    onSelectedClick(fileNode, true);
    onSelectedClick(dirNode, true);
    onStageAll(true);
  });
}

describe("SubmitFlowFilesTreeConnected commit lock", () => {
  beforeAll(() => {
    // jsdom lacks ResizeObserver, which Radix (EDS Tooltip) calls on open.
    if (typeof globalThis.ResizeObserver === "undefined") {
      globalThis.ResizeObserver = class {
        observe = vi.fn();
        unobserve = vi.fn();
        disconnect = vi.fn();
      } as unknown as typeof ResizeObserver;
    }
  });

  beforeEach(() => {
    __resetSubmitFlowLoadGuardForTests();
    capturedTree.length = 0;
    capturedCheckbox.length = 0;
    recorded = [];
    (window as unknown as { api: unknown }).api = {
      getRepositoryFs: vi.fn(() =>
        Promise.resolve({ entries: [], totalCount: 0 })
      ),
    };
  });

  it("disables the row and Stage-all checkboxes while committing", async () => {
    const store = await mountLoaded();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
    });

    expect(lastTree().selectionDisabled).toBe(true);
    expect(lastStageAll().disabled).toBe(true);
  });

  it("dispatches no staging change from any checkbox while committing", async () => {
    const store = await mountLoaded();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
    });
    recorded = [];

    toggleEverything();

    expect(stagingDispatches()).toHaveLength(0);
  });

  it("leaves staging enabled when no commit is running", async () => {
    await mountLoaded();

    expect(lastTree().selectionDisabled).toBe(false);
    expect(lastStageAll().disabled).toBe(false);

    recorded = [];
    toggleEverything();

    expect(
      stagingDispatches().map((a) => a.type),
      "row file, row directory, stage-all"
    ).toEqual([
      "submitFlow/setOptimisticStaging",
      "submitFlow/setOptimisticStagingBulk",
      "submitFlow/setOptimisticStagingBulk",
    ]);
  });

  it("re-enables staging once the commit settles", async () => {
    const store = await mountLoaded();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
    });
    act(() => {
      store.dispatch(
        loreRevisionCommit.rejected(new Error("boom"), "commit", COMMIT_ARGS)
      );
    });

    expect(lastTree().selectionDisabled).toBe(false);
    expect(lastStageAll().disabled).toBe(false);

    recorded = [];
    act(() => {
      (lastTree().onSelectedClick as (n: FsNode, s: boolean) => void)(
        fileNode,
        true
      );
    });
    expect(stagingDispatches()).toHaveLength(1);
  });

  it("explains the locked Stage-all checkbox on hover while committing", async () => {
    const store = await mountLoaded();
    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
    });

    const stageAll = screen.getByRole("checkbox", { name: "stage-all" });
    expect(stageAll).toHaveProperty("disabled", true);

    // The disabled input swallows pointer events, so hover lands on its wrapper.
    fireEvent.pointerMove(stageAll.parentElement!);

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toBe(i18n.t("submit.stage.commitInProgress"));
    expect(tooltip.textContent).not.toBe("submit.stage.commitInProgress");
  });

  it("has no active tooltip on Stage-all when no commit is running", async () => {
    await mountLoaded();

    const stageAll = screen.getByRole("checkbox", { name: "stage-all" });
    expect(stageAll).toHaveProperty("disabled", false);
    expect(stageAll.parentElement!.hasAttribute("data-tooltip-trigger")).toBe(
      false
    );

    fireEvent.pointerMove(stageAll.parentElement!);
    fireEvent.focus(stageAll.parentElement!);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });

    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("keeps the staging callbacks stable across the commit lifecycle", async () => {
    const store = await mountLoaded();
    const onSelectedClick = lastTree().onSelectedClick;
    const onStageAll = lastStageAll().onChange;

    act(() => {
      store.dispatch(loreRevisionCommit.pending("commit", COMMIT_ARGS));
    });
    act(() => {
      store.dispatch(
        loreRevisionCommit.fulfilled(undefined, "commit", COMMIT_ARGS)
      );
    });

    expect(lastTree().onSelectedClick).toBe(onSelectedClick);
    expect(lastStageAll().onChange).toBe(onStageAll);
  });
});
