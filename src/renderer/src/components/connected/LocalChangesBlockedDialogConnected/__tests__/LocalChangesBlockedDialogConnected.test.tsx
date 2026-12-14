// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { LocalChangesBlockedDialogConnected } from "../LocalChangesBlockedDialogConnected";

import type { LocalChangesDialogPayload } from "@renderer/state/slices/localChangesDialogSlice";

beforeAll(() => {
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s,
    };
  } else if (typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS.escape = (s: string) => s;
  }
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  }
});

let pendingValue: LocalChangesDialogPayload | null = null;
let currentRepositoryPathValue = "/repos/project";
let resetPromiseFactory: () => Promise<void> = () => Promise.resolve();

const dispatchMock = vi.fn((action: { type: string; args?: unknown }) => {
  if (action.type === "loreFileReset") {
    return {
      unwrap: () => resetPromiseFactory(),
    };
  }
  if (
    action.type === "loreRevisionSync" ||
    action.type === "loreBranchSwitch"
  ) {
    return { unwrap: () => Promise.resolve() };
  }
  return action;
});

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      localChangesDialog: { pending: pendingValue },
    }),
}));

vi.mock("@renderer/state/selectors/lastLoadedRepositorySelector", () => ({
  lastLoadedRepositoryRepositoryPathSelector: () => currentRepositoryPathValue,
}));

vi.mock("@renderer/state/actions/loreFileReset", () => ({
  loreFileReset: (args: unknown) => ({ type: "loreFileReset", args }),
}));

vi.mock("@renderer/state/actions/loreRevisionSync", () => ({
  loreRevisionSync: (args: unknown) => ({ type: "loreRevisionSync", args }),
}));

vi.mock("@renderer/state/actions/loreBranchSwitch", () => ({
  loreBranchSwitch: (args: unknown) => ({ type: "loreBranchSwitch", args }),
}));

vi.mock("@renderer/observability/operation", () => ({
  openOperation: () => ({ settle: vi.fn() }),
}));

vi.mock("@renderer/observability/operationRefs", () => ({
  toOperationRef: () => "op-ref",
}));

function renderDialog() {
  return render(
    <I18nextProvider i18n={i18n}>
      <LocalChangesBlockedDialogConnected />
    </I18nextProvider>
  );
}

beforeEach(() => {
  dispatchMock.mockClear();
  pendingValue = null;
  currentRepositoryPathValue = "/repos/project";
  resetPromiseFactory = () => Promise.resolve();
});

describe("LocalChangesBlockedDialogConnected", () => {
  it("renders nothing when no payload is pending", () => {
    renderDialog();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("displays blocking files, exposes translated accessible names, and retries sync only after reset completes", async () => {
    let resolveReset!: () => void;
    resetPromiseFactory = () =>
      new Promise<void>((resolve) => {
        resolveReset = resolve;
      });

    pendingValue = {
      repositoryId: "repo-1",
      repositoryPath: "/repos/project",
      blockingPaths: ["src/a.ts", "dir/b.uasset"],
      hasMoreBlockingPaths: false,
      retry: {
        kind: "sync",
        repositoryId: "repo-1",
        repositoryPath: "/repos/project",
        revision: "rev-1",
      },
    };

    renderDialog();

    expect(
      await screen.findByRole("dialog", {
        name: i18n.t("localChangesBlocked.dialog.title.sync"),
      })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: i18n.t("close") })).toBeTruthy();
    expect(screen.getByText("src/a.ts")).toBeTruthy();
    expect(screen.getByText("dir/b.uasset")).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("localChangesBlocked.dialog.resetButton"),
      })
    );

    await waitFor(() => {
      expect(dispatchMock).toHaveBeenCalledWith({
        type: "loreFileReset",
        args: {
          repositoryId: "repo-1",
          repositoryPath: "/repos/project",
          paths: ["/repos/project/src/a.ts", "/repos/project/dir/b.uasset"],
          showProgress: true,
        },
      });
    });

    await Promise.resolve();
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "loreRevisionSync" })
    );

    resolveReset();

    await waitFor(() => {
      expect(dispatchMock).toHaveBeenCalledWith({
        type: "loreRevisionSync",
        args: expect.objectContaining({
          repositoryId: "repo-1",
          repositoryPath: "/repos/project",
          revision: "rev-1",
          showProgress: true,
        }),
      });
    });
  });

  it("displays overflow notice and retries branch switch after reset", async () => {
    pendingValue = {
      repositoryId: "repo-1",
      repositoryPath: "/repos/project",
      blockingPaths: ["a.txt", "b.txt"],
      hasMoreBlockingPaths: true,
      retry: {
        kind: "branchSwitch",
        repositoryId: "repo-1",
        repositoryPath: "/repos/project",
        branch: "feature",
      },
    };

    renderDialog();

    expect(
      await screen.findByRole("dialog", {
        name: i18n.t("localChangesBlocked.dialog.title.branchSwitch"),
      })
    ).toBeTruthy();
    expect(
      screen.getByText(i18n.t("localChangesBlocked.dialog.moreFiles"))
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", {
        name: i18n.t("localChangesBlocked.dialog.resetButton"),
      })
    );

    await waitFor(() => {
      expect(dispatchMock).toHaveBeenCalledWith({
        type: "loreBranchSwitch",
        args: expect.objectContaining({
          repositoryId: "repo-1",
          repositoryPath: "/repos/project",
          branch: "feature",
          showProgress: true,
        }),
      });
    });
  });

  it("closes without dispatching reset or retry on Cancel or close button", async () => {
    pendingValue = {
      repositoryId: "repo-1",
      repositoryPath: "/repos/project",
      blockingPaths: ["src/a.ts"],
      hasMoreBlockingPaths: false,
      retry: {
        kind: "sync",
        repositoryId: "repo-1",
        repositoryPath: "/repos/project",
      },
    };

    const { unmount } = renderDialog();

    fireEvent.click(
      await screen.findByRole("button", { name: i18n.t("cancel") })
    );

    expect(dispatchMock).toHaveBeenCalledWith({
      type: "localChangesDialog/closeLocalChangesDialog",
      payload: undefined,
    });
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "loreFileReset" })
    );
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "loreRevisionSync" })
    );

    unmount();
    dispatchMock.mockClear();

    renderDialog();

    fireEvent.click(
      await screen.findByRole("button", { name: i18n.t("close") })
    );

    expect(dispatchMock).toHaveBeenCalledWith({
      type: "localChangesDialog/closeLocalChangesDialog",
      payload: undefined,
    });
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "loreFileReset" })
    );
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "loreRevisionSync" })
    );
  });

  it("shows reset error inline and does not retry when file reset fails", async () => {
    resetPromiseFactory = () => Promise.reject(new Error("Permission denied"));
    pendingValue = {
      repositoryId: "repo-1",
      repositoryPath: "/repos/project",
      blockingPaths: ["locked.uasset"],
      hasMoreBlockingPaths: false,
      retry: {
        kind: "sync",
        repositoryId: "repo-1",
        repositoryPath: "/repos/project",
      },
    };

    renderDialog();

    fireEvent.click(
      await screen.findByRole("button", {
        name: i18n.t("localChangesBlocked.dialog.resetButton"),
      })
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Permission denied");
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "loreRevisionSync" })
    );
  });
});
