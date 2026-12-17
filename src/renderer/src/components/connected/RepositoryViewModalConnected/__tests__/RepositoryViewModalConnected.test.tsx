// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { clearPendingViewApply } from "@renderer/state/slices/pendingViewApplySlice";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ReactNode } from "react";

vi.mock("react/jsx-runtime", () => import("@emotion/react/jsx-runtime"));
vi.mock(
  "react/jsx-dev-runtime",
  () => import("@emotion/react/jsx-dev-runtime")
);

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));

// Debounce would otherwise delay the checks effect past the test's own
// timeout; the delay itself is radash's concern, not this component's. The
// stub still carries a real, spy-able `.cancel` so tests can assert the
// component cancels the right instance on close / unmount / deps-change.
const debounceCancelMocks: Array<ReturnType<typeof vi.fn>> = [];
vi.mock("radash", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  debounce: (_opts: unknown, fn: (...args: unknown[]) => unknown) => {
    const cancel = vi.fn();
    debounceCancelMocks.push(cancel);
    const debounced = (...args: unknown[]) => fn(...args);
    debounced.cancel = cancel;
    return debounced;
  },
}));

// Every `value` the Select mock rendered with (see mock below).
const selectValueCalls: Array<
  { value: string; label: string } | null | undefined
> = [];
// Every `isDismissable` the Modal mock rendered with (see mock below).
const modalIsDismissableCalls: Array<boolean | undefined> = [];
vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EDSProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Modal: ({
    children,
    isDismissable,
  }: {
    children: ReactNode;
    isDismissable?: boolean;
  }) => {
    modalIsDismissableCalls.push(isDismissable);
    return <div>{children}</div>;
  },
  ModalHeader: ({ eyebrow }: { eyebrow: ReactNode }) => <div>{eyebrow}</div>,
  ModalContent: ({ children }: { children: ReactNode }) => <>{children}</>,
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
  // A real controlled textarea, not a stub — the custom/unrepresentable-rules
  // tests below need handleTextBlur to actually run.
  TextField: ({
    value,
    onChange,
    disabled,
    inputProps,
  }: {
    value?: string;
    onChange?: (value: string) => void;
    disabled?: boolean;
    inputProps?: { onBlur?: () => void; "aria-label"?: string };
  }) => (
    <textarea
      aria-label={inputProps?.["aria-label"]}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange?.(e.target.value)}
      onBlur={inputProps?.onBlur}
    />
  ),
  // Tracks value to assert the real Select never gets a bare `undefined`
  // (freezes it uncontrolled on remount) — only a matching option or `null`.
  Select: ({
    label,
    placeholder,
    options,
    value,
    onChange,
    disabled,
  }: {
    label?: string;
    placeholder?: string;
    options: { value: string; label: string; disabled?: boolean }[];
    value?: { value: string; label: string } | null;
    onChange?: (opt: { value: string }) => void;
    disabled?: boolean;
  }) => {
    selectValueCalls.push(value);
    // Real options can include one with value "" (the disabled "Custom"
    // entry); skip the static placeholder then to avoid a duplicate "".
    const hasEmptyOption = options.some((o) => o.value === "");
    return (
      <select
        aria-label={typeof label === "string" ? label : undefined}
        value={value?.value ?? ""}
        disabled={disabled}
        onChange={(e) => onChange?.({ value: e.target.value })}
      >
        {!hasEmptyOption && <option value="">{placeholder}</option>}
        {options.map((o) => (
          <option key={o.value} value={o.value} disabled={o.disabled}>
            {o.label}
          </option>
        ))}
      </select>
    );
  },
}));

vi.mock("@renderer/components/ViewFilterTree", () => ({
  ViewFilterTree: ({
    onSelectionChange,
    readOnly,
    initialSelections,
  }: {
    onSelectionChange?: (selections: Record<string, boolean>) => void;
    readOnly?: boolean;
    initialSelections?: Record<string, boolean>;
  }) => (
    <>
      <output aria-label="tree-initial-selections">
        {JSON.stringify(initialSelections)}
      </output>
      <button
        disabled={readOnly}
        onClick={() => onSelectionChange?.({ Engine: false })}
      >
        fake-tree-toggle-engine
      </button>
      {/* A second, distinct selection — for tests simulating a second edit
          before the first one's checks have resolved. */}
      <button
        disabled={readOnly}
        onClick={() => onSelectionChange?.({ Content: false })}
      >
        fake-tree-toggle-content
      </button>
      {/* Root excluded, Content re-included — the "**" + "!/Content" shape
          a scanEverything local-changes scan must not block on. */}
      <button
        disabled={readOnly}
        onClick={() => onSelectionChange?.({ "": false, Content: true })}
      >
        fake-tree-toggle-root-reinclude-content
      </button>
      {/* Two newly dropped top-level folders, for the already-out-of-view
          filtering tests below. */}
      <button
        disabled={readOnly}
        onClick={() =>
          onSelectionChange?.({ AlreadyGone: false, NewDrop: false })
        }
      >
        fake-tree-toggle-two-folders
      </button>
    </>
  ),
}));

const dispatchMock = vi.fn();

// A reactive snapshot, not frozen: the guard only grants once its claim
// is reflected back, so a static ownerId would never grant.
let mockOwnerId: string | null = null;
const ownerIdListeners = new Set<() => void>();
const subscribeOwnerId = (listener: () => void) => {
  ownerIdListeners.add(listener);
  return () => ownerIdListeners.delete(listener);
};
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (s: unknown) => unknown) =>
    selector({
      repositoryViewModal: {
        ownerId: useSyncExternalStore(subscribeOwnerId, () => mockOwnerId),
      },
    } as never),
}));

const selectorValues: Record<string, unknown> = {};
vi.mock("@renderer/state/selectors/lastLoadedRepositorySelector", () => {
  const tag = (key: string) =>
    Object.assign((_state: unknown) => selectorValues[key], { _key: key });
  return {
    lastLoadedRepositoryActiveViewRulesSelector: tag("activeViewRules"),
    lastLoadedRepositoryIdSelector: tag("repositoryId"),
    lastLoadedRepositoryIsLocalOnlySelector: tag("isLocalOnly"),
    lastLoadedRepositoryOutOfViewPathsSelector: tag("outOfViewPaths"),
    lastLoadedRepositoryRepositoryPathSelector: tag("repositoryPath"),
    lastLoadedRepositoryRevisionLocalSelector: tag("revision"),
    lastLoadedRepositoryServerUrlSelector: tag("serverUrl"),
    repositoryNameSelector: tag("repositoryName"),
  };
});
vi.mock("@renderer/state/selectors/repositoryViewSelector", () => ({
  repositoryViewSelector: () => selectorValues.sessionView,
}));
vi.mock("@renderer/state/selectors/pendingViewApplySelector", () => ({
  pendingViewApplyForCurrentRepositorySelector: () =>
    selectorValues.pendingApply,
}));

const listFilesUnwrap = vi.fn();

const checkLocalChangesUnwrap = vi.fn();
const dryRunUnwrap = vi.fn();
const dryRunAbort = vi.fn();
const applyUnwrap = vi.fn();

vi.mock("@renderer/state/actions/loreRepositoryViewListFiles", () => ({
  loreRepositoryViewListFiles: (args: unknown) => ({
    type: "listFiles",
    args,
    unwrap: listFilesUnwrap,
  }),
}));
const checkLocalChangesAbort = vi.fn();
// Tests give the changes as a bare array; the thunk resolves to a result object.
vi.mock("@renderer/state/actions/loreRepositoryViewCheckLocalChanges", () => ({
  loreRepositoryViewCheckLocalChanges: (args: unknown) => ({
    type: "checkLocalChanges",
    args,
    abort: checkLocalChangesAbort,
    unwrap: () =>
      Promise.resolve(checkLocalChangesUnwrap()).then((result: unknown) =>
        Array.isArray(result)
          ? { changes: result, tooLargeToCheck: false }
          : result
      ),
  }),
}));
vi.mock("@renderer/state/actions/loreRepositoryViewDryRun", () => ({
  loreRepositoryViewDryRun: (args: unknown) => ({
    type: "dryRun",
    args,
    abort: dryRunAbort,
    unwrap: dryRunUnwrap,
  }),
}));
const readNamedFileUnwrap = vi.fn();
vi.mock("@renderer/state/actions/loreRepositoryViewReadNamedFile", () => ({
  loreRepositoryViewReadNamedFile: (args: unknown) => ({
    type: "readNamedFile",
    args,
    unwrap: readNamedFileUnwrap,
  }),
}));
vi.mock("@renderer/state/actions/applyRepositoryView", () => ({
  applyRepositoryView: (args: unknown) => ({
    type: "apply",
    args,
    unwrap: applyUnwrap,
  }),
}));

