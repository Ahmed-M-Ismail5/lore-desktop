// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ReactNode } from "react";

const servers = vi.hoisted(() => [
  { name: "server-a", url: "https://server-a" },
]);

const dispatchMock = vi.hoisted(() => vi.fn());

// Returns the key, as before; a spy so a test can check the options passed.
const tMock = vi.hoisted(() => vi.fn((key: string, _options?: unknown) => key));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: tMock }),
}));

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (s: unknown) => unknown) =>
    selector({ global: { lastUsedRepositoryLocation: "" } }),
}));

vi.mock("@renderer/state/selectors/remoteServersSelector", () => ({
  selectRemoteServers: () => servers,
}));

vi.mock("@renderer/state/selectors/inFlightClonesSelector", () => ({
  selectCloningRepositoryUrls: () => ({}),
  selectCloningLocalPaths: () => ({}),
}));

vi.mock("@renderer/state/slices/globalSlice", () => ({
  setLastUsedRepositoryLocation: vi.fn((path: string) => ({
    type: "global/setLastUsedRepositoryLocation",
    payload: path,
  })),
}));

vi.mock("@renderer/state/actions/loreRepositoryClone", () => ({
  loreRepositoryClone: (args: unknown) => ({
    type: "lore/repositoryClone",
    args,
  }),
}));

vi.mock("@renderer/state/actions/loreRepositoryList", () => ({
  loreRepositoryList: (args: unknown) => ({
    type: "lore/repositoryList",
    args,
  }),
}));

vi.mock("@renderer/state/actions/loreResolveRemoteRevision", () => ({
  loreResolveRemoteRevision: (args: unknown) => ({
    type: "lore/resolveRemoteRevision",
    args,
  }),
}));

vi.mock("@renderer/state/actions/loreRemoteListNamedViews", () => ({
  loreRemoteListNamedViews: (args: unknown) => ({
    type: "lore/remoteListNamedViews",
    args,
  }),
}));

vi.mock("@renderer/state/actions/loreRemoteReadViewFile", () => ({
  loreRemoteReadViewFile: (args: unknown) => ({
    type: "lore/remoteReadViewFile",
    args,
  }),
}));

vi.mock("../RepositoryViewField", () => ({
  RepositoryViewField: (props: {
    readStatus: string;
    pin?: { repository: string; revision: string };
    value: unknown;
    notice?: string;
    onChange: (value: unknown) => void;
    onChooseFolders: () => void;
    onRetryRead: () => void;
  }) => (
    <div>
      <span data-testid="read-status">{props.readStatus}</span>
      <span data-testid="pin">
        {props.pin ? `${props.pin.repository}@${props.pin.revision}` : ""}
      </span>
      <span data-testid="view">{JSON.stringify(props.value)}</span>
      <span data-testid="notice">{props.notice ?? ""}</span>
      <button onClick={props.onChooseFolders}>trigger-choose-folders</button>
      <button onClick={props.onRetryRead}>trigger-retry-read</button>
      <button
        onClick={() =>
          props.onChange({
            kind: "namedView",
            fileName: "art.view",
            nodeId: 7,
            viewRules: ["/old"],
          })
        }
      >
        trigger-pick-named-view
      </button>
      <button
        onClick={() =>
          props.onChange({ kind: "custom", viewRules: ["/loaded"] })
        }
      >
        trigger-load-file
      </button>
    </div>
  ),
}));

