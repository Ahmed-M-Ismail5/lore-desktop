// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { lastLoadedRepositoryStatusFilesSelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import submitFlowReducer from "@renderer/state/slices/submitFlowSlice";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { Provider } from "react-redux";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { UnknownAction } from "@reduxjs/toolkit";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { ReactNode } from "react";

let dialogResponse: "confirm" | "cancel" = "cancel";
const confirmationDialogMock = vi.fn();

vi.mock("@renderer/state/store", () => ({
  history: {
    block: () => () => {},
  },
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock("../../CancelFlowButtonConnected", () => ({
  CancelFlowButtonConnected: () => null,
}));

vi.mock("../../SubmitFlowStatusConnected", () => ({
  SubmitFlowStatusConnected: () => null,
}));

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  TextField: ({
    value,
    onChange,
    onBlur,
    label,
  }: {
    value?: string;
    onChange?: (e: unknown) => void;
    onBlur?: () => void;
    label?: ReactNode;
  }) => (
    <input
      aria-label={String(label)}
      value={value ?? ""}
      onChange={onChange}
      onBlur={onBlur}
    />
  ),
}));

vi.mock("@renderer/state/actions/confirmationDialog", () => ({
  ConfirmationDialogResponse: { CONFIRM: "confirm", CANCEL: "cancel" },
  confirmationDialog: (arg: unknown) => {
    confirmationDialogMock(arg);
    return () => {
      const result = Promise.resolve({ response: dialogResponse });
      return Object.assign(result, {
        unwrap: () => Promise.resolve({ response: dialogResponse }),
      });
    };
  },
}));

vi.mock("redux-first-history", () => ({
  push: (url: string) => ({
    type: "@@router/CALL_HISTORY_METHOD",
    payload: { method: "push", args: [url] },
  }),
}));

const { SubmitChangesFormConnected } =
  await import("../SubmitChangesFormConnected");

const REPO_PATH = "/repos/top-level-guard";
const REPO_ID = "repo-top-level-guard";

const makeStatus = (
  path: string,
  action: LoreFileAction,
  type: LoreNodeType,
  flagStaged = 1
) =>
  ({
    path,
    size: 0,
    action,
    type,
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

const statusRead = (
  statusFiles: SliceRepository["statusFiles"],
  activeViewRules?: string[]
) =>
  loreLoadRepository.fulfilled(
    {
      id: REPO_ID,
      repositoryPath: REPO_PATH,
      repositoryName: "top-level-guard",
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
      outOfViewPaths: [],
      ...(activeViewRules ? { activeViewRules } : {}),
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: REPO_PATH }
  );

let recorded: UnknownAction[] = [];

const makeStore = (
  statusFiles: SliceRepository["statusFiles"],
  activeViewRules?: string[]
) => {
  const store = configureStore({
    reducer: {
      repositories: repositoriesReducer,
      submitFlow: submitFlowReducer,
      revisions: () => ({ isCommitting: false }),
      router: () => ({
        location: { pathname: `/repositories/${REPO_ID}/submit` },
      }),
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }).concat(
        () => (next) => (action) => {
          recorded.push(action as UnknownAction);
          return next(action);
        }
      ),
  });
  act(() => {
    store.dispatch(statusRead(statusFiles, activeViewRules));
  });
  return store;
};

describe("SubmitChangesFormConnected top-level folder deletion guard", () => {
  beforeEach(() => {
    recorded = [];
    dialogResponse = "cancel";
    confirmationDialogMock.mockReset();
  });

  it("blocks commit when the user cancels the top-level deleted folder confirmation", async () => {
    const store = makeStore([
      makeStatus("Content", LoreFileAction.DELETE, LoreNodeType.DIRECTORY, 1),
    ]);
    const { container } = render(
      <Provider store={store}>
        <SubmitChangesFormConnected />
      </Provider>
    );

    act(() => {
      fireEvent.change(screen.getByLabelText("summary"), {
        target: { value: "Delete folder" },
      });
    });

    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });

    expect(confirmationDialogMock).toHaveBeenCalledTimes(1);
    expect(recorded.some((a) => a.type === "lore/revisionCommit/pending")).toBe(
      false
    );
  });

  it("proceeds with commit when the user confirms deleting the top-level folder", async () => {
    dialogResponse = "confirm";
    const store = makeStore([
      makeStatus("Content", LoreFileAction.DELETE, LoreNodeType.DIRECTORY, 1),
    ]);
    const { container } = render(
      <Provider store={store}>
        <SubmitChangesFormConnected />
      </Provider>
    );

    act(() => {
      fireEvent.change(screen.getByLabelText("summary"), {
        target: { value: "Intentional delete" },
      });
    });

    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });

    expect(confirmationDialogMock).toHaveBeenCalledTimes(1);
    expect(recorded.some((a) => a.type === "lore/revisionCommit/pending")).toBe(
      true
    );
  });

  it("lists a staged delete under a view-emptied folder and prompts before committing it", async () => {
    const store = makeStore(
      [
        makeStatus(
          "Excluded",
          LoreFileAction.DELETE,
          LoreNodeType.DIRECTORY,
          1
        ),
        makeStatus("Hidden", LoreFileAction.DELETE, LoreNodeType.DIRECTORY, 0),
      ],
      ["/Excluded", "/Hidden"]
    );

    expect(
      lastLoadedRepositoryStatusFilesSelector(store.getState() as never)?.map(
        (file) => file.path
      )
    ).toEqual(["Excluded"]);

    const { container } = render(
      <Provider store={store}>
        <SubmitChangesFormConnected />
      </Provider>
    );

    act(() => {
      fireEvent.change(screen.getByLabelText("summary"), {
        target: { value: "Delete excluded folder" },
      });
    });

    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });

    expect(confirmationDialogMock).toHaveBeenCalledTimes(1);
    expect(recorded.some((a) => a.type === "lore/revisionCommit/pending")).toBe(
      false
    );
  });

  it("does not prompt when only regular files or nested folders are staged", async () => {
    const store = makeStore([
      makeStatus("src/a.ts", LoreFileAction.MODIFY, LoreNodeType.FILE, 1),
      makeStatus(
        "src/nested",
        LoreFileAction.DELETE,
        LoreNodeType.DIRECTORY,
        1
      ),
    ]);
    const { container } = render(
      <Provider store={store}>
        <SubmitChangesFormConnected />
      </Provider>
    );

    act(() => {
      fireEvent.change(screen.getByLabelText("summary"), {
        target: { value: "Normal commit" },
      });
    });

    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });

    expect(confirmationDialogMock).not.toHaveBeenCalled();
    expect(recorded.some((a) => a.type === "lore/revisionCommit/pending")).toBe(
      true
    );
  });
});