// Still returns the action (so `.unwrap()` elsewhere keeps working), but
// also applies claim/release as a side effect.
function applyDispatchedAction(action: unknown) {
  const { type, payload } = action as { type?: string; payload?: unknown };
  if (type === "repositoryViewModal/claimRepositoryViewModal") {
    if (mockOwnerId === null) {
      mockOwnerId = payload as string;
      ownerIdListeners.forEach((listener) => listener());
    }
  } else if (type === "repositoryViewModal/releaseRepositoryViewModal") {
    if (mockOwnerId === payload) {
      mockOwnerId = null;
      ownerIdListeners.forEach((listener) => listener());
    }
  }
  return action;
}
dispatchMock.mockImplementation(applyDispatchedAction);

const { RepositoryViewModalConnected } =
  await import("../RepositoryViewModalConnected");

const onClose = vi.fn();

function expectWrappingStyles(element: HTMLElement) {
  const classNames = element.className.split(" ");
  const rules = Array.from(document.styleSheets)
    .flatMap((sheet) => Array.from(sheet.cssRules))
    .filter((rule) =>
      classNames.some((name) => rule.cssText.includes(`.${name}`))
    )
    .map((rule) => rule.cssText.replace(/\s/g, ""))
    .join("");
  expect(rules).toMatch(/overflow-wrap:anywhere/);
  const style = window.getComputedStyle(element);
  expect(style.whiteSpace).toBe("normal");
  expect(style.minWidth).toBe("0");
}

function renderModal(
  props: {
    requestedViewFile?: string;
    requestedByPluginId?: string;
  } = {}
) {
  return render(
    <RepositoryViewModalConnected isOpen onClose={onClose} {...props} />
  );
}

beforeEach(() => {
  dispatchMock.mockClear();
  dispatchMock.mockImplementation(applyDispatchedAction);
  mockOwnerId = null;
  debounceCancelMocks.length = 0;
  selectValueCalls.length = 0;
  modalIsDismissableCalls.length = 0;
  onClose.mockReset();
  listFilesUnwrap.mockReset().mockResolvedValue([]);
  checkLocalChangesUnwrap.mockReset().mockResolvedValue([]);
  checkLocalChangesAbort.mockReset();
  dryRunAbort.mockReset();
  dryRunUnwrap.mockReset().mockResolvedValue({
    addFileCount: 0,
    addByteCount: 0,
    removeFileCount: 0,
  });
  applyUnwrap.mockReset().mockResolvedValue(undefined);
  readNamedFileUnwrap.mockReset().mockResolvedValue("");

  selectorValues.repositoryId = "repo-1";
  selectorValues.repositoryName = "fortnite";
  selectorValues.repositoryPath = "/repos/fortnite";
  selectorValues.revision = "rev-1";
  selectorValues.outOfViewPaths = [];
  selectorValues.sessionView = undefined;
  selectorValues.isLocalOnly = false;
  selectorValues.activeViewRules = undefined;
  selectorValues.serverUrl = null;
  selectorValues.pendingApply = null;
});

