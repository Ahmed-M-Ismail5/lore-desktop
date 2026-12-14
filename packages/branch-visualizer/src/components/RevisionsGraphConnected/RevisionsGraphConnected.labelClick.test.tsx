// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEnd } from "../../state/actions/branchList";
import { frameBatchedNotificationsEnhancer } from "../../state/frameBatchedNotifications";
import { createIPCMiddleware } from "../../state/middlewares/ipcMiddleware";
import {
  archivedBranchInfoReceived,
  loreBranchListEntry,
  visibleArchivedBranchesReceived,
} from "../../state/slices/branchesSlice";
import { setFilter } from "../../state/slices/filtersSlice";
import {
  loreRevisionHistoryBatch,
  revisionsForBranchLoaded,
  focusRequested,
} from "../../state/slices/revisionsSlice";
import {
  loreUserInfoEntry,
  setCurrentUserId,
} from "../../state/slices/usersSlice";
import { rootReducer } from "../../state/store";
import { PlatformEventTag } from "../../types/platformEvents";
import { BranchCategory } from "../../types/types";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { RootState } from "../../state/store";
import type {
  BranchLabelClickHandler,
  SwitchBranchRequestHandler,
} from "../../types/contextMenu";
import type { IpcCallbackPayload } from "../../types/types";
import type {
  LoreAuthUserInfoEventData,
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";
import type { Store } from "@reduxjs/toolkit";

const branch = (
  overrides: Partial<LoreBranchListEntryEventData>
): LoreBranchListEntryEventData =>
  ({
    category: "",
    latest: "",
    stack: [],
    creator: "user-1",
    created: 1000,
    isCurrent: false,
    location: LoreBranchLocation.REMOTE,
    archived: false,
    ...overrides,
  }) as unknown as LoreBranchListEntryEventData;

const revision = (id: string, n: number, parent: string, branchId: string) => ({
  event: {
    revision: id,
    revisionNumber: n,
    parent: [parent, ""],
  } as unknown as LoreRevisionHistoryEntryEventData,
  metadata: {
    branch: branchId,
    timestamp: 1000 + n,
    "committed-by": "user-1",
  } as IRevisionMetadata,
  location: LoreBranchLocation.REMOTE,
});

const makeStore = (
  store: Store<RootState> = configureStore({ reducer: rootReducer })
) => {
  store.dispatch(
    loreBranchListEntry(
      branch({ id: "b1", name: "main", latest: "r2", isCurrent: true })
    )
  );
  store.dispatch(
    loreBranchListEntry(
      branch({
        id: "b3",
        name: "feature",
        latest: "r3",
        stack: [{ branch: "b1", revision: "r1" }],
        created: 1002,
      })
    )
  );
  store.dispatch(
    loreRevisionHistoryBatch({
      entries: [
        revision("r1", 1, "", "b1"),
        revision("r2", 2, "r1", "b1"),
        revision("r3", 3, "r1", "b3"),
      ],
    })
  );
  store.dispatch(
    archivedBranchInfoReceived(
      branch({
        id: "b2",
        name: "archived-feature",
        stack: [{ branch: "b1", revision: "r1" }],
        created: 1001,
        archived: true,
      })
    )
  );
  store.dispatch(visibleArchivedBranchesReceived({ branchIds: ["b2"] }));
  return store;
};

const renderGraph = ({
  onBranchLabelClick,
  onSwitchBranchRequest,
  fitNodesInViewport = vi.fn(),
  store = makeStore(),
  controller = createBranchStateController(),
  viewport = { x: 400, y: 300, scale: 1 },
}: {
  onBranchLabelClick?: BranchLabelClickHandler;
  onSwitchBranchRequest?: SwitchBranchRequestHandler;
  fitNodesInViewport?: ReturnType<typeof vi.fn>;
  store?: Store<RootState>;
  controller?: ReturnType<typeof createBranchStateController>;
  viewport?: { x: number; y: number; scale: number };
}) =>
  render(
    <Provider store={store}>
      <BranchStateControllerContext.Provider value={controller}>
        <GraphLayoutProviderConnected>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={viewport}
              fitNodesInViewport={fitNodesInViewport}
              setGraphBounds={vi.fn()}
              onMenuTrigger={() => null}
              onMenuStateChange={vi.fn()}
              onSwitchBranchRequest={onSwitchBranchRequest}
              onBranchLabelClick={onBranchLabelClick}
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );

// The label's hit area is the rect beside its text; the text itself ignores
// pointer events.
const labelHitTarget = (container: HTMLElement, name: string): Element => {
  const texts = Array.from(container.querySelectorAll("text"));
  // Exact first: "feature" is also a substring of "archived-feature".
  const text =
    texts.find((el) => el.textContent === name) ??
    texts.find((el) => el.textContent?.includes(name));
  const target = text?.parentElement?.querySelector(":scope > rect");
  if (!target) throw new Error(`label for ${name} not found`);
  return target;
};

const selectedLanes = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-selected]")).map((el) =>
        el.getAttribute("data-branch-id")
      )
    )
  );

