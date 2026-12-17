// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { AwaitLoreInvokeOptions } from "@renderer/utils/awaitLoreInvoke";
import type { RepositoryActionResult } from "@shared/fs";
import type { LoreInvokeResult } from "@shared/invoke";
import type { ReactNode } from "react";

const dispatch = vi.fn();
const awaitLoreInvoke = vi.fn();
const deleteRepository = vi.fn(
  (_key: string): Promise<RepositoryActionResult> =>
    Promise.resolve({ ok: true })
);
const confirmRepositoryAdmission = vi.fn(
  (_key: string, _path: string): Promise<RepositoryActionResult> =>
    Promise.resolve({ ok: true })
);
const logWarn = vi.fn();

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) =>
      opts?.count === undefined ? key : `${key}:${opts.count}`,
  }),
  Trans: ({ i18nKey }: { i18nKey: string }) => <>{i18nKey}</>,
}));

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatch,
}));

vi.mock("electron-log", () => ({ default: { warn: logWarn } }));

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: (options: unknown) => awaitLoreInvoke(options),
  isAbortError: (err: unknown) =>
    err instanceof Error && err.name === "AbortError",
}));

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EDSProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Modal: ({ children, isOpen }: { children: ReactNode; isOpen: boolean }) =>
    isOpen ? <div>{children}</div> : null,
  ModalHeader: () => null,
  ModalContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  ModalFooter: ({ submitButton }: { submitButton: ReactNode }) => (
    <>{submitButton}</>
  ),
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  TextField: ({
    value,
    onChange,
    label,
  }: {
    value: string;
    onChange: (value: string) => void;
    label: string;
  }) => (
    <input
      aria-label={label}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));

vi.mock("@renderer/state/actions/loreRepositoryExceedsScanGate", () => ({
  loreRepositoryExceedsScanGate: (args: unknown) => ({
    type: "exceedsScanGate",
    args,
  }),
}));

const { DeleteRepositoryDialogConnected } =
  await import("../DeleteRepositoryDialogConnected");
const { addAlertBanner } =
  await import("@renderer/state/slices/alertBannersSlice");
const { removeRepository } =
  await import("@renderer/state/slices/repositoriesSlice");
const { CHECK_TIMEOUT_MS } = await import("../useUncommittedChangeCount");

const REPO = {
  repositoryName: "game",
  repositoryPath: "/repos/game",
  repositoryId: "repo-id",
} as unknown as SliceRepository;
const REPO_KEY = hashRepositoryPath("/repos/game");

function repoAt(repositoryPath: string): SliceRepository {
  return { ...REPO, repositoryPath };
}

const WARNING = /^repositories\.delete\.uncommittedChanges/;
const CHECKING = "repositories.delete.checkingChanges";

const statusFileEvent = {
  tag: LoreEventTag.REPOSITORY_STATUS_FILE,
} as LoreEvent;

const ignoredPathEvent = {
  tag: LoreEventTag.FILTER_EXCLUDE,
  data: { path: "build/out.log", reason: false },
} as unknown as LoreEvent;

const completeEvent = {
  tag: LoreEventTag.COMPLETE,
  data: { status: 0 },
} as unknown as LoreEvent;

type InvokeOptions = AwaitLoreInvokeOptions<unknown>;

// Stubs one awaitLoreInvoke call and hands back its event stream. Only the
// in-stream COMPLETE settles it under resolveOnComplete, as in production.
function statusRead() {
  let options: InvokeOptions | undefined;
  let settle!: (result: LoreInvokeResult) => void;
  const promise = new Promise<LoreInvokeResult>((resolve) => {
    settle = resolve;
  });

  awaitLoreInvoke.mockImplementationOnce((opts: InvokeOptions) => {
    options = opts;
    return promise;
  });

  const started = (): InvokeOptions => {
    if (!options) throw new Error("awaitLoreInvoke was not called");
    return options;
  };

  return {
    get options(): InvokeOptions {
      return started();
    },
    files(n: number) {
      for (let i = 0; i < n; i++) started().onEvent?.(statusFileEvent);
    },
    ignored(n: number) {
      for (let i = 0; i < n; i++) started().onEvent?.(ignoredPathEvent);
    },
    reply() {
      if (!started().resolveOnComplete) settle({ status: 0 });
    },
    complete() {
      started().onEvent?.(completeEvent);
      if (started().resolveOnComplete) settle({ status: 0 });
    },
  };
}