vi.mock("@renderer/components/ViewFilterTree", () => ({
  ViewFilterTree: (props: {
    initialSelections?: Record<string, boolean>;
    onSelectionChange?: (selections: Record<string, boolean>) => void;
  }) => (
    <div>
      <span data-testid="initial-selections">
        {JSON.stringify(props.initialSelections ?? {})}
      </span>
      <button onClick={() => props.onSelectionChange?.({ frontend: true })}>
        trigger-tree-selection
      </button>
      <button onClick={() => props.onSelectionChange?.({ frontend: false })}>
        trigger-tree-exclusion
      </button>
    </div>
  ),
}));

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EDSProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Modal: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ModalHeader: () => null,
  ModalContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  ModalFooter: ({
    closeButton,
    submitButton,
  }: {
    closeButton: ReactNode;
    submitButton: ReactNode;
  }) => (
    <div>
      {closeButton}
      {submitButton}
    </div>
  ),
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children?: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  TextField: ({
    label,
    value,
    onChange,
    inputProps,
  }: {
    label?: string;
    value?: string;
    onChange?: (value: string) => void;
    // Real TextField only wires inputProps.onBlur into the input's blur —
    // a top-level onBlur lands on the wrapper div instead. Mirrored here so
    // a mis-wired onBlur fails the test the same way it fails for real.
    inputProps?: { onBlur?: () => void };
  }) => (
    <input
      aria-label={typeof label === "string" ? label : undefined}
      value={value ?? ""}
      onChange={(e) => onChange?.(e.target.value)}
      onBlur={inputProps?.onBlur}
    />
  ),
  ComboBox: ({
    label,
    options,
    onChange,
    disabled,
  }: {
    label?: string;
    options: { value: string; label: string }[];
    onChange?: (opt: { value: string }) => void;
    disabled?: boolean;
  }) => (
    <select
      aria-label={typeof label === "string" ? label : undefined}
      disabled={disabled}
      onChange={(e) => onChange?.({ value: e.target.value })}
    >
      <option value="" />
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ),
  Select: ({
    label,
    options,
    onChange,
    disabled,
  }: {
    label?: string;
    options: { value: string; label: string }[];
    onChange?: (opt: { value: string }) => void;
    disabled?: boolean;
  }) => (
    <select
      aria-label={typeof label === "string" ? label : undefined}
      disabled={disabled}
      onChange={(e) => onChange?.({ value: e.target.value })}
    >
      <option value="" />
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  ),
}));

const { CloneRepositoryModalConnected } =
  await import("../CloneRepositoryModalConnected");

function dispatchQueue(byType: Record<string, unknown>) {
  dispatchMock.mockImplementation((action: { type: string }) => {
    const result = byType[action.type];
    if (result === undefined)
      return { abort: vi.fn(), unwrap: () => Promise.resolve(undefined) };
    return {
      abort: vi.fn(),
      unwrap: () =>
        result instanceof Error
          ? Promise.reject(result)
          : Promise.resolve(result),
    };
  });
}

beforeEach(() => {
  dispatchMock.mockReset();
  window.api = {
    getDefaultRepositoryLocation: vi.fn(() => Promise.resolve("/default")),
    checkRepositoryExists: vi.fn(() => Promise.resolve(false)),
    openDirectory: vi.fn(),
    openViewFile: vi.fn(),
  } as unknown as typeof window.api;
});

describe("CloneRepositoryModalConnected — repository view reading", () => {
  it("starts reading immediately for the repo-prop case and reports the resolved pin", async () => {
    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });

    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          repo={{ repositoryName: "repo", serverUrl: "https://server-a" }}
        />
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
    expect(screen.getByTestId("pin").textContent).toBe("repo-1@rev-1");
  });

  it("starts reading once a repository is picked in the dropdown", async () => {
    dispatchQueue({
      "lore/repositoryList": [{ repoPath: "org/repo" }],
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });

    await act(async () => {
      render(<CloneRepositoryModalConnected isOpen onClose={() => {}} />);
    });

    await act(async () => {
      fireEvent.change(screen.getByLabelText("clone.modal.server"), {
        target: { value: "server-a" },
      });
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("clone.modal.repository"), {
        target: { value: "org/repo" },
      });
    });

    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
    expect(screen.getByTestId("pin").textContent).toBe("repo-1@rev-1");
  });

  it("surfaces a failed read via readStatus without blocking the rest of the form", async () => {
    dispatchQueue({
      "lore/resolveRemoteRevision": new Error("Connection refused"),
    });

    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          repo={{ repositoryName: "repo", serverUrl: "https://server-a" }}
        />
      );
    });

    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("failed")
    );
  });

  it("re-reads with the normalized revision when the Start from field is blurred", async () => {
    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });

    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          repo={{ repositoryName: "repo", serverUrl: "https://server-a" }}
        />
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
    dispatchMock.mockClear();

    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.advanced.label"));
    });

    const startFrom = screen.getByLabelText("clone.modal.advanced.startFrom");
    await act(async () => {
      fireEvent.change(startFrom, { target: { value: "feature-work" } });
    });
    await act(async () => {
      fireEvent.blur(startFrom);
    });

    // A bare branch name must reach the thunk already qualified with
    // `@latest` — Lore rejects an unqualified branch name as a revision.
    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "lore/resolveRemoteRevision",
          args: expect.objectContaining({ revision: "feature-work@latest" }),
        })
      )
    );
  });

  it("skips the re-read on blur when the Start from text did not change", async () => {
    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });

    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          repo={{ repositoryName: "repo", serverUrl: "https://server-a" }}
        />
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );

    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.advanced.label"));
    });

    const startFrom = screen.getByLabelText("clone.modal.advanced.startFrom");
    await act(async () => {
      fireEvent.change(startFrom, { target: { value: "feature-work" } });
    });
    await act(async () => {
      fireEvent.blur(startFrom);
    });
    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({ type: "lore/resolveRemoteRevision" })
      )
    );
    dispatchMock.mockClear();

    // Blurring again with no edit in between must not trigger another
    // read of the same revision.
    await act(async () => {
      fireEvent.blur(startFrom);
    });

    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "lore/resolveRemoteRevision" })
    );
  });
});

