// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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
const { dispatchMock } = vi.hoisted(() => ({
  dispatchMock: vi.fn(() => ({ unwrap: () => Promise.resolve() })),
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

  it("shows the plain refusal, with no retry, for a folder that is not a repository", async () => {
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

    screen.getByText("repositories.importError.message");
    expect(
      screen.queryByText("repositories.importError.checkFailedMessage")
    ).toBeNull();
    expect(screen.queryByText("repositories.importError.retry")).toBeNull();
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