const flush = () => act(async () => {});

function confirmAndDelete() {
  fireEvent.change(
    screen.getByLabelText("repositories.delete.confirmationLabel"),
    { target: { value: "repositories.delete.confirmWord" } }
  );
  fireEvent.click(
    screen.getByRole("button", { name: "repositories.delete.submit" })
  );
}

describe("DeleteRepositoryDialogConnected uncommitted-change warning", () => {
  beforeEach(() => {
    vi.stubGlobal("api", { deleteRepository, confirmRepositoryAdmission });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("reads a fresh scanned status and warns with the file count", async () => {
    const read = statusRead();

    render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);
    read.files(3);
    read.complete();
    await flush();

    expect(awaitLoreInvoke).toHaveBeenCalledTimes(1);
    const { args, resolveOnComplete } = read.options;
    expect(args.loreLibCall).toBe("repositoryStatus");
    expect(args.repositoryPath).toBe("/repos/game");
    expect(args.loreLibArgs).toEqual({ staged: true, scan: true });
    expect(args.loreGlobalArgs?.local).toBe(true);
    // Without it the read resolves on the invoke reply, which can outrun the
    // file events it is counting.
    expect(resolveOnComplete).toBe(true);
    expect(
      screen.getByText("repositories.delete.uncommittedChanges:3")
    ).toBeTruthy();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  it("skips the scan and says so when the repository is over the size gate", async () => {
    dispatch.mockImplementation((action: { type?: string }) =>
      action.type === "exceedsScanGate"
        ? { unwrap: () => Promise.resolve(true) }
        : action
    );

    render(
      <DeleteRepositoryDialogConnected
        repo={{ ...REPO, id: "repo-id" } as SliceRepository}
        onClose={vi.fn()}
      />
    );
    await flush();

    expect(dispatch).toHaveBeenCalledWith({
      type: "exceedsScanGate",
      args: { repositoryPath: "/repos/game", repositoryId: "repo-id" },
    });
    expect(awaitLoreInvoke).not.toHaveBeenCalled();
    expect(
      screen.getByText("repositories.delete.tooLargeToCheck")
    ).toBeTruthy();
    expect(screen.queryByText(CHECKING)).toBeNull();
    dispatch.mockReset();
  });

  it("scans as before when the repository is under the size gate", async () => {
    dispatch.mockImplementation((action: { type?: string }) =>
      action.type === "exceedsScanGate"
        ? { unwrap: () => Promise.resolve(false) }
        : action
    );
    const read = statusRead();

    render(
      <DeleteRepositoryDialogConnected
        repo={{ ...REPO, id: "repo-id" } as SliceRepository}
        onClose={vi.fn()}
      />
    );
    await flush();
    read.files(2);
    read.complete();
    await flush();

    expect(
      screen.getByText("repositories.delete.uncommittedChanges:2")
    ).toBeTruthy();
    expect(
      screen.queryByText("repositories.delete.tooLargeToCheck")
    ).toBeNull();
    dispatch.mockReset();
  });

  it("shows no warning for a clean repository", async () => {
    const read = statusRead();

    render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);
    read.complete();
    await flush();

    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  it("counts every file when the invoke reply arrives before the stream", async () => {
    const read = statusRead();

    render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);

    // The reply has its own IPC channel and can land before any file event;
    // publishing here would understate the count.
    read.reply();
    await flush();

    expect(screen.getByText(CHECKING)).toBeTruthy();
    expect(screen.queryByText(WARNING)).toBeNull();

    read.files(2);
    read.complete();
    await flush();

    expect(
      screen.getByText("repositories.delete.uncommittedChanges:2")
    ).toBeTruthy();
  });

  it("keeps Delete usable and cancels the check while it is still running", async () => {
    const read = statusRead();
    let finishDelete!: () => void;
    let checkAbortedWhenDeleteStarted: boolean | undefined;
    deleteRepository.mockImplementationOnce(() => {
      checkAbortedWhenDeleteStarted = read.options.signal?.aborted;
      return new Promise<RepositoryActionResult>((resolve) => {
        finishDelete = () => resolve({ ok: true });
      });
    });

    const onClose = vi.fn();
    // Clears `repo` on close like the real parent, so no new check starts.
    function Parent() {
      const [repo, setRepo] = useState<SliceRepository | null>(REPO);
      return (
        <DeleteRepositoryDialogConnected
          repo={repo}
          onClose={() => {
            onClose();
            setRepo(null);
          }}
        />
      );
    }
    render(<Parent />);
    expect(screen.getByText(CHECKING)).toBeTruthy();

    confirmAndDelete();
    await flush();

    expect(deleteRepository).toHaveBeenCalledWith(REPO_KEY);
    // The scan holds the repository lock the delete's validation read needs,
    // so it has to be cancelled before the delete is even requested.
    expect(checkAbortedWhenDeleteStarted).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    finishDelete();
    await flush();

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(awaitLoreInvoke).toHaveBeenCalledTimes(1);
  });

  it("gives up on a check that never completes", async () => {
    vi.useFakeTimers();
    try {
      const read = statusRead();

      render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);
      await act(async () => {
        vi.advanceTimersByTime(CHECK_TIMEOUT_MS - 1);
      });
      expect(screen.getByText(CHECKING)).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(1);
      });

      expect(read.options.signal?.aborted).toBe(true);
      expect(screen.queryByText(CHECKING)).toBeNull();
      expect(screen.queryByText(WARNING)).toBeNull();
      expect(logWarn).toHaveBeenCalledTimes(1);

      // A result the cancel failed to stop must not resurface.
      read.files(2);
      read.complete();
      await act(async () => {});

      expect(screen.queryByText(WARNING)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no warning for a clean repository with only ignored paths", async () => {
    const read = statusRead();

    render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);
    // A scan reports .loreignore matches as FILTER_EXCLUDE, never as a file.
    read.ignored(2);
    read.complete();
    await flush();

    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  it("falls back to the generic dialog when the check fails", async () => {
    awaitLoreInvoke.mockRejectedValue(new Error("boom"));

    render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);
    await flush();

    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.queryByText(CHECKING)).toBeNull();
    expect(logWarn).toHaveBeenCalledTimes(1);

    confirmAndDelete();
    await flush();

    expect(deleteRepository).toHaveBeenCalledWith(REPO_KEY);
  });

  it("drops a result that arrives after the dialog closed", async () => {
    const first = statusRead();
    // The read started by reopening below, left pending.
    statusRead();

    const onClose = vi.fn();
    const { rerender } = render(
      <DeleteRepositoryDialogConnected repo={REPO} onClose={onClose} />
    );
    rerender(<DeleteRepositoryDialogConnected repo={null} onClose={onClose} />);

    expect(first.options.signal?.aborted).toBe(true);

    first.files(2);
    first.complete();
    await flush();

    // Reopening for the same repo must show the new read in progress, not
    // the late count from the closed one.
    rerender(<DeleteRepositoryDialogConnected repo={REPO} onClose={onClose} />);
    await flush();

    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.getByText(CHECKING)).toBeTruthy();
    expect(awaitLoreInvoke).toHaveBeenCalledTimes(2);
  });

  it("switches targets without showing the old count", async () => {
    const first = statusRead();
    const second = statusRead();

    const onClose = vi.fn();
    const { rerender } = render(
      <DeleteRepositoryDialogConnected
        repo={repoAt("/repos/a")}
        onClose={onClose}
      />
    );
    rerender(
      <DeleteRepositoryDialogConnected
        repo={repoAt("/repos/b")}
        onClose={onClose}
      />
    );

    expect(first.options.signal?.aborted).toBe(true);
    expect(second.options.args.repositoryPath).toBe("/repos/b");

    first.files(4);
    first.complete();
    await flush();

    expect(screen.queryByText(WARNING)).toBeNull();
    expect(screen.getByText(CHECKING)).toBeTruthy();

    second.files(1);
    second.complete();
    await flush();

    expect(
      screen.getByText("repositories.delete.uncommittedChanges:1")
    ).toBeTruthy();
  });

  describe("registry outcomes", () => {
    async function deleteFromDialog() {
      const read = statusRead();
      const onClose = vi.fn();
      render(<DeleteRepositoryDialogConnected repo={REPO} onClose={onClose} />);
      read.complete();
      await flush();
      confirmAndDelete();
      await flush();
      return onClose;
    }

    const bannerCalls = () =>
      dispatch.mock.calls.filter(
        ([action]) => action?.type === addAlertBanner.type
      );

    it("removes the entry once main deleted it by key", async () => {
      await deleteFromDialog();

      expect(deleteRepository).toHaveBeenCalledExactlyOnceWith(REPO_KEY);
      expect(confirmRepositoryAdmission).not.toHaveBeenCalled();
      expect(dispatch).toHaveBeenCalledWith(removeRepository(REPO_KEY));
      expect(bannerCalls()).toHaveLength(0);
    });

    it("asks main to confirm an unregistered entry, then retries once", async () => {
      deleteRepository.mockResolvedValueOnce({
        ok: false,
        reason: "not-registered",
      });

      await deleteFromDialog();

      expect(confirmRepositoryAdmission).toHaveBeenCalledExactlyOnceWith(
        REPO_KEY,
        "/repos/game"
      );
      expect(deleteRepository).toHaveBeenCalledTimes(2);
      expect(dispatch).toHaveBeenCalledWith(removeRepository(REPO_KEY));
    });

    it("keeps the entry, silently, when the user cancels main's dialog", async () => {
      deleteRepository.mockResolvedValueOnce({
        ok: false,
        reason: "not-registered",
      });
      confirmRepositoryAdmission.mockResolvedValueOnce({
        ok: false,
        reason: "declined",
      });

      const onClose = await deleteFromDialog();

      expect(deleteRepository).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalledWith(removeRepository(REPO_KEY));
      expect(bannerCalls()).toHaveLength(0);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("reports a path that is no longer a repository", async () => {
      deleteRepository.mockResolvedValueOnce({
        ok: false,
        reason: "not-a-repository",
      });

      await deleteFromDialog();

      expect(dispatch).not.toHaveBeenCalledWith(removeRepository(REPO_KEY));
      expect(bannerCalls()).toHaveLength(1);
    });

    it("reports a failed delete", async () => {
      deleteRepository.mockRejectedValueOnce(new Error("EBUSY"));

      await deleteFromDialog();

      expect(dispatch).not.toHaveBeenCalledWith(removeRepository(REPO_KEY));
      expect(bannerCalls()).toHaveLength(1);
    });
  });

  it("announces the check and the count in one live region", async () => {
    const read = statusRead();

    render(<DeleteRepositoryDialogConnected repo={REPO} onClose={vi.fn()} />);

    const liveRegion = screen.getByRole("status");
    expect(liveRegion.getAttribute("aria-live")).toBe("polite");
    expect(liveRegion.textContent).toBe(CHECKING);

    read.files(2);
    read.complete();
    await flush();

    // Same node, new text: the warning has to arrive as an update to a region
    // that was already live, not as a freshly mounted element.
    expect(screen.getByRole("status")).toBe(liveRegion);
    expect(liveRegion.textContent).toBe(
      "repositories.delete.uncommittedChanges:2"
    );
  });
});