describe("CloneRepositoryModalConnected — cancelling the remote-revision read", () => {
  const resolveAborts: Array<ReturnType<typeof vi.fn>> = [];

  beforeEach(() => {
    resolveAborts.length = 0;
    dispatchMock.mockImplementation((action: { type: string }) => {
      if (action.type !== "lore/resolveRemoteRevision") {
        return { abort: vi.fn(), unwrap: () => Promise.resolve([]) };
      }
      const abort = vi.fn();
      resolveAborts.push(abort);
      return { abort, unwrap: () => new Promise(() => {}) };
    });
  });

  const renderReading = (isOpen: boolean) => (
    <CloneRepositoryModalConnected
      isOpen={isOpen}
      onClose={() => {}}
      repo={{ repositoryName: "repo", serverUrl: "https://server-a" }}
    />
  );

  it("cancels a pending read when the dialog closes", async () => {
    let rerender!: ReturnType<typeof render>["rerender"];
    await act(async () => {
      ({ rerender } = render(renderReading(true)));
    });
    await waitFor(() => expect(resolveAborts).toHaveLength(1));
    expect(resolveAborts[0]).not.toHaveBeenCalled();

    await act(async () => {
      rerender(renderReading(false));
    });

    expect(resolveAborts[0]).toHaveBeenCalled();
  });

  it("cancels a pending read when a newer read replaces it", async () => {
    await act(async () => {
      render(renderReading(true));
    });
    await waitFor(() => expect(resolveAborts).toHaveLength(1));

    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.advanced.label"));
    });
    const startFrom = screen.getByLabelText("clone.modal.advanced.startFrom");
    await act(async () => {
      fireEvent.change(startFrom, { target: { value: "feature-work" } });
    });
    await act(async () => {
      fireEvent.blur(startFrom);
    });

    await waitFor(() => expect(resolveAborts).toHaveLength(2));
    expect(resolveAborts[0]).toHaveBeenCalled();
    expect(resolveAborts[1]).not.toHaveBeenCalled();
  });
});

