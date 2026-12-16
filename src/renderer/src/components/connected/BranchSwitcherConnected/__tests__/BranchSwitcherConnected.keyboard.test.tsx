// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import branchesReducer, {
  initialState as branchesInitialState,
} from "@renderer/state/slices/branchesSlice";
import globalReducer, {
  setBranchFilter,
} from "@renderer/state/slices/globalSlice";
import repositoriesReducer from "@renderer/state/slices/repositoriesSlice";
import i18n from "@renderer/utils/i18n";
import { fireEvent, render, screen } from "@testing-library/react";
import { act } from "react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { BranchSwitcherConnected } from "../BranchSwitcherConnected";
import { stubVirtuaLayout } from "./stubVirtuaLayout";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { IInitialStateType } from "@renderer/state/slices/branchesSlice";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type * as VirtuaModule from "virtua";

type VirtualizerHandle = VirtuaModule.VirtualizerHandle;
type VirtualizerProps = VirtuaModule.VirtualizerProps;

const searchLabel = i18n.t("branches.selector.placeholder");

let repoCounter = 0;

const branch = (
  id: string,
  name: string,
  location = LoreBranchLocation.LOCAL
): LoreBranchListEntryEventData =>
  ({
    id,
    name,
    location,
    category: "feature",
    latest: "rev-1",
    stack: [],
    creator: "user-hash",
    created: 1728900000000,
    isCurrent: false,
  }) as LoreBranchListEntryEventData;

const statusRead = (
  repositoryId: string,
  repositoryPath: string,
  branchId: string
) =>
  loreLoadRepository.fulfilled(
    {
      id: repositoryId,
      repositoryPath,
      repositoryName: "branch-switcher",
      statusRevision: {
        repository: repositoryId,
        branch: branchId,
        branchName: branchId,
        revision: "rev-1",
        revisionNumber: 1,
        revisionLocal: "rev-1",
        revisionLocalNumber: 1,
      },
      statusFiles: [],
      ignoredPaths: [],
      orgName: null,
      serverUrl: null,
    } as unknown as SliceRepository,
    "req",
    { path: repositoryPath }
  );