describe("RepositoryViewModalConnected", () => {
  it("shows 'no changes yet' and a disabled Apply when nothing has changed from Everything", async () => {
    await act(async () => {
      renderModal();
    });

    expect(screen.getByText("repositoryView.footer.noChanges")).toBeTruthy();
    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
  });

  it("subtitle describes the current view as Everything when nothing is excluded", async () => {
    await act(async () => {
      renderModal();
    });

    expect(screen.getByText("repositoryView.subtitle.whole")).toBeTruthy();
  });

  it("subtitle describes the current view as custom when reconstructed from outOfViewPaths", async () => {
    selectorValues.outOfViewPaths = ["Engine"];

    await act(async () => {
      renderModal();
    });

    expect(screen.getByText("repositoryView.subtitle.custom")).toBeTruthy();
  });

  it("subtitle names the active named view from the session-remembered state", async () => {
    selectorValues.sessionView = {
      kind: "named",
      name: "gameplay-weapons.view",
      rules: ["/Engine", "!/Engine/Plugins"],
    };

    await act(async () => {
      renderModal();
    });

    expect(
      screen.getByText(
        'repositoryView.subtitle.named:{"name":"gameplay-weapons.view"}'
      )
    ).toBeTruthy();
  });

  it("ticking a folder runs the checks, shows the dry-run summary, and enables Apply", async () => {
    dryRunUnwrap.mockResolvedValue({
      addFileCount: 2,
      addByteCount: 2048,
      removeFileCount: 1,
    });

    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalled();
    });

    expect(screen.getByText(/repositoryView\.footer\.addsFiles/)).toBeTruthy();
    expect(
      screen.getByText(/repositoryView\.footer\.removesFiles/)
    ).toBeTruthy();
    expect(screen.getByText("repositoryView.footer.dryRunNote")).toBeTruthy();

    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);
  });

  it("warns without blocking Apply when the repository is too large to check for local changes", async () => {
    checkLocalChangesUnwrap.mockResolvedValue({
      changes: [],
      tooLargeToCheck: true,
    });

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalled();
    });

    expect(
      screen.getByText("repositoryView.footer.localChangesTooLarge")
    ).toBeTruthy();
    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);
  });

  it("aborts a pending local-changes scan when a newer check starts", async () => {
    checkLocalChangesUnwrap.mockImplementationOnce(() => new Promise(() => {}));

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(checkLocalChangesUnwrap).toHaveBeenCalledTimes(1);
    });
    expect(checkLocalChangesAbort).not.toHaveBeenCalled();

    // Unticking and re-ticking starts a newer check while the first is pending.
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(checkLocalChangesUnwrap.mock.calls.length).toBeGreaterThanOrEqual(
        2
      );
    });
    expect(checkLocalChangesAbort).toHaveBeenCalled();
  });

  it("aborts a pending local-changes scan when the dialog closes while staying mounted", async () => {
    checkLocalChangesUnwrap.mockImplementationOnce(() => new Promise(() => {}));

    const { rerender } = render(
      <RepositoryViewModalConnected isOpen onClose={onClose} />
    );
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(checkLocalChangesUnwrap).toHaveBeenCalledTimes(1);
    });
    expect(checkLocalChangesAbort).not.toHaveBeenCalled();

    await act(async () => {
      rerender(
        <RepositoryViewModalConnected isOpen={false} onClose={onClose} />
      );
    });

    expect(checkLocalChangesAbort).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending dry run when a newer check replaces it", async () => {
    // Every check hangs, so only the supersession, not a settled check's
    // cleanup, can abort the first one.
    dryRunUnwrap.mockImplementation(() => new Promise(() => {}));

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalledTimes(1);
    });
    expect(dryRunAbort).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(dryRunAbort).toHaveBeenCalled();
  });

  it("cancels a pending dry run when the dialog closes while staying mounted", async () => {
    dryRunUnwrap.mockImplementationOnce(() => new Promise(() => {}));

    const { rerender } = render(
      <RepositoryViewModalConnected isOpen onClose={onClose} />
    );
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalledTimes(1);
    });
    expect(dryRunAbort).not.toHaveBeenCalled();

    await act(async () => {
      rerender(
        <RepositoryViewModalConnected isOpen={false} onClose={onClose} />
      );
    });

    expect(dryRunAbort).toHaveBeenCalledTimes(1);
  });

  it("shows the running count of changes the dry run has found while checking", async () => {
    dryRunUnwrap.mockImplementationOnce(() => new Promise(() => {}));

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText("repositoryView.footer.checking")).toBeTruthy();

    const dryRunCall = dispatchMock.mock.calls.find(
      ([action]) => (action as { type?: string })?.type === "dryRun"
    );
    const { onChangesFound } = (
      dryRunCall![0] as { args: { onChangesFound: (count: number) => void } }
    ).args;
    await act(async () => {
      onChangesFound(1240);
    });

    expect(
      screen.getByText('repositoryView.footer.checkingFound:{"count":1240}')
    ).toBeTruthy();
  });

  it("aborts a pending local-changes scan when the rules return to the starting view", async () => {
    checkLocalChangesUnwrap.mockImplementationOnce(() => new Promise(() => {}));

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(checkLocalChangesUnwrap).toHaveBeenCalledTimes(1);
    });
    expect(checkLocalChangesAbort).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.change(screen.getByLabelText("repositoryView.right.title"), {
        target: { value: "__everything__" },
      });
    });

    expect(checkLocalChangesAbort).toHaveBeenCalledTimes(1);
    expect(checkLocalChangesUnwrap).toHaveBeenCalledTimes(1);
  });

  it("aborts a still-pending local-changes scan when the dry run fails", async () => {
    checkLocalChangesUnwrap.mockImplementationOnce(() => new Promise(() => {}));
    dryRunUnwrap.mockRejectedValueOnce(new Error("dry run failed"));

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    await waitFor(() => {
      expect(checkLocalChangesAbort).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores an older check's result when it resolves after a newer one, instead of overwriting it", async () => {
    let resolveFirstDryRun: ((value: unknown) => void) | undefined;
    const firstDryRunPromise = new Promise((resolve) => {
      resolveFirstDryRun = resolve;
    });

    let dryRunCallCount = 0;
    dryRunUnwrap.mockImplementation(() => {
      dryRunCallCount += 1;
      // The first call (older edit) stays pending until resolved by hand,
      // below. The second (newer edit) resolves right away.
      return dryRunCallCount === 1
        ? firstDryRunPromise
        : Promise.resolve({
            addFileCount: 222,
            addByteCount: 2048,
            removeFileCount: 2,
          });
    });

    await act(async () => {
      renderModal();
    });

    // First edit: starts a check whose dry-run result is held back.
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    // Second edit, before the first check resolves: starts a newer check
    // whose dry-run result resolves immediately.
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-content"));
    });

    await waitFor(() => {
      expect(screen.getByText(/"count":222/)).toBeTruthy();
    });

    // The older (first) check finally resolves. Its result must not
    // clobber the newer one already showing.
    await act(async () => {
      resolveFirstDryRun?.({
        addFileCount: 111,
        addByteCount: 1024,
        removeFileCount: 1,
      });
    });

    expect(screen.getByText(/"count":222/)).toBeTruthy();
    expect(screen.queryByText(/"count":111/)).toBeNull();
  });

  it("passes offline through to the dry-run check on a local-only repo, so it doesn't hang dialing the placeholder remote", async () => {
    selectorValues.isLocalOnly = true;

    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalled();
    });

    const dryRunCall = dispatchMock.mock.calls.find(
      ([action]: [{ type?: string }]) => action.type === "dryRun"
    )?.[0] as { args: { offline?: boolean } };
    expect(dryRunCall.args.offline).toBe(true);
  });

  it("uses the no-files wording, not a zero count, when a side of the dry run is empty", async () => {
    dryRunUnwrap.mockResolvedValue({
      addFileCount: 0,
      addByteCount: 0,
      removeFileCount: 1,
    });

    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalled();
    });

    expect(screen.getByText("repositoryView.footer.addsNoFiles")).toBeTruthy();
    expect(
      screen.getByText(/repositoryView\.footer\.removesFiles/)
    ).toBeTruthy();

    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(applyButton);
    });

    expect(applyUnwrap).toHaveBeenCalled();
    const applyCall = dispatchMock.mock.calls.find(
      ([action]: [{ type?: string }]) => action.type === "apply"
    )?.[0] as { args: { view: { rules: string[] } } };
    expect(applyCall.args.view.rules).toEqual(["/Engine"]);
    expect(onClose).toHaveBeenCalled();
  });

  it("blocks Apply and shows the local-changes list when the pre-apply check finds one", async () => {
    checkLocalChangesUnwrap.mockResolvedValue([
      { path: "Engine/new-untracked.txt", action: 1 },
    ]);

    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    await waitFor(() => {
      expect(
        screen.getByText("repositoryView.footer.localChangesTitle")
      ).toBeTruthy();
    });
    expectWrappingStyles(screen.getByText("Engine/new-untracked.txt"));

    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
  });

  it("blocks outside-click dismiss while there are unapplied changes, but allows it with none", async () => {
    await act(async () => {
      renderModal();
    });
    expect(modalIsDismissableCalls.at(-1)).toBe(true);

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    expect(modalIsDismissableCalls.at(-1)).toBe(false);
  });

  it("calls onClose on Cancel without applying anything", async () => {
    await act(async () => {
      renderModal();
    });

    fireEvent.click(screen.getByText("cancel"));

    expect(onClose).toHaveBeenCalled();
    expect(applyUnwrap).not.toHaveBeenCalled();
  });

  it("cancels the pending debounced check on Cancel, so a stale check can't fire after close", async () => {
    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    fireEvent.click(screen.getByText("cancel"));

    const latestCancel = debounceCancelMocks[debounceCancelMocks.length - 1];
    expect(latestCancel).toHaveBeenCalled();
  });

  it("does not block Apply on a local change in a folder a scanEverything view re-includes, but still blocks on one elsewhere", async () => {
    checkLocalChangesUnwrap.mockResolvedValue([
      { path: "Content/kept.txt", action: 1 },
      { path: "Other/dropped.txt", action: 1 },
    ]);

    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(
        screen.getByText("fake-tree-toggle-root-reinclude-content")
      );
    });

    await waitFor(() => {
      expect(
        screen.getByText("repositoryView.footer.localChangesTitle")
      ).toBeTruthy();
    });
    // Content stays in view under this candidate (root excluded, Content
    // re-included) — a change there must not show up as blocking.
    expect(screen.queryByText("Content/kept.txt")).toBeNull();
    expect(screen.getByText("Other/dropped.txt")).toBeTruthy();

    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);

    const checkCall = dispatchMock.mock.calls.find(
      ([action]: [{ type?: string }]) => action.type === "checkLocalChanges"
    )?.[0] as {
      args: { droppedFolders: string[]; scanEverything?: boolean };
    };
    expect(checkCall.args.scanEverything).toBe(true);
  });

  it("excludes a folder already dropped by the baseline view from the local-changes scan, so it never hits the 'invalid path' case", async () => {
    selectorValues.outOfViewPaths = ["AlreadyGone"];

    await act(async () => {
      renderModal();
    });

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-two-folders"));
    });

    await waitFor(() => {
      expect(checkLocalChangesUnwrap).toHaveBeenCalled();
    });

    const checkCall = dispatchMock.mock.calls.find(
      ([action]: [{ type?: string }]) => action.type === "checkLocalChanges"
    )?.[0] as { args: { droppedFolders: string[] } };
    expect(checkCall.args.droppedFolders).toEqual(["NewDrop"]);
  });

  describe("seeded from the repository's view file", () => {
    const initialSelections = () =>
      JSON.parse(
        screen.getByLabelText("tree-initial-selections").textContent || "null"
      );

    it("unticks a folder the view excludes even with nothing of it on disk", async () => {
      selectorValues.activeViewRules = ["/Audio"];
      selectorValues.outOfViewPaths = [];

      await act(async () => {
        renderModal();
      });

      expect(initialSelections()).toEqual({ Audio: false });
      expect(screen.getByText("repositoryView.subtitle.custom")).toBeTruthy();
      expect(screen.getByText("repositoryView.footer.noChanges")).toBeTruthy();
    });

    it("names the view from the saved record when its rules match the view file", async () => {
      selectorValues.activeViewRules = ["/Engine"];
      selectorValues.sessionView = {
        kind: "named",
        name: "art.view",
        rules: ["/Engine"],
      };

      await act(async () => {
        renderModal();
      });

      expect(initialSelections()).toEqual({ Engine: false });
      expect(
        screen.getByText('repositoryView.subtitle.named:{"name":"art.view"}')
      ).toBeTruthy();
    });

    // The view changed outside the app (e.g. a CLI sync) since the record
    // was saved.
    it("starts from the view file's rules, without the name, when the saved record is stale", async () => {
      selectorValues.activeViewRules = ["/Audio"];
      selectorValues.sessionView = {
        kind: "named",
        name: "art.view",
        rules: ["/Engine"],
      };

      await act(async () => {
        renderModal();
      });

      expect(initialSelections()).toEqual({ Audio: false });
      expect(screen.getByText("repositoryView.subtitle.custom")).toBeTruthy();
      expect(screen.queryByText(/repositoryView\.subtitle\.named/)).toBeNull();
      expect(
        (
          screen.getByLabelText(
            "repositoryView.right.title"
          ) as HTMLSelectElement
        ).value
      ).not.toBe("named:art.view");
      expect(screen.getByText("repositoryView.footer.noChanges")).toBeTruthy();
    });

    it("describes the view as Everything when the file excludes nothing", async () => {
      selectorValues.activeViewRules = ["# no exclusions"];

      await act(async () => {
        renderModal();
      });

      expect(screen.getByText("repositoryView.subtitle.whole")).toBeTruthy();
      expect(screen.getByText("repositoryView.footer.noChanges")).toBeTruthy();
      expect(
        (
          screen.getByLabelText(
            "repositoryView.right.title"
          ) as HTMLSelectElement
        ).value
      ).toBe("__everything__");
    });

    it("keeps a folder the view already excludes out of the local-changes scan, with nothing of it on disk", async () => {
      selectorValues.activeViewRules = ["/AlreadyGone"];
      selectorValues.outOfViewPaths = [];

      await act(async () => {
        renderModal();
      });
      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-two-folders"));
      });
      await waitFor(() => {
        expect(checkLocalChangesUnwrap).toHaveBeenCalled();
      });

      const checkCall = dispatchMock.mock.calls.find(
        ([action]: [{ type?: string }]) => action.type === "checkLocalChanges"
      )?.[0] as { args: { droppedFolders: string[] } };
      expect(checkCall.args.droppedFolders).toEqual(["NewDrop"]);
    });

    // Every shape below must open as "no changes": anything else would offer
    // an Apply that changes nothing.
    it.each([
      ["in the form this app hands Lore", ["**", "!/Code", "!/Docs"]],
      [
        "hand-written for the CLI, with comments, blank lines and stray whitespace",
        ["# Art team", "", "  /Audio  ", "/Engine\r", "!/Engine/Plugins"],
      ],
      ["using syntax the tree can't show", ["/**", "!/Art/", "!/Audio/*.wav"]],
    ])("reports no changes on open for a view file %s", async (_, rules) => {
      selectorValues.activeViewRules = rules;

      await act(async () => {
        renderModal();
      });

      expect(screen.getByText("repositoryView.footer.noChanges")).toBeTruthy();
      expect(
        (screen.getByText("repositoryView.footer.apply") as HTMLButtonElement)
          .disabled
      ).toBe(true);
      expect(dryRunUnwrap).not.toHaveBeenCalled();
    });
  });

  it("scans everything and doesn't filter results for custom/unrepresentable free-text rules", async () => {
    checkLocalChangesUnwrap.mockResolvedValue([
      { path: "Content/looks-retained.txt", action: 1 },
    ]);

    await act(async () => {
      renderModal();
    });

    const textarea = screen.getByLabelText("repositoryView.right.textLabel");
    fireEvent.change(textarea, { target: { value: "/Content/*" } });
    await act(async () => {
      fireEvent.blur(textarea);
    });

    await waitFor(() => {
      expect(checkLocalChangesUnwrap).toHaveBeenCalled();
    });

    const checkCall = dispatchMock.mock.calls.find(
      ([action]: [{ type?: string }]) => action.type === "checkLocalChanges"
    )?.[0] as {
      args: { droppedFolders: string[]; scanEverything?: boolean };
    };
    // A glob is not a literal folder path getDroppedFolders can parse —
    // scan conservatively instead of treating "Content/*" as "/Content".
    expect(checkCall.args.droppedFolders).toEqual([]);
    expect(checkCall.args.scanEverything).toBe(true);

    // No selections map exists for unrepresentable rules, so nothing is
    // filtered back out — the reported change still blocks Apply.
    await waitFor(() => {
      expect(
        screen.getByText("repositoryView.footer.localChangesTitle")
      ).toBeTruthy();
    });
    expect(screen.getByText("Content/looks-retained.txt")).toBeTruthy();
  });

  // Lore's handling of a reserved pattern character (e.g. `*`) in a typed
  // rule is unverified — the apply can go through and do nothing, with no
  // error. Flag it instead of silently accepting it.
  describe("unsafe pattern characters in free text", () => {
    it("shows an error and disables Apply for a typed rule with a reserved character", async () => {
      await act(async () => {
        renderModal();
      });

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      fireEvent.change(textarea, { target: { value: "/Tools/*" } });
      await act(async () => {
        fireEvent.blur(textarea);
      });

      expect(
        screen.getByText(/repositoryView\.right\.unsafePattern/)
      ).toBeTruthy();
      const applyButton = screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
      expect(applyButton.disabled).toBe(true);
    });

    it("quotes the offending line, not the whole text", async () => {
      await act(async () => {
        renderModal();
      });

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      fireEvent.change(textarea, {
        target: { value: "/Engine\n/Tools/*" },
      });
      await act(async () => {
        fireEvent.blur(textarea);
      });

      expect(
        screen.getByText(
          'repositoryView.right.unsafePattern:{"line":"/Tools/*"}'
        )
      ).toBeTruthy();
    });

    it("applies wrapping styles to the warning for a long path", async () => {
      await act(async () => {
        renderModal();
      });
      const longPath = `/${"VeryLongFolderName".repeat(12)}/Tools/*`;

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      fireEvent.change(textarea, { target: { value: longPath } });
      await act(async () => {
        fireEvent.blur(textarea);
      });

      const warning = screen.getByText(/repositoryView\.right\.unsafePattern/);
      expect(warning.textContent).toContain(longPath);
      expectWrappingStyles(warning);
    });

    it("clears the error once the unsafe line is edited away", async () => {
      await act(async () => {
        renderModal();
      });

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      fireEvent.change(textarea, { target: { value: "/Tools/*" } });
      await act(async () => {
        fireEvent.blur(textarea);
      });
      expect(
        screen.getByText(/repositoryView\.right\.unsafePattern/)
      ).toBeTruthy();

      fireEvent.change(textarea, { target: { value: "/Tools" } });
      await act(async () => {
        fireEvent.blur(textarea);
      });

      expect(
        screen.queryByText(/repositoryView\.right\.unsafePattern/)
      ).toBeNull();
    });

    it("does not flag a legitimately unrepresentable rule without a reserved character", async () => {
      await act(async () => {
        renderModal();
      });

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      // Name-only re-inclusion: untree-representable, but not unsafe.
      fireEvent.change(textarea, {
        target: { value: "/Content\n!Content/Characters" },
      });
      await act(async () => {
        fireEvent.blur(textarea);
      });

      expect(
        screen.queryByText(/repositoryView\.right\.unsafePattern/)
      ).toBeNull();
    });
  });

  it("seeds the tree read-only with a 'Custom view: n rules' notice when the session view is unrepresentable", async () => {
    selectorValues.sessionView = {
      kind: "custom",
      name: null,
      rules: ["!Content/Characters"], // name-only re-inclusion: not tree-representable
    };

    await act(async () => {
      renderModal();
    });

    expect(
      screen.getByText('repositoryView.left.customNotice:{"count":1}')
    ).toBeTruthy();
    const treeToggle = screen.getByText(
      "fake-tree-toggle-engine"
    ) as HTMLButtonElement;
    expect(treeToggle.disabled).toBe(true);
  });

  it("disables Apply while a newly selected named view is still loading, even if the prior edit already passed its checks", async () => {
    listFilesUnwrap.mockResolvedValue(["frontend.view"]);
    let resolveRead: ((content: string) => void) | undefined;
    readNamedFileUnwrap.mockImplementation(
      () => new Promise((resolve) => (resolveRead = resolve))
    );

    await act(async () => {
      renderModal();
    });

    // An edit whose checks have already resolved clean: Apply would be
    // enabled on canApply's other conditions alone.
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalled();
    });
    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);

    const select = screen.getByLabelText("repositoryView.right.title");
    await act(async () => {
      fireEvent.change(select, { target: { value: "named:frontend.view" } });
    });

    // The read is still in flight: Apply must not fire against the old
    // edit's rules under the newly selected file's name.
    expect(applyButton.disabled).toBe(true);

    await act(async () => {
      resolveRead?.("/Content\n");
    });

    expect(applyButton.disabled).toBe(false);
    expect((select as HTMLSelectElement).value).toBe("named:frontend.view");
  });

  it("does not commit the named selection when the read fails, leaving the prior rules and source intact", async () => {
    listFilesUnwrap.mockResolvedValue(["frontend.view"]);
    readNamedFileUnwrap.mockRejectedValue(new Error("boom"));

    await act(async () => {
      renderModal();
    });

    // An edit that moves selectedSourceValue off Everything, so a stray
    // fallback to it would be visible as a wrong, not just unchanged, value.
    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    await waitFor(() => {
      expect(dryRunUnwrap).toHaveBeenCalled();
    });

    const select = screen.getByLabelText(
      "repositoryView.right.title"
    ) as HTMLSelectElement;
    await act(async () => {
      fireEvent.change(select, { target: { value: "named:frontend.view" } });
    });

    expect(
      screen.getByText(
        'repositoryView.right.namedFileError:{"fileName":"frontend.view"}'
      )
    ).toBeTruthy();
    // Never committed to the failed file: still the placeholder, the same
    // as before the attempted selection.
    expect(select.value).toBe("");
    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);
  });

  it("names the file that failed to read without showing Lore's raw error", async () => {
    listFilesUnwrap.mockResolvedValue(["art.view"]);
    const trace =
      "Address not found\n   0: lorecore::storage::get\n             at ./src/storage/get.rs:212:9";
    readNamedFileUnwrap.mockRejectedValue(new Error(trace));
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("repositoryView.right.title"), {
        target: { value: "named:art.view" },
      });
    });

    expect(
      screen.getByText(
        'repositoryView.right.namedFileError:{"fileName":"art.view"}'
      )
    ).toBeTruthy();
    expect(screen.queryByText(/storage::get/)).toBeNull();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("says the named views couldn't be listed without showing Lore's raw error", async () => {
    listFilesUnwrap.mockRejectedValue(
      new Error("Address not found\n   0: lorecore::storage::get")
    );
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});

    await act(async () => {
      renderModal();
    });

    expect(
      screen.getByText("repositoryView.right.namedFilesError")
    ).toBeTruthy();
    expect(screen.queryByText(/storage::get/)).toBeNull();
    expect(consoleError).toHaveBeenCalled();
    consoleError.mockRestore();
  });

  it("lists and reads named views through the repository's remote", async () => {
    selectorValues.serverUrl = "lores://lore.example.com";
    listFilesUnwrap.mockResolvedValue(["art.view"]);
    readNamedFileUnwrap.mockResolvedValue("/Art\n");

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("repositoryView.right.title"), {
        target: { value: "named:art.view" },
      });
    });

    const argsOf = (type: string) =>
      (
        dispatchMock.mock.calls.find(
          ([action]: [{ type?: string }]) => action.type === type
        )?.[0] as { args: { remoteUrl?: string } }
      ).args;
    expect(argsOf("listFiles").remoteUrl).toBe("lores://lore.example.com");
    expect(argsOf("readNamedFile").remoteUrl).toBe("lores://lore.example.com");
  });

  it("never binds named-view reads to a local-only repository's placeholder remote", async () => {
    selectorValues.isLocalOnly = true;
    selectorValues.serverUrl = "lores://localhost";
    listFilesUnwrap.mockResolvedValue(["art.view"]);
    readNamedFileUnwrap.mockResolvedValue("/Art\n");

    await act(async () => {
      renderModal();
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText("repositoryView.right.title"), {
        target: { value: "named:art.view" },
      });
    });

    const argsOf = (type: string) =>
      (
        dispatchMock.mock.calls.find(
          ([action]: [{ type?: string }]) => action.type === type
        )?.[0] as { args: { remoteUrl?: string } }
      ).args;
    expect(argsOf("listFiles").remoteUrl).toBeUndefined();
    expect(argsOf("readNamedFile").remoteUrl).toBeUndefined();
  });

  it("does not let a canceled named-view load overwrite a later reopened session", async () => {
    listFilesUnwrap.mockResolvedValue(["frontend.view"]);
    let resolveRead: ((content: string) => void) | undefined;
    readNamedFileUnwrap.mockImplementation(
      () => new Promise((resolve) => (resolveRead = resolve))
    );

    const { rerender } = render(
      <RepositoryViewModalConnected isOpen onClose={onClose} />
    );
    await act(async () => {});

    const select = screen.getByLabelText("repositoryView.right.title");
    await act(async () => {
      fireEvent.change(select, { target: { value: "named:frontend.view" } });
    });

    // Close while the read is still in flight, then reopen — the modal
    // stays mounted (isOpen just flips), same as the real parent.
    fireEvent.click(screen.getByText("cancel"));
    expect(onClose).toHaveBeenCalled();
    await act(async () => {
      rerender(
        <RepositoryViewModalConnected isOpen={false} onClose={onClose} />
      );
    });
    await act(async () => {
      rerender(<RepositoryViewModalConnected isOpen onClose={onClose} />);
    });

    // The canceled read finally resolves — must not clobber the fresh,
    // reopened session's baseline state.
    await act(async () => {
      resolveRead?.("/Content\n");
    });

    const textarea = screen.getByLabelText(
      "repositoryView.right.textLabel"
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("");
    const selectAfterReopen = screen.getByLabelText(
      "repositoryView.right.title"
    ) as HTMLSelectElement;
    expect(selectAfterReopen.value).not.toBe("named:frontend.view");
  });

  it("never passes a bare undefined to the source Select, only a matching option or null", async () => {
    await act(async () => {
      renderModal();
    });
    expect(selectValueCalls.at(-1)?.label).toBe(
      "repositoryView.right.everything"
    );

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });
    expect(selectValueCalls.at(-1)?.label).toBe("repositoryView.right.custom");

    expect(selectValueCalls).not.toContain(undefined);
  });

  it("shows a disabled Custom entry once a tree edit matches no listed option", async () => {
    await act(async () => {
      renderModal();
    });
    expect(screen.queryByText("repositoryView.right.custom")).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
    });

    const customOption = screen.getByText(
      "repositoryView.right.custom"
    ) as HTMLOptionElement;
    expect(customOption.disabled).toBe(true);
  });

  it("shows the Custom entry for a restored custom-view baseline", async () => {
    selectorValues.outOfViewPaths = ["Docs"];

    await act(async () => {
      renderModal();
    });

    expect(selectValueCalls.at(-1)?.label).toBe("repositoryView.right.custom");
  });

  // Apply's outcome table (ref 25255).
  describe("apply error outcomes", () => {
    async function renderWithEnabledApply() {
      await act(async () => {
        renderModal();
      });
      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
      });
      await waitFor(() => {
        expect(dryRunUnwrap).toHaveBeenCalled();
      });
      return screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
    }

    it("offers a Retry affordance and a friendly message on a dropped connection, and stays applicable", async () => {
      applyUnwrap.mockRejectedValueOnce(new Error("Not connected to remote"));
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });

      expectWrappingStyles(
        screen.getByText(
          'repositoryView.footer.applyConnectionLost:{"message":"Not connected to remote"}'
        )
      );
      // The button becomes the Retry affordance, not re-labeled "Apply" —
      // and stays enabled, since nothing about the candidate view changed.
      const retryButton = screen.getByText(
        "repositoryView.footer.retry"
      ) as HTMLButtonElement;
      expect(retryButton.disabled).toBe(false);
      expect(onClose).not.toHaveBeenCalled();

      // Retry re-runs the exact same apply (same mechanism as the original
      // click), not a different request.
      applyUnwrap.mockResolvedValueOnce(undefined);
      await act(async () => {
        fireEvent.click(retryButton);
      });
      expect(applyUnwrap).toHaveBeenCalledTimes(2);
      expect(onClose).toHaveBeenCalled();
    });

    it("clears a failed apply's error and Retry label once the candidate view is edited afterward", async () => {
      applyUnwrap.mockRejectedValueOnce(new Error("Not connected to remote"));
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });
      expect(screen.getByText("repositoryView.footer.retry")).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-content"));
      });

      expect(screen.queryByText("repositoryView.footer.retry")).toBeNull();
      expect(
        screen.queryByText(/repositoryView\.footer\.applyConnectionLost/)
      ).toBeNull();
      expect(screen.getByText("repositoryView.footer.apply")).toBeTruthy();
    });

    // currentRules (and the effect that clears applyError) doesn't commit
    // a text edit until blur — this covers the keystroke itself, before
    // any blur fires.
    it("clears a failed apply's error and Retry label on a free-text keystroke, before blur commits it", async () => {
      applyUnwrap.mockRejectedValueOnce(new Error("Not connected to remote"));
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });
      expect(screen.getByText("repositoryView.footer.retry")).toBeTruthy();

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      fireEvent.change(textarea, { target: { value: "/Docs" } });

      expect(screen.queryByText("repositoryView.footer.retry")).toBeNull();
      expect(
        screen.queryByText(/repositoryView\.footer\.applyConnectionLost/)
      ).toBeNull();
    });

    // A stale apply can't overwrite (or close over) a newer candidate's
    // state if the candidate can't change mid-request in the first place.
    it("disables every candidate-editing control while an apply is in flight, re-enabling once it settles", async () => {
      let rejectApply: ((error: Error) => void) | undefined;
      applyUnwrap.mockImplementationOnce(
        () =>
          new Promise((_resolve, reject) => {
            rejectApply = reject;
          })
      );
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });

      expect(
        (screen.getByText("fake-tree-toggle-content") as HTMLButtonElement)
          .disabled
      ).toBe(true);
      expect(
        (
          screen.getByLabelText(
            "repositoryView.right.title"
          ) as HTMLSelectElement
        ).disabled
      ).toBe(true);
      expect(
        (screen.getByText("repositoryView.right.loadFile") as HTMLButtonElement)
          .disabled
      ).toBe(true);
      expect(
        (
          screen.getByLabelText(
            "repositoryView.right.textLabel"
          ) as HTMLTextAreaElement
        ).disabled
      ).toBe(true);

      await act(async () => {
        rejectApply?.(new Error("Not connected to remote"));
      });

      expect(
        (screen.getByText("fake-tree-toggle-content") as HTMLButtonElement)
          .disabled
      ).toBe(false);
      expect(
        (
          screen.getByLabelText(
            "repositoryView.right.textLabel"
          ) as HTMLTextAreaElement
        ).disabled
      ).toBe(false);
    });

    it("clears a failed apply's error on an edit made after it settles, same as before", async () => {
      applyUnwrap.mockRejectedValueOnce(new Error("Not connected to remote"));
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });
      expect(screen.getByText("repositoryView.footer.retry")).toBeTruthy();

      const textarea = screen.getByLabelText("repositoryView.right.textLabel");
      fireEvent.change(textarea, { target: { value: "/Docs" } });

      expect(screen.queryByText("repositoryView.footer.retry")).toBeNull();
      expect(
        screen.queryByText(/repositoryView\.footer\.applyConnectionLost/)
      ).toBeNull();
    });

    // isLocalOnly means no remote at all, so a mapped "Connect to change
    // the view" instruction would be impossible to act on for exactly the
    // repos this error can fire on. Raw message, not a guessed recovery.
    it("shows Lore's raw message, not an impossible 'connect' instruction, for a not-found refusal on a local-only repo", async () => {
      selectorValues.isLocalOnly = true;
      applyUnwrap.mockRejectedValueOnce(new Error("Address not found"));
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });

      expect(screen.getByText("Address not found")).toBeTruthy();
      expect(
        screen.queryByText("repositoryView.footer.applyOfflineNotLocal")
      ).toBeNull();
      expect(screen.getByText("repositoryView.footer.apply")).toBeTruthy();
      expect(screen.queryByText("repositoryView.footer.retry")).toBeNull();
    });

    it("falls through to Lore's raw message for anything else (including an unverified diverged-branch refusal)", async () => {
      applyUnwrap.mockRejectedValueOnce(
        new Error("Sync or push first: local commits must be merged")
      );
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });

      expect(
        screen.getByText("Sync or push first: local commits must be merged")
      ).toBeTruthy();
      expect(screen.getByText("repositoryView.footer.apply")).toBeTruthy();
    });
  });

  // The debounced check only reruns when the candidate rules change, so
  // its result can be stale by however long the user takes to actually
  // click Apply afterward. handleApply re-runs the same check immediately,
  // undebounced, right before Apply fires.
  describe("pre-apply revalidation", () => {
    async function renderWithEnabledApply() {
      await act(async () => {
        renderModal();
      });
      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
      });
      await waitFor(() => {
        expect(dryRunUnwrap).toHaveBeenCalled();
      });
      return screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
    }

    it("blocks Apply on a local change that only appears on the immediate re-check, not the earlier debounced one", async () => {
      const applyButton = await renderWithEnabledApply();
      expect(applyButton.disabled).toBe(false);

      // Something changed in the window between the debounced check
      // settling and the user actually clicking Apply.
      checkLocalChangesUnwrap.mockResolvedValueOnce([
        { path: "Engine/late-edit.txt", action: 1 },
      ]);

      await act(async () => {
        fireEvent.click(applyButton);
      });

      expect(applyUnwrap).not.toHaveBeenCalled();
      expect(
        screen.getByText("repositoryView.footer.localChangesTitle")
      ).toBeTruthy();
      expectWrappingStyles(screen.getByText("Engine/late-edit.txt"));
      expect(
        (screen.getByText("repositoryView.footer.apply") as HTMLButtonElement)
          .disabled
      ).toBe(true);
    });

    it("blocks Apply and shows Lore's refusal when the immediate dry-run disagrees with the earlier clean check", async () => {
      const applyButton = await renderWithEnabledApply();
      expect(applyButton.disabled).toBe(false);

      dryRunUnwrap.mockRejectedValueOnce(
        new Error("Local modifications prevent synchronization")
      );

      await act(async () => {
        fireEvent.click(applyButton);
      });

      // The real apply never ran — the immediate re-check caught Lore's
      // own refusal first, through the same path a debounced check failure
      // already takes (checkError), not a separate apply-failure message.
      expect(applyUnwrap).not.toHaveBeenCalled();
      expectWrappingStyles(
        screen.getByText("Local modifications prevent synchronization")
      );
      expect(
        (screen.getByText("repositoryView.footer.apply") as HTMLButtonElement)
          .disabled
      ).toBe(true);
    });

    it("proceeds with the real apply once the immediate re-check comes back clean", async () => {
      const applyButton = await renderWithEnabledApply();

      await act(async () => {
        fireEvent.click(applyButton);
      });

      // Once from the debounced toggle, once from the Apply click itself.
      expect(checkLocalChangesUnwrap).toHaveBeenCalledTimes(2);
      expect(dryRunUnwrap).toHaveBeenCalledTimes(2);
      expect(applyUnwrap).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalled();
    });

    // The generation guard only gated runCheckOnce's own
    // setState calls, not its return value — a stale check resolving
    // clean after a newer one had already started could still tell
    // handleApply to go ahead and apply.
    it("does not let a stale in-flight check authorize Apply once a newer check has started and found a blocker", async () => {
      // Needs rerender: the tree is read-only during apply, so the
      // external trigger this test needs (a revision update, not a click)
      // can't come from a tree toggle.
      const { rerender } = render(
        <RepositoryViewModalConnected isOpen onClose={onClose} />
      );
      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
      });
      await waitFor(() => {
        expect(dryRunUnwrap).toHaveBeenCalled();
      });
      const applyButton = screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
      expect(applyButton.disabled).toBe(false);

      // Apply's own immediate check hangs instead of resolving right away.
      let resolveStaleCheck:
        | ((value: Array<{ path: string; action: number }>) => void)
        | undefined;
      let resolveStaleDryRun:
        | ((value: {
            addFileCount: number;
            addByteCount: number;
            removeFileCount: number;
          }) => void)
        | undefined;
      checkLocalChangesUnwrap.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleCheck = resolve;
          })
      );
      dryRunUnwrap.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveStaleDryRun = resolve;
          })
      );

      await act(async () => {
        fireEvent.click(applyButton);
        await Promise.resolve();
      });
      expect(applyUnwrap).not.toHaveBeenCalled();

      // An external revision update (not a user edit) changes
      // runCheckOnce's own identity, which recreates the debounced
      // runChecks the checks effect depends on — rerunning it with a
      // newer generation while the Apply click's own check is still hung.
      checkLocalChangesUnwrap.mockResolvedValueOnce([
        { path: "Engine/other-change.txt", action: 1 },
      ]);
      selectorValues.revision = "rev-2";
      await act(async () => {
        rerender(<RepositoryViewModalConnected isOpen onClose={onClose} />);
      });
      await waitFor(() => {
        expect(screen.getByText("Engine/other-change.txt")).toBeTruthy();
      });

      // The stale check now resolves clean — its verdict must not
      // overrule the newer one that already found a blocker.
      await act(async () => {
        resolveStaleCheck?.([]);
        resolveStaleDryRun?.({
          addFileCount: 0,
          addByteCount: 0,
          removeFileCount: 0,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(applyUnwrap).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      // The newer check's finding is still what's shown, not clobbered by
      // the stale one's clean (but irrelevant) result.
      expect(screen.getByText("Engine/other-change.txt")).toBeTruthy();
    });

    // The checks effect's !isOpen branch skipped bumping the
    // generation, so an external close (not Cancel, already blocked while
    // isApplying) left an in-flight check's clean result trusted after
    // the dialog session it was checking for had already ended.
    it("does not apply once the dialog is closed externally while the immediate check is still pending", async () => {
      const { rerender } = render(
        <RepositoryViewModalConnected isOpen onClose={onClose} />
      );
      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
      });
      await waitFor(() => {
        expect(dryRunUnwrap).toHaveBeenCalled();
      });
      const applyButton = screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
      expect(applyButton.disabled).toBe(false);

      // Apply's own immediate check hangs instead of resolving right away.
      let resolveCheck:
        | ((value: Array<{ path: string; action: number }>) => void)
        | undefined;
      let resolveDryRun:
        | ((value: {
            addFileCount: number;
            addByteCount: number;
            removeFileCount: number;
          }) => void)
        | undefined;
      checkLocalChangesUnwrap.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCheck = resolve;
          })
      );
      dryRunUnwrap.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDryRun = resolve;
          })
      );

      await act(async () => {
        fireEvent.click(applyButton);
        await Promise.resolve();
      });
      expect(applyUnwrap).not.toHaveBeenCalled();

      // Closed externally — not via Cancel — while the check is pending.
      await act(async () => {
        rerender(
          <RepositoryViewModalConnected isOpen={false} onClose={onClose} />
        );
      });

      // The hung check now resolves clean — it must not reach Apply, since
      // the dialog session it was checking for no longer exists.
      await act(async () => {
        resolveCheck?.([]);
        resolveDryRun?.({
          addFileCount: 0,
          addByteCount: 0,
          removeFileCount: 0,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(applyUnwrap).not.toHaveBeenCalled();
    });

    // A plain useEffect's generation bump is a
    // passive effect, deferred past the commit — an in-flight check's
    // promise could resolve in that commit-to-effect window and still see
    // the old generation. Switched to useLayoutEffect, which runs
    // synchronously within the commit instead. Tried a test resolving the
    // check inside the same sync act() as the close rerender, before any
    // later microtask flush; it passed against both the useEffect and
    // useLayoutEffect versions — act() flushes effects deterministically
    // either way in this environment, so it couldn't actually exercise
    // the ordering. Not adding a misleading test; the existing "closed
    // externally" test below still covers the reachable, non-timing-
    // dependent case, and useLayoutEffect's synchronous-with-commit
    // guarantee is a documented React behavior, not something that needs
    // its own regression test here.

    // The !isOpen branch above only fires while the component
    // is still mounted and rerendering — a genuine unmount (route teardown,
    // not a rerender with isOpen={false}) had no cleanup that touched the
    // generation at all, so a pending check could still resolve clean and
    // dispatch Apply into a repository the user already navigated away from.
    it("does not apply once the component itself unmounts while the immediate check is still pending", async () => {
      const { unmount } = render(
        <RepositoryViewModalConnected isOpen onClose={onClose} />
      );
      await act(async () => {
        fireEvent.click(screen.getByText("fake-tree-toggle-engine"));
      });
      await waitFor(() => {
        expect(dryRunUnwrap).toHaveBeenCalled();
      });
      const applyButton = screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
      expect(applyButton.disabled).toBe(false);

      // Apply's own immediate check hangs instead of resolving right away.
      let resolveCheck:
        | ((value: Array<{ path: string; action: number }>) => void)
        | undefined;
      let resolveDryRun:
        | ((value: {
            addFileCount: number;
            addByteCount: number;
            removeFileCount: number;
          }) => void)
        | undefined;
      checkLocalChangesUnwrap.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCheck = resolve;
          })
      );
      dryRunUnwrap.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveDryRun = resolve;
          })
      );

      await act(async () => {
        fireEvent.click(applyButton);
        await Promise.resolve();
      });
      expect(applyUnwrap).not.toHaveBeenCalled();

      // Torn down entirely — route/navigation teardown, not a close.
      act(() => {
        unmount();
      });

      // The hung check now resolves clean — it must not reach Apply, since
      // the component checking for it no longer exists.
      await act(async () => {
        resolveCheck?.([]);
        resolveDryRun?.({
          addFileCount: 0,
          addByteCount: 0,
          removeFileCount: 0,
        });
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(applyUnwrap).not.toHaveBeenCalled();
    });
  });
});