const pulsingBranches = (container: HTMLElement) =>
  Array.from(
    new Set(
      Array.from(container.querySelectorAll("[data-pulse]")).map((el) =>
        el.getAttribute("data-branch-id")
      )
    )
  );

describe("RevisionsGraphConnected label click", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("a left-click on a label reports the branch and selects its lane without panning", () => {
    const onBranchLabelClick = vi.fn();
    const fitNodesInViewport = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick,
      fitNodesInViewport,
    });
    const fitsBefore = fitNodesInViewport.mock.calls.length;

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });

    expect(onBranchLabelClick).toHaveBeenCalledTimes(1);
    expect(onBranchLabelClick).toHaveBeenCalledWith("b3");
    expect(selectedLanes(container)).toEqual(["b3"]);
    expect(fitNodesInViewport).toHaveBeenCalledTimes(fitsBefore);
  });

  it("a left-click on a label pulses the clicked branch without panning", () => {
    const fitNodesInViewport = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      fitNodesInViewport,
    });
    const fitsBefore = fitNodesInViewport.mock.calls.length;

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });

    expect(pulsingBranches(container)).toEqual(["b3"]);
    expect(fitNodesInViewport).toHaveBeenCalledTimes(fitsBefore);
  });

  it("pulses when the host only passes onSwitchBranchRequest", () => {
    const { container } = renderGraph({ onSwitchBranchRequest: vi.fn() });

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });

    expect(pulsingBranches(container)).toEqual(["b3"]);
  });

  it("does not pulse for a non-primary button", () => {
    const { container } = renderGraph({ onBranchLabelClick: vi.fn() });

    fireEvent.click(labelHitTarget(container, "feature"), { button: 1 });

    expect(pulsingBranches(container)).toEqual([]);
  });

  it("does not pulse another user's personal branch", () => {
    const store = makeStore();
    store.dispatch(
      setCurrentUserId({ id: "user-1" } as LoreAuthUserInfoEventData)
    );
    store.dispatch(
      setFilter({
        showAllPersonalBranches: true,
        shownPersonalBranchOwners: [],
      })
    );
    store.dispatch(
      loreBranchListEntry(
        branch({
          id: "b4",
          name: "personal-other",
          category: BranchCategory.PERSONAL,
          creator: "user-2",
          latest: "p1",
          stack: [{ branch: "b1", revision: "r1" }],
          created: 1003,
        })
      )
    );
    store.dispatch(
      loreUserInfoEntry({ id: "user-1", name: "User One" } as Parameters<
        typeof loreUserInfoEntry
      >[0])
    );
    store.dispatch(
      loreRevisionHistoryBatch({ entries: [revision("p1", 4, "r1", "b4")] })
    );
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      store,
    });

    const labelText = container.querySelector(
      '[data-branch-id="b4"] .label text'
    );
    const hitTarget = labelText?.parentElement?.querySelector(":scope > rect");
    if (!hitTarget) throw new Error("label for b4 not found");

    fireEvent.click(hitTarget, { button: 0 });

    expect(pulsingBranches(container)).toEqual([]);
  });

  it("a double-click requests the switch and leaves no pulse running", () => {
    const onSwitchBranchRequest = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      onSwitchBranchRequest,
    });
    const target = labelHitTarget(container, "feature");

    fireEvent.click(target, { button: 0, detail: 1 });
    fireEvent.click(target, { button: 0, detail: 2 });
    expect(pulsingBranches(container)).toEqual(["b3"]);
    fireEvent.doubleClick(target, { button: 0 });

    expect(onSwitchBranchRequest).toHaveBeenCalledWith("b3");
    expect(pulsingBranches(container)).toEqual([]);
  });

  it("a click during a focus pan cancels it, so only the clicked branch pulses", async () => {
    const store = makeStore();
    for (const branchId of ["b1", "b3"]) {
      store.dispatch(
        revisionsForBranchLoaded({
          location: LoreBranchLocation.REMOTE,
          branchId,
        })
      );
    }
    for (const location of [
      LoreBranchLocation.LOCAL,
      LoreBranchLocation.REMOTE,
    ])
      store.dispatch(loreBranchListEnd({ location } as never));
    const settles: Array<(completed?: boolean) => void> = [];
    const fitNodesInViewport = vi.fn(
      () =>
        new Promise<boolean | void>((resolve) => {
          settles.push(resolve);
        })
    );
    const controller = createBranchStateController();
    const pulse = vi.spyOn(controller, "pulse");
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      fitNodesInViewport,
      store,
      controller,
      viewport: { x: 1000, y: 300, scale: 1 },
    });
    fitNodesInViewport.mockClear();
    settles.length = 0;

    act(() => {
      store.dispatch(focusRequested({ branchId: "b1", revisionId: null }));
    });
    expect(fitNodesInViewport).toHaveBeenCalledWith(
      expect.objectContaining({ id: "r2" }),
      { animate: true, resetScale: true }
    );
    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    await act(async () => {
      settles.forEach((settle) => settle(true));
      await Promise.resolve();
    });

    expect(pulse.mock.calls.map(([id]) => id)).toEqual(["b3"]);
  });

  it("selects a revealed archived branch's lane", () => {
    const onBranchLabelClick = vi.fn();
    const { container } = renderGraph({ onBranchLabelClick });

    fireEvent.click(labelHitTarget(container, "archived-feature"), {
      button: 0,
    });

    expect(onBranchLabelClick).toHaveBeenCalledWith("b2");
    expect(selectedLanes(container)).toEqual(["b2"]);
  });

  it("drops a waiting focus request, so it cannot move the selection back once it resolves", () => {
    const store = makeStore();
    store.dispatch(focusRequested({ revisionId: "late", branchId: "b1" }));
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      store,
    });

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });

    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
  });

  it("ignores a non-primary button", () => {
    const onBranchLabelClick = vi.fn();
    const { container } = renderGraph({ onBranchLabelClick });

    fireEvent.click(labelHitTarget(container, "feature"), { button: 1 });

    expect(onBranchLabelClick).not.toHaveBeenCalled();
    expect(selectedLanes(container)).toEqual([]);
  });

  it("selects nothing when the host passes no handler", () => {
    const { container } = renderGraph({});

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });

    expect(selectedLanes(container)).toEqual([]);
  });

  it("a double-click selects, then requests one switch, with no pan in between", () => {
    const onBranchLabelClick = vi.fn();
    const onSwitchBranchRequest = vi.fn();
    const fitNodesInViewport = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick,
      onSwitchBranchRequest,
      fitNodesInViewport,
    });
    const fitsBefore = fitNodesInViewport.mock.calls.length;
    const target = labelHitTarget(container, "feature");

    fireEvent.click(target, { button: 0, detail: 1 });
    fireEvent.click(target, { button: 0, detail: 2 });
    fireEvent.doubleClick(target, { button: 0 });

    expect(onBranchLabelClick).toHaveBeenCalledWith("b3");
    expect(onSwitchBranchRequest).toHaveBeenCalledTimes(1);
    expect(onSwitchBranchRequest).toHaveBeenCalledWith("b3");
    expect(selectedLanes(container)).toEqual(["b3"]);
    expect(fitNodesInViewport).toHaveBeenCalledTimes(fitsBefore);
  });
});