const setup = (
  entry: Partial<IInitialStateType["list"][string]> & {
    local: IInitialStateType["list"][string]["local"];
  },
  options: { showRemote?: boolean } = {}
) => {
  repoCounter += 1;
  const repositoryId = `repo-cached-${repoCounter}`;
  const repositoryPath = `/repos/cached-${repoCounter}`;

  window.api = {
    loreInvoke: vi.fn(() => new Promise(() => {})),
    onLoreEvent: vi.fn(() => () => {}),
    onLoreInvokeEnd: vi.fn(() => () => {}),
    loreCancel: vi.fn(),
  } as unknown as typeof window.api;

  const store = configureStore({
    reducer: {
      global: globalReducer,
      repositories: repositoriesReducer,
      branches: branchesReducer,
      router: () => ({ location: { pathname: "/" } }),
    },
    preloadedState: {
      branches: {
        ...branchesInitialState,
        list: {
          [repositoryId]: {
            remote: {},
            isListingBranches: false,
            hasCompletedBranchList: true,
            ...entry,
          },
        },
      },
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({
        serializableCheck: false,
        immutableCheck: false,
      }),
  });

  act(() => {
    store.dispatch(statusRead(repositoryId, repositoryPath, "branch-main"));
    if (options.showRemote) store.dispatch(setBranchFilter({ remote: true }));
  });

  render(
    <I18nextProvider i18n={i18n}>
      <Provider store={store}>
        <BranchSwitcherConnected />
      </Provider>
    </I18nextProvider>
  );
  act(() => {
    screen.getByRole("button").click();
  });

  return { store, repositoryId, repositoryPath };
};

const virtualizerSpy: { scrollToIndex?: (...args: unknown[]) => void } = {};

vi.mock("virtua", async (importOriginal) => {
  const actual = await importOriginal<typeof VirtuaModule>();
  const { forwardRef, useImperativeHandle, useRef } = await import("react");
  const Virtualizer = forwardRef<VirtualizerHandle, VirtualizerProps>(
    (props, ref) => {
      const inner = useRef<VirtualizerHandle>(null);
      useImperativeHandle(ref, () => ({
        ...(inner.current as VirtualizerHandle),
        scrollToIndex: (index, opts) => {
          virtualizerSpy.scrollToIndex?.(index, opts);
          inner.current?.scrollToIndex(index, opts);
        },
      }));
      return <actual.Virtualizer ref={inner} {...props} />;
    }
  );
  return { ...actual, Virtualizer };
});

stubVirtuaLayout({ viewportHeight: 340, rowHeight: 34 });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const searchInput = () => screen.getByLabelText(searchLabel);

const activeOptionText = () => {
  const id = searchInput().getAttribute("aria-activedescendant");
  return id ? document.getElementById(id)?.textContent : undefined;
};

const press = (key: string) => {
  fireEvent.keyDown(searchInput(), { key });
};

const fiveBranches = () => {
  const local: IInitialStateType["list"][string]["local"] = {};
  for (const name of ["a", "b", "c", "d", "e"]) {
    local[`branch-${name}`] = branch(`branch-${name}`, `feat/${name}`);
  }
  return local;
};

describe("BranchSwitcherConnected keyboard navigation", () => {
  it("exposes combobox and listbox semantics", () => {
    setup({ local: fiveBranches() });

    const input = searchInput();
    const listbox = screen.getByRole("listbox");
    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(listbox.id);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(5);
  });

  it("moves the active option with ArrowDown and ArrowUp, wrapping at the ends", () => {
    setup({ local: fiveBranches() });
    const names = screen.getAllByRole("option").map((o) => o.textContent);

    press("ArrowDown");
    expect(activeOptionText()).toBe(names[0]);
    press("ArrowDown");
    expect(activeOptionText()).toBe(names[1]);
    press("ArrowUp");
    expect(activeOptionText()).toBe(names[0]);
    press("ArrowUp");
    expect(activeOptionText()).toBe(names[4]);
    press("ArrowDown");
    expect(activeOptionText()).toBe(names[0]);
  });

  it("jumps to the first and last option with Home and End", () => {
    setup({ local: fiveBranches() });
    const names = screen.getAllByRole("option").map((o) => o.textContent);

    press("End");
    expect(activeOptionText()).toBe(names[4]);
    press("Home");
    expect(activeOptionText()).toBe(names[0]);
  });

  it("marks the active option with data-active", () => {
    setup({ local: fiveBranches() });

    press("ArrowDown");
    const active = screen
      .getAllByRole("option")
      .filter((o) => o.getAttribute("data-active") === "true");
    expect(active).toHaveLength(1);
    expect(active[0].id).toBe(
      searchInput().getAttribute("aria-activedescendant")
    );
  });

  it("resets the active option when the filter text changes", () => {
    setup({ local: fiveBranches() });

    press("ArrowDown");
    expect(activeOptionText()).toBeTruthy();
    fireEvent.change(searchInput(), { target: { value: "feat" } });
    expect(searchInput().getAttribute("aria-activedescendant")).toBeNull();
  });

  it("switches to the active branch on Enter and closes the dropdown", () => {
    const { repositoryPath } = setup({ local: fiveBranches() });
    const names = screen.getAllByRole("option").map((o) => o.textContent);

    press("ArrowDown");
    press("ArrowDown");
    press("Enter");

    expect(screen.queryByRole("listbox")).toBeNull();
    const calls = vi.mocked(window.api.loreInvoke).mock.calls;
    const switchCall = JSON.stringify(calls);
    expect(switchCall).toContain(repositoryPath);
    expect(switchCall).toContain(names[1] as string);
  });

  it("does nothing on Enter without an active option", () => {
    setup({ local: fiveBranches() });
    const before = vi.mocked(window.api.loreInvoke).mock.calls.length;

    press("Enter");

    expect(screen.getByRole("listbox")).toBeTruthy();
    expect(vi.mocked(window.api.loreInvoke).mock.calls.length).toBe(before);
  });

  it("closes the dropdown on Escape and resets the active option on reopen", () => {
    setup({ local: fiveBranches() });

    press("ArrowDown");
    press("Escape");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole("button"));

    act(() => {
      screen.getByRole("button").click();
    });
    expect(searchInput().getAttribute("aria-activedescendant")).toBeNull();
  });

  it("leaves the dropdown open on Escape while an IME is composing", () => {
    setup({ local: fiveBranches() });

    fireEvent.keyDown(searchInput(), { key: "Escape", isComposing: true });

    expect(screen.getByRole("listbox")).toBeTruthy();
  });

  it("keeps Ctrl+Home and Ctrl+End for text editing while a query is present", () => {
    setup({ local: fiveBranches() });
    const input = searchInput() as HTMLInputElement;
    fireEvent.change(input, { target: { value: "feat" } });

    const homeAllowed = fireEvent.keyDown(input, {
      key: "Home",
      ctrlKey: true,
    });
    const endAllowed = fireEvent.keyDown(input, { key: "End", ctrlKey: true });

    expect(homeAllowed).toBe(true);
    expect(endAllowed).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("keeps plain Home and End for text editing while a query is present", () => {
    setup({ local: fiveBranches() });
    const input = searchInput() as HTMLInputElement;
    fireEvent.change(input, { target: { value: "feat" } });

    const homeAllowed = fireEvent.keyDown(input, { key: "Home" });
    const endAllowed = fireEvent.keyDown(input, { key: "End" });

    expect(homeAllowed).toBe(true);
    expect(endAllowed).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBeNull();
  });

  it("accounts for the divider when End targets a remote option", () => {
    const remote: IInitialStateType["list"][string]["remote"] = {};
    for (const name of ["x", "y"]) {
      remote[`remote-${name}`] = branch(
        `remote-${name}`,
        `origin/${name}`,
        LoreBranchLocation.REMOTE
      );
    }
    setup({ local: fiveBranches(), remote }, { showRemote: true });
    const scrollToIndex = vi.fn();
    virtualizerSpy.scrollToIndex = scrollToIndex;

    press("End");
    expect(scrollToIndex).toHaveBeenLastCalledWith(7, { align: "nearest" });
    expect(activeOptionText()).toContain("origin/y");

    press("Home");
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: "nearest" });
  });

  it("renders the last row as active after End in a long list", async () => {
    const local: IInitialStateType["list"][string]["local"] = {};
    for (let i = 0; i < 500; i++) {
      local[`branch-${i}`] = branch(`branch-${i}`, `branch/${i}`);
    }
    setup({ local });
    const scrollToIndex = vi.fn();
    virtualizerSpy.scrollToIndex = scrollToIndex;

    press("End");
    expect(scrollToIndex).toHaveBeenLastCalledWith(499, { align: "nearest" });
    const viewport = screen.getByRole("listbox");
    act(() => {
      viewport.scrollTop = 499 * 34;
      fireEvent.scroll(viewport);
      vi.advanceTimersByTime(100);
    });
    expect(activeOptionText()).toBe("branch/499");

    press("Home");
    expect(scrollToIndex).toHaveBeenLastCalledWith(0, { align: "nearest" });
  });

  it("scrolls to the last row when End follows clearing a no-results query", () => {
    const local: IInitialStateType["list"][string]["local"] = {};
    for (let i = 0; i < 500; i++) {
      local[`branch-${i}`] = branch(`branch-${i}`, `branch/${i}`);
    }
    setup({ local });
    const input = searchInput() as HTMLInputElement;
    fireEvent.change(input, { target: { value: "zzz-no-match" } });
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.queryByText("branch/0")).toBeNull();

    const scrollToIndex = vi.fn();
    virtualizerSpy.scrollToIndex = scrollToIndex;
    fireEvent.change(input, { target: { value: "" } });
    press("End");

    expect(scrollToIndex).toHaveBeenLastCalledWith(499, { align: "nearest" });
    const viewport = screen.getByRole("listbox");
    act(() => {
      viewport.scrollTop = 499 * 34;
      fireEvent.scroll(viewport);
      vi.advanceTimersByTime(100);
    });
    expect(activeOptionText()).toBe("branch/499");
  });
});