describe("CloneRepositoryModalConnected — repository view across re-reads", () => {
  async function openRepoProp() {
    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [{ fileName: "art.view", nodeId: 7 }],
    });
    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          // repoPath: the clone submit (resolveRemote) requires it on a repo
          // prop; only the read falls back to repositoryName.
          repo={{
            repositoryName: "repo",
            repoPath: "repo",
            serverUrl: "https://server-a",
          }}
        />
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
  }

  async function pickFolders() {
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-tree-exclusion"));
    });
    await act(async () => {
      fireEvent.click(
        screen.getByText("clone.modal.chooseFolders.useTheseFolders")
      );
    });
  }

  async function changeStartFrom(value: string) {
    await blurStartFromWith(value);
    await waitFor(() =>
      expect(screen.getByTestId("pin").textContent).toBe("repo-1@rev-2")
    );
  }

  async function blurStartFromWith(value: string) {
    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.advanced.label"));
    });
    const startFrom = screen.getByLabelText("clone.modal.advanced.startFrom");
    await act(async () => {
      fireEvent.change(startFrom, { target: { value } });
    });
    await act(async () => {
      fireEvent.blur(startFrom);
    });
  }

  // Holds the re-read's revision lookup open so the test can act mid-read.
  function deferredPin() {
    let resolve: (pin: {
      repository: string;
      revision: string;
    }) => void = () => {};
    const promise = new Promise<{ repository: string; revision: string }>(
      (r) => {
        resolve = r;
      }
    );
    return { promise, resolve };
  }

  function currentView() {
    return JSON.parse(screen.getByTestId("view").textContent ?? "null");
  }

  it("keeps chosen folders when Start from changes", async () => {
    await openRepoProp();
    await pickFolders();
    expect(currentView()).toEqual({ kind: "custom", viewRules: ["/frontend"] });

    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-2" },
      "lore/remoteListNamedViews": [],
    });
    await changeStartFrom("main");

    expect(screen.getByTestId("pin").textContent).toBe("repo-1@rev-2");
    expect(currentView()).toEqual({ kind: "custom", viewRules: ["/frontend"] });
  });

  it("re-reads a named view at the new revision with its new node id", async () => {
    await openRepoProp();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-pick-named-view"));
    });

    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-2" },
      "lore/remoteListNamedViews": [{ fileName: "art.view", nodeId: 42 }],
      "lore/remoteReadViewFile": ["/new"],
    });
    await changeStartFrom("main");

    expect(dispatchMock).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "lore/remoteReadViewFile",
        args: expect.objectContaining({ revision: "rev-2", nodeId: 42 }),
      })
    );
    expect(currentView()).toEqual({
      kind: "namedView",
      fileName: "art.view",
      nodeId: 42,
      viewRules: ["/new"],
    });
    expect(screen.getByTestId("notice").textContent).toBe("");
  });

  it("resets to Everything with a notice when the named view is missing at the new revision", async () => {
    await openRepoProp();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-pick-named-view"));
    });

    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-2" },
      "lore/remoteListNamedViews": [],
    });
    await changeStartFrom("main");

    expect(currentView()).toEqual({ kind: "everything" });
    expect(screen.getByTestId("notice").textContent).toBe(
      "clone.modal.repositoryView.namedViewUnavailable"
    );
  });

  it("resets to Everything with a notice naming the file, not Lore's raw error, when re-reading the named view fails", async () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    await openRepoProp();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-pick-named-view"));
    });

    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-2" },
      "lore/remoteListNamedViews": [{ fileName: "art.view", nodeId: 42 }],
      "lore/remoteReadViewFile": new Error("boom"),
    });
    await changeStartFrom("main");

    expect(currentView()).toEqual({ kind: "everything" });
    expect(screen.getByTestId("notice").textContent).toBe(
      "clone.modal.repositoryView.namedViewError"
    );
    expect(tMock).toHaveBeenCalledWith(
      "clone.modal.repositoryView.namedViewError",
      { fileName: "art.view" }
    );
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("still resets to Everything when a different repository is picked", async () => {
    dispatchQueue({
      "lore/repositoryList": [
        { repoPath: "org/repo" },
        { repoPath: "org/other" },
      ],
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });
    await act(async () => {
      render(<CloneRepositoryModalConnected isOpen onClose={() => {}} />);
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("clone.modal.server"), {
        target: { value: "server-a" },
      });
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("clone.modal.repository"), {
        target: { value: "org/repo" },
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
    await pickFolders();
    expect(currentView().kind).toBe("custom");

    await act(async () => {
      fireEvent.change(screen.getByLabelText("clone.modal.repository"), {
        target: { value: "org/other" },
      });
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );

    expect(currentView()).toEqual({ kind: "everything" });
  });

  it("does not clone with a named view's old-revision rules until its re-read resolves", async () => {
    await openRepoProp();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-pick-named-view"));
    });

    const pending = deferredPin();
    dispatchQueue({
      "lore/resolveRemoteRevision": pending.promise,
      "lore/remoteListNamedViews": [{ fileName: "art.view", nodeId: 42 }],
      "lore/remoteReadViewFile": ["/new"],
    });
    await blurStartFromWith("main");

    const submit = () =>
      screen.getByText("clone.modal.submit") as HTMLButtonElement;
    expect(submit().disabled).toBe(true);
    await act(async () => {
      fireEvent.click(submit());
    });
    expect(dispatchMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "lore/repositoryClone" })
    );

    await act(async () => {
      pending.resolve({ repository: "repo-1", revision: "rev-2" });
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
    expect(submit().disabled).toBe(false);
    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.submit"));
    });

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "lore/repositoryClone",
          args: expect.objectContaining({ viewRules: ["/new"] }),
        })
      )
    );
  });

  it("shows no unavailable notice when the view was changed during the re-read", async () => {
    await openRepoProp();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-pick-named-view"));
    });

    const pending = deferredPin();
    dispatchQueue({
      "lore/resolveRemoteRevision": pending.promise,
      "lore/remoteListNamedViews": [],
    });
    await blurStartFromWith("main");
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-load-file"));
    });

    await act(async () => {
      pending.resolve({ repository: "repo-1", revision: "rev-2" });
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );

    expect(currentView()).toEqual({ kind: "custom", viewRules: ["/loaded"] });
    expect(screen.getByTestId("notice").textContent).toBe("");
  });

  it("seeds the folder tree from the chosen folders when Choose folders is reopened", async () => {
    await openRepoProp();
    await pickFolders();

    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });

    expect(
      JSON.parse(screen.getByTestId("initial-selections").textContent ?? "{}")
    ).toEqual({ frontend: false });
    const useTheseFolders = screen.getByText(
      "clone.modal.chooseFolders.useTheseFolders"
    ) as HTMLButtonElement;
    expect(useTheseFolders.disabled).toBe(false);
  });
});

