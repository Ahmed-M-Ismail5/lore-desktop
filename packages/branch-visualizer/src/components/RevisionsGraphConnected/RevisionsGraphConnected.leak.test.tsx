// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEntry } from "../../state/slices/branchesSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import { rootReducer } from "../../state/store";
import { FakeWorker } from "../../utils/graph/__tests__/fakeLayoutWorker";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { setGraphLayoutWorkerFactory } from "../../utils/graph/graphLayoutClient";
import {
  GraphLayoutProviderConnected,
  useGraphLayoutContext,
} from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { ClickContext, EdgeClickContext } from "../../types/contextMenu";
import type { TGraphNode } from "../../types/types";
import type { IGraphView } from "../../utils/graph/graphView";
import type {
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

// Flags set at runtime apply to contexts created afterwards, so `gc` is
// read from a fresh context; no command-line flag is needed.
setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

const ZERO_REVISION_ID = "0".repeat(64);
const LAYOUT_UPDATES = 12;
const INITIAL_REVISIONS = 2;

const revisionEntry = (index: number) => ({
  event: {
    revision: `r${index}`,
    revisionNumber: index,
    parent: [
      index === 1 ? ZERO_REVISION_ID : `r${index - 1}`,
      ZERO_REVISION_ID,
    ],
  } as unknown as LoreRevisionHistoryEntryEventData,
  metadata: {
    branch: "main-id",
    timestamp: index,
    "committed-by": "user-1",
  } as IRevisionMetadata,
  location: LoreBranchLocation.REMOTE,
});

const makeStore = () => {
  const store = configureStore({ reducer: rootReducer });
  store.dispatch(
    loreBranchListEntry({
      id: "main-id",
      name: "main",
      category: "",
      latest: "r1",
      stack: [],
      creator: "user-1",
      created: 1000,
      isCurrent: true,
      location: LoreBranchLocation.REMOTE,
      archived: false,
    } as unknown as LoreBranchListEntryEventData)
  );
  store.dispatch(
    loreRevisionHistoryBatch({
      entries: [revisionEntry(1), revisionEntry(2)],
    })
  );
  return store;
};

type Store = ReturnType<typeof makeStore>;

const macrotask = () => new Promise((resolve) => setTimeout(resolve, 0));

const ViewProbe = ({ views }: { views: WeakRef<IGraphView>[] }) => {
  const view = useGraphLayoutContext();
  if (views[views.length - 1]?.deref() !== view) views.push(new WeakRef(view));
  return null;
};

interface IGraphOptions {
  views: WeakRef<IGraphView>[];
  step: number;
  fitNodesInViewport?: (node: TGraphNode | null) => void;
  onMenuTrigger?: (context: ClickContext) => null;
}

const graphElement = (
  store: Store,
  controller: ReturnType<typeof createBranchStateController>,
  { views, step, fitNodesInViewport, onMenuTrigger }: IGraphOptions
) => (
  <Provider store={store}>
    <BranchStateControllerContext.Provider value={controller}>
      <GraphLayoutProviderConnected>
        <ViewProbe views={views} />
        <svg>
          <RevisionsGraphConnected
            viewportDimensions={{ width: 800, height: 600 }}
            viewport={{ x: 400 - step * 7, y: 300, scale: 1 }}
            fitNodesInViewport={fitNodesInViewport ?? (() => undefined)}
            setGraphBounds={() => undefined}
            onMenuTrigger={onMenuTrigger ?? (() => null)}
            onMenuStateChange={() => undefined}
            onRevisionSelected={() => undefined}
            onSwitchBranchRequest={() => undefined}
          />
        </svg>
      </GraphLayoutProviderConnected>
    </BranchStateControllerContext.Provider>
  </Provider>
);

// A WeakRef target read in a task stays alive until that task ends, so each
// collection runs in a later macrotask than any read.
const collectFully = async () => {
  for (let round = 0; round < 6; round++) {
    await macrotask();
    collectGarbage();
  }
};

const liveViews = async (views: WeakRef<IGraphView>[]) => {
  await collectFully();
  return views.filter((view) => view.deref() !== undefined).length;
};

// Each update adds one revision; between updates the viewport moves, as a
// pan would, so memoized values of different ages pile up.
const pushLayoutUpdates = async (
  store: Store,
  views: WeakRef<IGraphView>[],
  rerender: (step: number) => void,
  answer: () => Promise<void>
) => {
  for (let step = 1; step <= LAYOUT_UPDATES; step++) {
    const seen = views.length;
    await act(async () => {
      store.dispatch(
        loreRevisionHistoryBatch({
          entries: [revisionEntry(INITIAL_REVISIONS + step)],
        })
      );
    });
    // Coalescing may hold a growth update for a few build durations.
    for (let tries = 0; views.length === seen && tries < 200; tries++) {
      await act(async () => {
        await answer();
        await new Promise((resolve) => setTimeout(resolve, 5));
      });
    }
    await act(async () => rerender(step));
  }
};

// React's development build records the creating stack on every fiber
// (`_debugStack`), and those frames keep each render's closures alive for as
// long as the fiber is mounted. Production builds record no stack, and `act`
// needs the development build, so stack capture is turned off instead.
const withoutStackCapture = async (run: () => Promise<void>) => {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 0;
  try {
    await run();
  } finally {
    Error.stackTraceLimit = limit;
  }
};

describe("RevisionsGraphConnected memory", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  afterEach(() => {
    setGraphLayoutWorkerFactory(null);
    vi.unstubAllGlobals();
  });

  it("collects an unreachable object, so the views counted below are really retained", async () => {
    let target: object | null = {};
    const ref = new WeakRef(target);
    target = null;
    await collectFully();
    expect(ref.deref()).toBeUndefined();
  });

  it.each([
    ["the in-thread build", false],
    ["the layout worker", true],
  ])(
    "frees layouts replaced by newer ones (%s)",
    (_label, viaWorker) =>
      withoutStackCapture(async () => {
        const worker = viaWorker ? new FakeWorker() : null;
        if (worker) {
          vi.stubGlobal("Worker", class {});
          setGraphLayoutWorkerFactory(() => worker);
        }
        const store = makeStore();
        const controller = createBranchStateController();
        const views: WeakRef<IGraphView>[] = [];
        const view = render(
          graphElement(store, controller, { views, step: 0 })
        );
        await act(async () => worker?.answer());

        await pushLayoutUpdates(
          store,
          views,
          (step) =>
            view.rerender(graphElement(store, controller, { views, step })),
          async () => {
            await worker?.answer();
          }
        );

        expect(views.length).toBeGreaterThan(LAYOUT_UPDATES);
        // The view on screen, and the one before it while React still holds
        // the previous render.
        expect(await liveViews(views)).toBeLessThanOrEqual(2);
        view.unmount();
      }),
    30_000
  );

  it("runs a menu action kept from the first layout against the latest layout", async () => {
    const store = makeStore();
    const controller = createBranchStateController();
    const views: WeakRef<IGraphView>[] = [];
    const fitNodesInViewport = vi.fn();
    const contexts: EdgeClickContext[] = [];
    const onMenuTrigger = (context: ClickContext) => {
      contexts.push(context as EdgeClickContext);
      return null;
    };
    const options = { views, fitNodesInViewport, onMenuTrigger };
    const view = render(
      graphElement(store, controller, { ...options, step: 0 })
    );
    const edge = view.container.querySelector(
      '[data-branch-id="main-id"] .edge-hit'
    );
    fireEvent.contextMenu(edge as Element);
    expect(contexts).toHaveLength(1);
    const firstLayoutMenu = contexts[0];

    await pushLayoutUpdates(
      store,
      views,
      (step) =>
        view.rerender(graphElement(store, controller, { ...options, step })),
      async () => undefined
    );
    // Far right of every node, so the branch head is out of view.
    view.rerender(graphElement(store, controller, { ...options, step: 1000 }));
    fitNodesInViewport.mockClear();

    act(() => firstLayoutMenu.viewBranch());

    const latestRevision = `r${INITIAL_REVISIONS + LAYOUT_UPDATES}`;
    expect(fitNodesInViewport).toHaveBeenCalledTimes(1);
    expect(fitNodesInViewport.mock.calls[0][0]).toMatchObject({
      id: latestRevision,
    });
    view.unmount();
  });
});
