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
import {
  archivedBranchInfoReceived,
  loreBranchListEntry,
  viewedBranchChanged,
} from "../../state/slices/branchesSlice";
import {
  clearSelectedRevision,
  focusRequested,
  loreRevisionHistoryBatch,
  revisionsForBranchLoaded,
} from "../../state/slices/revisionsSlice";
import { rootReducer } from "../../state/store";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { RootState } from "../../state/store";
import type {
  BranchLabelClickContext,
  ClickContext,
} from "../../types/contextMenu";
import type {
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

const makeStore = (batched = false) => {
  const store = configureStore({
    reducer: rootReducer,
    enhancers: (getDefaultEnhancers) =>
      batched
        ? getDefaultEnhancers().concat(frameBatchedNotificationsEnhancer)
        : getDefaultEnhancers(),
  });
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
    loreBranchListEntry(
      branch({
        id: "b5",
        name: "empty-one",
        stack: [{ branch: "b3", revision: "r3" }],
        created: 1003,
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
  for (const branchId of ["b1", "b3", "b5"]) {
    store.dispatch(
      revisionsForBranchLoaded({
        location: LoreBranchLocation.REMOTE,
        branchId,
      })
    );
  }
  for (const location of [LoreBranchLocation.LOCAL, LoreBranchLocation.REMOTE])
    store.dispatch(loreBranchListEnd({ location } as never));
  return store;
};

const IN_VIEW = { x: 400, y: 300, scale: 1 };
const HEAD_ABOVE_VIEW = { x: 400, y: -40, scale: 1 };

const renderGraph = ({
  store = makeStore(),
  viewport = HEAD_ABOVE_VIEW,
  onMenuTrigger = () => null,
  onSwitchBranchRequest,
  fitNodesInViewport = vi.fn(),
  translateViewport,
}: {
  store?: Store<RootState>;
  viewport?: { x: number; y: number; scale: number };
  onMenuTrigger?: (context: ClickContext) => null;
  onSwitchBranchRequest?: (branchId: string) => void;
  fitNodesInViewport?: ReturnType<typeof vi.fn>;
  translateViewport?: (dy: number) => void;
}) => {
  const controller = createBranchStateController();
  const pulse = vi.spyOn(controller, "pulse");
  const ui = (vp: { x: number; y: number; scale: number }) => (
    <Provider store={store}>
      <BranchStateControllerContext.Provider value={controller}>
        <GraphLayoutProviderConnected>
          <svg>
            <RevisionsGraphConnected
              viewportDimensions={{ width: 800, height: 600 }}
              viewport={vp}
              fitNodesInViewport={fitNodesInViewport}
              translateViewport={translateViewport}
              setGraphBounds={vi.fn()}
              onMenuTrigger={onMenuTrigger}
              onMenuStateChange={vi.fn()}
              onSwitchBranchRequest={onSwitchBranchRequest}
              onBranchLabelClick={vi.fn()}
            />
          </svg>
        </GraphLayoutProviderConnected>
      </BranchStateControllerContext.Provider>
    </Provider>
  );
  const view = render(ui(viewport));
  const setViewport = (vp: { x: number; y: number; scale: number }) =>
    view.rerender(ui(vp));
  return { ...view, store, pulse, controller, fitNodesInViewport, setViewport };
};

const labelHitTarget = (container: HTMLElement, name: string): Element => {
  const texts = Array.from(container.querySelectorAll("text"));
  const text = texts.find((el) => el.textContent === name);
  const target = text?.parentElement?.querySelector(":scope > rect");
  if (!target) throw new Error(`label for ${name} not found`);
  return target;
};

const animatedPans = (fit: ReturnType<typeof vi.fn>) =>
  fit.mock.calls
    .filter(([, options]) => options?.animate)
    .map(([node]) => node.id);

const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

describe("RevisionsGraphConnected viewing a branch pans to its head", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("a label click pans to an off-screen head only after the double-click window", () => {
    vi.useFakeTimers();
    const { container, fitNodesInViewport, pulse } = renderGraph({});

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    expect(pulse.mock.calls.map(([id]) => id)).toEqual(["b3"]);
    advance(399);
    expect(animatedPans(fitNodesInViewport)).toEqual([]);
    advance(1);

    expect(animatedPans(fitNodesInViewport)).toEqual(["r3"]);
    expect(fitNodesInViewport).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: "r3" }),
      { animate: true }
    );
    expect(pulse).toHaveBeenCalledTimes(1);
  });

  it("does not pan when the head is already in view", () => {
    vi.useFakeTimers();
    const { container, fitNodesInViewport } = renderGraph({
      viewport: IN_VIEW,
    });

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    advance(1000);

    expect(animatedPans(fitNodesInViewport)).toEqual([]);
  });

  it("a double-click inside the window requests the switch and never pans", () => {
    vi.useFakeTimers();
    const onSwitchBranchRequest = vi.fn();
    const { container, fitNodesInViewport } = renderGraph({
      onSwitchBranchRequest,
    });
    const target = labelHitTarget(container, "feature");

    fireEvent.click(target, { button: 0, detail: 1 });
    advance(100);
    fireEvent.click(target, { button: 0, detail: 2 });
    fireEvent.doubleClick(target, { button: 0 });
    advance(1000);

    expect(onSwitchBranchRequest).toHaveBeenCalledWith("b3");
    expect(animatedPans(fitNodesInViewport)).toEqual([]);
  });

  it("an empty branch pans to its label", () => {
    const contexts: BranchLabelClickContext[] = [];
    const view = renderGraph({
      viewport: { x: 400, y: -90, scale: 1 },
      onMenuTrigger: (context) => {
        contexts.push(context as BranchLabelClickContext);
        return null;
      },
    });
    fireEvent.contextMenu(labelHitTarget(view.container, "empty-one"));

    act(() => contexts[0].viewBranch());

    expect(animatedPans(view.fitNodesInViewport)).toEqual(["label:b5"]);
  });

  it("a node click inside the window cancels the pan", () => {
    vi.useFakeTimers();
    const { container, fitNodesInViewport } = renderGraph({});

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    fireEvent.click(container.querySelectorAll(".node-interactive")[0], {
      button: 0,
    });
    advance(1000);

    expect(animatedPans(fitNodesInViewport)).toEqual([]);
  });

  it("an archive icon click inside the window cancels the pan", () => {
    vi.useFakeTimers();
    const { container, fitNodesInViewport } = renderGraph({});

    const clickIcon = () => {
      const icon = container.querySelector("[data-archive-icon]");
      if (!icon) throw new Error("archive icon not found");
      fireEvent.click(icon, { button: 0 });
    };
    clickIcon();
    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    clickIcon();
    advance(1000);

    expect(animatedPans(fitNodesInViewport)).toEqual([]);
  });

  it("a newer focus inside the window cancels the pan", () => {
    vi.useFakeTimers();
    const { container, store, fitNodesInViewport } = renderGraph({});

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    act(() => {
      store.dispatch(focusRequested({ branchId: "b1", revisionId: null }));
    });
    advance(1000);

    expect(animatedPans(fitNodesInViewport)).not.toContain("r3");
  });

  it("a switch of the viewed branch inside the window cancels the pan", () => {
    vi.useFakeTimers();
    const { container, store, fitNodesInViewport } = renderGraph({});

    fireEvent.click(labelHitTarget(container, "feature"), { button: 0 });
    act(() => {
      store.dispatch(viewedBranchChanged("b1"));
    });
    advance(1000);

    expect(animatedPans(fitNodesInViewport)).toEqual([]);
  });

  describe("review fixes", () => {
    const TEMP_REVEAL_HEAD_OUT = { x: 400, y: -100, scale: 1 };
    const TEMP_REVEAL_HEAD_IN = { x: 400, y: -30, scale: 1 };

    const revealTemporarily = (store: Store<RootState>) =>
      act(() => {
        store.dispatch(viewedBranchChanged("b2"));
      });

    it("background deselection cancels a temporary-reveal head pan", () => {
      vi.useFakeTimers();
      const translateViewport = vi.fn();
      const view = renderGraph({
        viewport: TEMP_REVEAL_HEAD_OUT,
        translateViewport,
      });
      revealTemporarily(view.store);

      fireEvent.click(labelHitTarget(view.container, "feature"), { button: 0 });
      act(() => {
        view.store.dispatch(clearSelectedRevision());
      });
      advance(400);

      expect(view.store.getState().branchesSlice.viewedBranchId).toBe("b3");
      expect(translateViewport).toHaveBeenCalled();
      expect(animatedPans(view.fitNodesInViewport)).toEqual([]);
    });

    it("a label click that hides a temporary reveal pans to HEAD after the viewport shift", () => {
      vi.useFakeTimers();
      const translateViewport = vi.fn();
      const view = renderGraph({
        viewport: TEMP_REVEAL_HEAD_OUT,
        translateViewport,
      });
      revealTemporarily(view.store);

      fireEvent.click(labelHitTarget(view.container, "feature"), { button: 0 });
      advance(400);

      expect(translateViewport).toHaveBeenCalledTimes(1);
      expect(animatedPans(view.fitNodesInViewport)).toEqual(["r3"]);
      const fit = view.fitNodesInViewport.mock.invocationCallOrder;
      expect(translateViewport.mock.invocationCallOrder[0]).toBeLessThan(
        fit[fit.length - 1]
      );
    });

    it("decides in-view against the shifted viewport", () => {
      vi.useFakeTimers();
      const translateViewport = vi.fn();
      const view = renderGraph({
        viewport: TEMP_REVEAL_HEAD_IN,
        translateViewport,
      });
      revealTemporarily(view.store);

      fireEvent.click(labelHitTarget(view.container, "feature"), { button: 0 });
      advance(400);

      expect(translateViewport).toHaveBeenCalledTimes(1);
      expect(animatedPans(view.fitNodesInViewport)).toEqual([]);
    });

    it("unchanged-viewport user gesture cancels delayed pan", () => {
      vi.useFakeTimers();
      const view = renderGraph({});

      fireEvent.click(labelHitTarget(view.container, "feature"), { button: 0 });
      view.controller.markUserGesture();
      advance(400);

      expect(animatedPans(view.fitNodesInViewport)).toEqual([]);
    });

    it("a user gesture cancels a temporary-reveal head pan", () => {
      vi.useFakeTimers();
      const view = renderGraph({
        viewport: TEMP_REVEAL_HEAD_OUT,
        translateViewport: vi.fn(),
      });
      revealTemporarily(view.store);

      fireEvent.click(labelHitTarget(view.container, "feature"), { button: 0 });
      view.controller.markUserGesture();
      advance(400);

      expect(animatedPans(view.fitNodesInViewport)).toEqual([]);
    });

    it("batched same-branch focus prevents pending head pan", () => {
      vi.useFakeTimers();
      const view = renderGraph({ store: makeStore(true) });
      act(() => {
        vi.runOnlyPendingTimers();
      });

      fireEvent.click(labelHitTarget(view.container, "feature"), { button: 0 });
      advance(399);
      view.store.dispatch(focusRequested({ branchId: "b3", revisionId: null }));
      advance(20);

      expect(animatedPans(view.fitNodesInViewport)).toEqual(["r3"]);
    });

    it("double-clicking the current branch cancels head pan", () => {
      vi.useFakeTimers();
      const view = renderGraph({ onSwitchBranchRequest: vi.fn() });
      const target = labelHitTarget(view.container, "main");

      fireEvent.click(target, { button: 0, detail: 1 });
      fireEvent.click(target, { button: 0, detail: 2 });
      fireEvent.doubleClick(target, { button: 0 });
      advance(400);

      expect(animatedPans(view.fitNodesInViewport)).toEqual([]);
    });
  });

  describe("from the branch menu", () => {
    const openMenu = (view: ReturnType<typeof renderGraph>, name: string) => {
      fireEvent.contextMenu(labelHitTarget(view.container, name));
    };

    const setup = () => {
      const contexts: BranchLabelClickContext[] = [];
      const settles: Array<(completed?: boolean) => void> = [];
      const fitNodesInViewport = vi.fn(
        () =>
          new Promise<boolean | void>((resolve) => {
            settles.push(resolve);
          })
      );
      const view = renderGraph({
        fitNodesInViewport,
        onMenuTrigger: (context) => {
          contexts.push(context as BranchLabelClickContext);
          return null;
        },
      });
      return { view, contexts, settles };
    };

    it("pans at once and pulses when the pan settles", async () => {
      const { view, contexts, settles } = setup();
      openMenu(view, "feature");
      const context = contexts[contexts.length - 1];

      act(() => context.viewBranch());
      expect(animatedPans(view.fitNodesInViewport)).toEqual(["r3"]);
      expect(view.pulse).not.toHaveBeenCalled();
      await act(async () => {
        settles.forEach((settle) => settle(true));
        await Promise.resolve();
      });

      expect(view.pulse.mock.calls.map(([id]) => id)).toEqual(["b3"]);
    });

    it("pulses at once without a pan when the head is in view", () => {
      const fitNodesInViewport = vi.fn();
      const contexts: BranchLabelClickContext[] = [];
      const view = renderGraph({
        viewport: IN_VIEW,
        fitNodesInViewport,
        onMenuTrigger: (context) => {
          contexts.push(context as BranchLabelClickContext);
          return null;
        },
      });
      openMenu(view, "feature");
      const context = contexts[contexts.length - 1];

      act(() => context.viewBranch());

      expect(animatedPans(fitNodesInViewport)).toEqual([]);
      expect(view.pulse.mock.calls.map(([id]) => id)).toEqual(["b3"]);
    });
  });
});