describe("CloneRepositoryModalConnected — choose folders phase", () => {
  async function openToReadyState() {
    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });

    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          repo={{ repositoryName: "repo", serverUrl: "https://server-a" }}
        />
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );
  }

  it("swaps the footer to Use these folders when Choose folders... is picked", async () => {
    await openToReadyState();

    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });

    expect(
      screen.getByText("clone.modal.chooseFolders.useTheseFolders")
    ).toBeTruthy();
    expect(screen.queryByText("clone.modal.submit")).toBeNull();
  });

  it("disables Use these folders until a selection is made", async () => {
    await openToReadyState();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });

    const useTheseFolders = screen.getByText(
      "clone.modal.chooseFolders.useTheseFolders"
    ) as HTMLButtonElement;
    expect(useTheseFolders.disabled).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByText("trigger-tree-selection"));
    });

    expect(useTheseFolders.disabled).toBe(false);
  });

  it("returns to the form phase and restores the submit button after confirming a selection", async () => {
    await openToReadyState();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-tree-selection"));
    });
    await act(async () => {
      fireEvent.click(
        screen.getByText("clone.modal.chooseFolders.useTheseFolders")
      );
    });

    expect(screen.getByText("clone.modal.submit")).toBeTruthy();
    expect(screen.getByTestId("read-status")).toBeTruthy();
  });

  it("returns to the form phase unchanged when Cancel is clicked", async () => {
    await openToReadyState();
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });

    await act(async () => {
      fireEvent.click(screen.getByText("cancel"));
    });

    expect(screen.getByText("clone.modal.submit")).toBeTruthy();
  });
});

describe("CloneRepositoryModalConnected — clone submit forwarding", () => {
  it("forwards the folder selection's viewRules and the Start from revision on Clone", async () => {
    dispatchQueue({
      "lore/resolveRemoteRevision": { repository: "repo-1", revision: "rev-1" },
      "lore/remoteListNamedViews": [],
    });

    await act(async () => {
      render(
        <CloneRepositoryModalConnected
          isOpen
          onClose={() => {}}
          repo={{
            repositoryName: "repo",
            serverUrl: "https://server-a",
            repoPath: "org/repo",
          }}
        />
      );
    });
    await waitFor(() =>
      expect(screen.getByTestId("read-status").textContent).toBe("ready")
    );

    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.advanced.label"));
    });
    await act(async () => {
      fireEvent.change(
        screen.getByLabelText("clone.modal.advanced.startFrom"),
        {
          target: { value: "feature-branch@latest" },
        }
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByText("trigger-choose-folders"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("trigger-tree-selection"));
    });
    await act(async () => {
      fireEvent.click(
        screen.getByText("clone.modal.chooseFolders.useTheseFolders")
      );
    });

    await act(async () => {
      fireEvent.click(screen.getByText("clone.modal.submit"));
    });

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "lore/repositoryClone",
          args: expect.objectContaining({
            revision: "feature-branch@latest",
            viewRules: ["!/frontend"],
          }),
        })
      )
    );
  });
});