// workspace.requestView opens this dialog prefilled via
// requestedViewFile/requestedByPluginId. Nothing here should apply a
// change by itself — only load the candidate rules, same as picking the
// file from the dropdown would.
describe("RepositoryViewModalConnected — plugin-requested view", () => {
  it("shows no banner on a normal open", async () => {
    await act(async () => {
      renderModal();
    });

    expect(
      screen.queryByText(/repositoryView\.pluginRequest\.banner/)
    ).toBeNull();
  });

  it("shows the confirmation banner naming the requesting plugin and file", async () => {
    await act(async () => {
      renderModal({
        requestedViewFile: "LoreViews/weapons.view",
        requestedByPluginId: "@lore/branch-explorer",
      });
    });

    expect(
      screen.getByText(
        'repositoryView.pluginRequest.banner:{"pluginId":"@lore/branch-explorer","viewFile":"LoreViews/weapons.view"}'
      )
    ).toBeTruthy();
  });

  it("loads the requested named file on open, selects it in the dropdown, and never applies anything", async () => {
    listFilesUnwrap.mockResolvedValue(["gameplay-weapons.view"]);
    readNamedFileUnwrap.mockResolvedValue("/Engine\n!/Engine/Plugins");
    dryRunUnwrap.mockResolvedValue({
      addFileCount: 2,
      addByteCount: 2048,
      removeFileCount: 1,
    });

    await act(async () => {
      renderModal({
        requestedViewFile: "gameplay-weapons.view",
        requestedByPluginId: "@lore/branch-explorer",
      });
    });

    const readCall = dispatchMock.mock.calls
      .map((call) => call[0])
      .find(
        (action): action is { type: string; args: { fileName: string } } =>
          (action as { type?: string })?.type === "readNamedFile"
      );
    expect(readCall?.args.fileName).toBe("gameplay-weapons.view");

    await waitFor(() => {
      const select = screen.getByLabelText(
        "repositoryView.right.title"
      ) as HTMLSelectElement;
      expect(select.value).toBe("named:gameplay-weapons.view");
    });

    // Loaded, candidate rules differ from Everything — Apply is enabled,
    // but apply itself is never dispatched just from opening.
    await waitFor(() => {
      const applyButton = screen.getByText(
        "repositoryView.footer.apply"
      ) as HTMLButtonElement;
      expect(applyButton.disabled).toBe(false);
    });
    expect(applyUnwrap).not.toHaveBeenCalled();
  });

  it("surfaces a load error without crashing when the requested file can't be read", async () => {
    readNamedFileUnwrap.mockRejectedValue(new Error("not found"));

    await act(async () => {
      renderModal({
        requestedViewFile: "missing.view",
        requestedByPluginId: "@lore/branch-explorer",
      });
    });

    await waitFor(() => {
      expect(
        screen.getByText(/repositoryView\.right\.namedFileError/)
      ).toBeTruthy();
    });
  });

  // A second request can replace a still-loading first one without
  // closing the modal, only requestedViewFile changes.
  it("keeps the superseding request's content when an earlier, still-loading request resolves late", async () => {
    listFilesUnwrap.mockResolvedValue(["a.view", "b.view"]);
    let resolveA: ((content: string) => void) | undefined;
    const pendingA = new Promise<string>((resolve) => {
      resolveA = resolve;
    });
    let readCallCount = 0;
    readNamedFileUnwrap.mockImplementation(() => {
      readCallCount += 1;
      return readCallCount === 1 ? pendingA : Promise.resolve("/Content");
    });

    const { rerender } = renderModal({
      requestedViewFile: "a.view",
      requestedByPluginId: "plugin-a",
    });
    await act(async () => {});

    await act(async () => {
      rerender(
        <RepositoryViewModalConnected
          isOpen
          onClose={onClose}
          requestedViewFile="b.view"
          requestedByPluginId="plugin-b"
        />
      );
    });

    await waitFor(() => {
      const select = screen.getByLabelText(
        "repositoryView.right.title"
      ) as HTMLSelectElement;
      expect(select.value).toBe("named:b.view");
    });

    await act(async () => {
      resolveA?.("/Engine");
    });

    const select = screen.getByLabelText(
      "repositoryView.right.title"
    ) as HTMLSelectElement;
    expect(select.value).toBe("named:b.view");
    const textarea = screen.getByLabelText(
      "repositoryView.right.textLabel"
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("/Content");
  });

  // The banner shows regardless of repo readiness, but there was nothing
  // to read the named file against yet.
  it("loads the requested file once the repository becomes ready, if it wasn't yet when the request arrived", async () => {
    listFilesUnwrap.mockResolvedValue(["a.view"]);
    readNamedFileUnwrap.mockResolvedValue("/Engine");
    selectorValues.repositoryPath = undefined;
    selectorValues.repositoryId = undefined;
    selectorValues.revision = undefined;

    const { rerender } = renderModal({
      requestedViewFile: "a.view",
      requestedByPluginId: "plugin-a",
    });
    await act(async () => {});

    expect(readNamedFileUnwrap).not.toHaveBeenCalled();

    selectorValues.repositoryPath = "/repos/fortnite";
    selectorValues.repositoryId = "repo-1";
    selectorValues.revision = "rev-1";
    await act(async () => {
      rerender(
        <RepositoryViewModalConnected
          isOpen
          onClose={onClose}
          requestedViewFile="a.view"
          requestedByPluginId="plugin-a"
        />
      );
    });

    await waitFor(() => {
      const select = screen.getByLabelText(
        "repositoryView.right.title"
      ) as HTMLSelectElement;
      expect(select.value).toBe("named:a.view");
    });
  });

  it("does not re-load the same request again on a later revision tick, so it can't clobber an in-progress edit", async () => {
    listFilesUnwrap.mockResolvedValue(["a.view"]);
    readNamedFileUnwrap.mockResolvedValue("/Engine");

    const { rerender } = renderModal({
      requestedViewFile: "a.view",
      requestedByPluginId: "plugin-a",
    });
    await waitFor(() => {
      expect(readNamedFileUnwrap).toHaveBeenCalledTimes(1);
    });

    // A sync landing while the dialog is still open for the same request.
    selectorValues.revision = "rev-2";
    await act(async () => {
      rerender(
        <RepositoryViewModalConnected
          isOpen
          onClose={onClose}
          requestedViewFile="a.view"
          requestedByPluginId="plugin-a"
        />
      );
    });

    expect(readNamedFileUnwrap).toHaveBeenCalledTimes(1);
  });
});

// A view-apply the app quit before confirming (ref 25924). The dialog has
// several uncoordinated entry points, so recovery lives in Redux state the
// component reads on open, not a prop any one caller would have to pass.
describe("RepositoryViewModalConnected — resumed apply", () => {
  it("shows no banner and leaves Apply disabled on a normal open with nothing pending", async () => {
    await act(async () => {
      renderModal();
    });

    expect(
      screen.queryByText(/repositoryView\.resumedApply\.banner/)
    ).toBeNull();
    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(true);
  });

  it("loads the pending apply's rules as the candidate, shows the banner, and enables Apply", async () => {
    selectorValues.pendingApply = {
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: {
        kind: "custom",
        name: null,
        rules: ["/Engine", "!/Engine/Plugins"],
      },
    };

    await act(async () => {
      renderModal();
    });

    expect(screen.getByText("repositoryView.resumedApply.banner")).toBeTruthy();

    const textarea = screen.getByLabelText(
      "repositoryView.right.textLabel"
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe("/Engine\n!/Engine/Plugins");

    const applyButton = screen.getByText(
      "repositoryView.footer.apply"
    ) as HTMLButtonElement;
    expect(applyButton.disabled).toBe(false);
  });

  it("selects the named view in the dropdown when the pending apply was a named view", async () => {
    listFilesUnwrap.mockResolvedValue(["gameplay-weapons.view"]);
    selectorValues.pendingApply = {
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: {
        kind: "named",
        name: "gameplay-weapons.view",
        rules: ["/Engine"],
      },
    };

    await act(async () => {
      renderModal();
    });

    const select = screen.getByLabelText(
      "repositoryView.right.title"
    ) as HTMLSelectElement;
    expect(select.value).toBe("named:gameplay-weapons.view");
  });

  it("clears the pending-apply marker once shown, so it is a one-shot offer", async () => {
    selectorValues.pendingApply = {
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: { kind: "whole", name: null, rules: [] },
    };

    await act(async () => {
      renderModal();
    });

    expect(dispatchMock).toHaveBeenCalledWith(clearPendingViewApply());
  });

  it("never applies anything by itself — only loads the candidate, same as a plugin request", async () => {
    selectorValues.pendingApply = {
      repositoryPath: "/repos/fortnite",
      repositoryId: "repo-1",
      view: { kind: "custom", name: null, rules: ["/Engine"] },
    };

    await act(async () => {
      renderModal();
    });

    expect(applyUnwrap).not.toHaveBeenCalled();
  });

  // Cross-repository filtering is the selector's job
  // (pendingViewApplySelector.test.ts) — nothing repository-specific to
  // assert here.
});
