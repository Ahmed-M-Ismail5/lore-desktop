// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import path from "path";

import { LoreErrorCode } from "@lore-vcs/sdk/types/enums";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { InvokeArguments } from "@shared/invoke";
import type { ReactNode } from "react";

beforeAll(() => {
  // jsdom lacks ResizeObserver; the error dialog's EDS Modal needs it on mount.
  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  }
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
const { dispatchMock, repositoryStatus, MockLoreError } = vi.hoisted(() => ({
  dispatchMock: vi.fn(() => ({ unwrap: () => Promise.resolve() })),
  repositoryStatus: vi.fn(),
  MockLoreError: class extends Error {
    constructor(public errorDetail?: { errorCode: number }) {
      super("lore error");
    }
  },
}));
// Main's real repository check runs in the empty-folder test below; only the
// SDK call it makes is stubbed.
vi.mock("@lore-vcs/sdk", () => ({
  lore: { repositoryStatus },
  LoreError: MockLoreError,
}));
vi.mock("electron-log", () => ({
  default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: () => undefined,
}));
vi.mock("@renderer/state/actions/loreLoadRepository", () => ({
  loreLoadRepository: () => ({ type: "lore/loadRepository" }),
  openRepositoryOperation: () => "op-test",
}));
vi.mock("@renderer/utils/runtimeSettings", () => ({
  runtimeSettings: Object.assign(Promise.resolve({ token: undefined }), {
    status: "fulfilled",
    value: { token: undefined },
  }),
}));
vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Button: ({
    children,
    onClick,
  }: {
    children?: ReactNode;
    onClick?: () => void;
  }) => <button onClick={onClick}>{children}</button>,
  Menu: ({ children }: { children: ReactNode }) => <>{children}</>,
  MenuSection: ({ children }: { children: ReactNode }) => <>{children}</>,
  MenuItem: ({ id, onAction }: { id: string; onAction?: () => void }) => (
    <button onClick={onAction}>{id}</button>
  ),
  Tooltip: () => null,
  EDSProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const openDirectory = vi.fn();
(window as unknown as { api: unknown }).api = {
  openDirectory,
  getDefaultRepositoryLocation: () => Promise.resolve("/home/me/repositories"),
};

const { NewRepositoryDropdownConnected } =
  await import("../NewRepositoryDropdownConnected");
const { enforceLoreInvokePolicy } =
  await import("../../../../../main/lore/loreInvokePolicy");
const { isLoreRepository } =
  await import("../../../../../main/fs/isLoreRepository");

beforeEach(() => {
  openDirectory.mockReset();
  openDirectory.mockResolvedValue({ canceled: true, path: null });
  dispatchMock.mockReset();
  dispatchMock.mockReturnValue({ unwrap: () => Promise.resolve() });
});

describe("NewRepositoryDropdownConnected — import", () => {
  it("asks main's dialog for an existing repository", async () => {
    render(
      <NewRepositoryDropdownConnected onCreateNew={vi.fn()} onClone={vi.fn()} />
    );

    await act(async () => {
      fireEvent.click(screen.getByText("import-repository"));
    });

    expect(openDirectory).toHaveBeenCalledExactlyOnceWith(
      "existing-repository",
      "/home/me/repositories"
    );
  });

  // Per-repository ordering can lose this race to a newer load of the same
  // path — nothing failed, so it's a normal success, not an error dialog.
  it("treats an import superseded by a newer load of the same path as a success", async () => {
    openDirectory.mockResolvedValue({ canceled: false, path: "/repo" });
    dispatchMock.mockReturnValue({
      unwrap: () => Promise.reject("superseded"),
    });
    const onImported = vi.fn();

    render(
      <NewRepositoryDropdownConnected
        onCreateNew={vi.fn()}
        onClone={vi.fn()}
        onImported={onImported}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByText("import-repository"));
    });

    expect(onImported).toHaveBeenCalledTimes(1);
  });

  // Contrast with the superseded case above: a genuine failure must not be
  // treated as a success.
  it("does not call onImported for a genuine import failure", async () => {
    openDirectory.mockResolvedValue({ canceled: false, path: "/repo" });
    dispatchMock.mockReturnValue({
      unwrap: () => Promise.reject(new Error("boom")),
    });
    const onImported = vi.fn();

    render(
      <NewRepositoryDropdownConnected
        onCreateNew={vi.fn()}
        onClone={vi.fn()}
        onImported={onImported}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByText("import-repository"));
    });

    expect(onImported).not.toHaveBeenCalled();
    screen.getByText("repositories.importError.message");
    expect(screen.queryByText("repositories.importError.retry")).toBeNull();
  });

  it("says the folder is not a Lore repository when it has no .lore folder", async () => {
    openDirectory.mockResolvedValue({ canceled: false, path: "/empty" });
    dispatchMock.mockReturnValue({
      unwrap: () =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'lore:invoke': Error: authLoginInteractive: not a repository: /empty"
          )
        ),
    });

    render(
      <NewRepositoryDropdownConnected onCreateNew={vi.fn()} onClone={vi.fn()} />
    );

    await act(async () => {
      fireEvent.click(screen.getByText("import-repository"));
    });

    screen.getByText("repositories.importError.notRepositoryTitle");
    screen.getByText("repositories.importError.notRepositoryMessage");
    expect(screen.queryByText("repositories.importError.message")).toBeNull();
    expect(screen.queryByText("repositories.importError.retry")).toBeNull();
  });

  it("shows the not-a-repository dialog, with no retry, for a plain folder", async () => {
    openDirectory.mockResolvedValue({ canceled: false, path: "/plain" });
    dispatchMock.mockReturnValue({
      unwrap: () =>
        Promise.reject(
          new Error("authLoginInteractive: not a repository: /plain")
        ),
    });

    render(
      <NewRepositoryDropdownConnected onCreateNew={vi.fn()} onClone={vi.fn()} />
    );

    await act(async () => {
      fireEvent.click(screen.getByText("import-repository"));
    });

    screen.getByText("repositories.importError.notRepositoryMessage");
    expect(
      screen.queryByText("repositories.importError.checkFailedMessage")
    ).toBeNull();
    expect(screen.queryByText("repositories.importError.retry")).toBeNull();
  });

  // Runs main's real admission check, so it fails if main reports the SDK's
  // REPOSITORY_NOT_FOUND for a plain folder as an inconclusive check.
  it("shows the not-a-repository dialog when main's check refuses an empty folder", async () => {
    const emptyFolder = await mkdtemp(path.join(tmpdir(), "lore-empty-"));
    try {
      repositoryStatus.mockReturnValue({
        asyncIter: async function* () {
          yield* [];
          throw new MockLoreError({
            errorCode: LoreErrorCode.REPOSITORY_NOT_FOUND,
          });
        },
      });
      openDirectory.mockResolvedValue({ canceled: false, path: emptyFolder });
      dispatchMock.mockReturnValue({
        unwrap: () =>
          enforceLoreInvokePolicy(
            {
              commandId: "c1",
              loreLibCall: "authLoginInteractive",
              repositoryPath: emptyFolder,
              loreLibArgs: { noBrowser: false },
            } as InvokeArguments,
            "",
            isLoreRepository
          ).then(() => undefined),
      });

      render(
        <NewRepositoryDropdownConnected
          onCreateNew={vi.fn()}
          onClone={vi.fn()}
        />
      );

      await act(async () => {
        fireEvent.click(screen.getByText("import-repository"));
      });

      // The real check awaits the file system, which outlasts act().
      await screen.findByText("repositories.importError.notRepositoryTitle");
      screen.getByText("repositories.importError.notRepositoryMessage");
      expect(
        screen.queryByText("repositories.importError.checkFailedMessage")
      ).toBeNull();
      expect(screen.queryByText("repositories.importError.retry")).toBeNull();
    } finally {
      await rm(emptyFolder, { recursive: true, force: true });
    }
  });

  it("offers a retry, not just OK, when the repository check was inconclusive", async () => {
    openDirectory.mockResolvedValue({ canceled: false, path: "/repo" });
    dispatchMock.mockReturnValueOnce({
      unwrap: () =>
        Promise.reject(
          new Error("repositoryStatus: repository check timed out or failed")
        ),
    });
    const onImported = vi.fn();

    render(
      <NewRepositoryDropdownConnected
        onCreateNew={vi.fn()}
        onClone={vi.fn()}
        onImported={onImported}
      />
    );

    await act(async () => {
      fireEvent.click(screen.getByText("import-repository"));
    });

    screen.getByText("repositories.importError.checkFailedMessage");
    expect(openDirectory).toHaveBeenCalledTimes(1);

    dispatchMock.mockReturnValueOnce({ unwrap: () => Promise.resolve() });
    await act(async () => {
      fireEvent.click(screen.getByText("repositories.importError.retry"));
    });

    // Retried the same path without reopening the folder picker.
    expect(openDirectory).toHaveBeenCalledTimes(1);
    expect(onImported).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByText("repositories.importError.checkFailedMessage")
    ).toBeNull();
  });
});