describe("RevisionsGraphConnected label click against a throttled focus", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // A store with the real IPC middleware, so focusRevision platform events
  // go through its throttle; the provider hands back the event sink.
  const makeIpcStore = () => {
    let emit: (payload: IpcCallbackPayload) => void = () => {};
    const ipcProvider = {
      send: vi.fn(),
      on: (cb: (payload: IpcCallbackPayload) => void) => {
        emit = cb;
      },
    };
    const store = makeStore(
      configureStore({
        reducer: rootReducer,
        middleware: (getDefaultMiddleware) =>
          getDefaultMiddleware({
            serializableCheck: false,
            immutableCheck: false,
            thunk: { extraArgument: { ipcProvider } },
          }).concat(createIPCMiddleware(ipcProvider)),
      })
    );
    for (const branchId of ["b1", "b3"]) {
      store.dispatch(
        revisionsForBranchLoaded({
          location: LoreBranchLocation.REMOTE,
          branchId,
        })
      );
    }
    for (const location of [
      LoreBranchLocation.LOCAL,
      LoreBranchLocation.REMOTE,
    ])
      store.dispatch(loreBranchListEnd({ location } as never));
    const focus = (branchId: string, revisionId: string) =>
      act(() => {
        emit({
          commandId: "focus",
          commandName: "platform:event",
          event: JSON.stringify({
            tagName: PlatformEventTag.FOCUS_REVISION,
            data: { branchId, revisionId },
          }),
        });
      });
    return { store, focus };
  };

  it("a label click cancels a focus still queued in the throttle window", () => {
    vi.useFakeTimers();
    const { store, focus } = makeIpcStore();
    const fitNodesInViewport = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      fitNodesInViewport,
      store,
    });

    focus("b1", "r2");
    expect(selectedLanes(container)).toEqual(["b1"]);
    focus("b1", "r1");

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    const fitsAfterClick = fitNodesInViewport.mock.calls.length;
    act(() => {
      vi.advanceTimersByTime(150);
    });

    expect(selectedLanes(container)).toEqual(["b3"]);
    expect(fitNodesInViewport).toHaveBeenCalledTimes(fitsAfterClick);
  });

  // The real store notifies subscribers once per animation frame, so a focus
  // target can sit in state for a frame before the graph renders and consumes it.
  it("a label click supersedes a focus request the graph has not rendered yet", () => {
    vi.useFakeTimers();
    const store = makeStore(
      configureStore({
        reducer: rootReducer,
        enhancers: (getDefaultEnhancers) =>
          getDefaultEnhancers().concat(frameBatchedNotificationsEnhancer),
      })
    );
    const fitNodesInViewport = vi.fn();
    const { container } = renderGraph({
      onBranchLabelClick: vi.fn(),
      fitNodesInViewport,
      store,
    });
    act(() => {
      vi.runOnlyPendingTimers();
    });

    store.dispatch(focusRequested({ revisionId: "r2", branchId: "b1" }));
    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    const fitsAfterClick = fitNodesInViewport.mock.calls.length;
    act(() => {
      vi.runOnlyPendingTimers();
    });

    expect(selectedLanes(container)).toEqual(["b3"]);
    expect(fitNodesInViewport).toHaveBeenCalledTimes(fitsAfterClick);
    expect(store.getState().revisionsSlice.focusRequest).toBeNull();
  });
});

describe("RevisionsGraphConnected archive icon click", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("anchors the layout on the icon's branch point while toggling the branch", () => {
    const store = makeStore();
    const { container } = renderGraph({ store });
    const icon = container.querySelector("[data-archive-icon]");
    if (!icon) throw new Error("archive icon not found");

    fireEvent.click(icon, { button: 0 });

    expect(store.getState().branchesSlice.layoutAnchorNodeId).toBe("r1");
    expect(store.getState().branchesSlice.revealedArchivedBranchIds).toEqual(
      []
    );
  });
});
