// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEntry } from "../../state/slices/branchesSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import { rootReducer } from "../../state/store";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { cullCompactGraph } from "../../utils/graph/compactCull";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type * as compactCull from "../../utils/graph/compactCull";
import type {
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

vi.mock("../../utils/graph/compactCull", async (importOriginal) => {
  const actual = await importOriginal<typeof compactCull>();
  return { ...actual, cullCompactGraph: vi.fn(actual.cullCompactGraph) };
});

const ZERO_REVISION_ID = "0".repeat(64);

const makeRevisionEntry = (
  revision: string,
  parent: string,
  timestamp: number
) => ({
  event: {
    revision,
    revisionNumber: timestamp,
    parent: [parent, ZERO_REVISION_ID],
  } as unknown as LoreRevisionHistoryEntryEventData,
  metadata: {
    branch: "main-id",
    timestamp,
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
      latest: "r2",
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
      entries: [
        makeRevisionEntry("r1", ZERO_REVISION_ID, 1),
        makeRevisionEntry("r2", "r1", 2),
      ],
    })
  );
  return store;
};

const fitNodesInViewport = vi.fn();
const setGraphBounds = vi.fn();
const onMenuTrigger = () => null;
const onMenuStateChange = vi.fn();

const BASE_VIEWPORT = { x: 400, y: 300, scale: 1 };
const BASE_DIMENSIONS = { width: 800, height: 600 };

const graphElement = (
  store: ReturnType<typeof makeStore>,
  controller: ReturnType<typeof createBranchStateController>,
  viewport: { x: number; y: number; scale: number },
  viewportDimensions: { width: number; height: number }
) => (
  <Provider store={store}>
    <BranchStateControllerContext.Provider value={controller}>
      <GraphLayoutProviderConnected>
        <svg>
          <RevisionsGraphConnected
            viewportDimensions={viewportDimensions}
            viewport={viewport}
            fitNodesInViewport={fitNodesInViewport}
            setGraphBounds={setGraphBounds}
            onMenuTrigger={onMenuTrigger}
            onMenuStateChange={onMenuStateChange}
          />
        </svg>
      </GraphLayoutProviderConnected>
    </BranchStateControllerContext.Provider>
  </Provider>
);

describe("RevisionsGraphConnected culling cadence", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  beforeEach(() => {
    vi.mocked(cullCompactGraph).mockClear();
  });

  const setup = () => {
    const store = makeStore();
    const controller = createBranchStateController();
    const view = render(
      graphElement(store, controller, BASE_VIEWPORT, BASE_DIMENSIONS)
    );
    const rerenderWith = (
      viewport: { x: number; y: number; scale: number },
      dimensions = BASE_DIMENSIONS
    ) => view.rerender(graphElement(store, controller, viewport, dimensions));
    const culls = () => vi.mocked(cullCompactGraph).mock.calls.length;
    return { store, rerenderWith, culls };
  };

  it("skips culling for a pan within a grid step", () => {
    const { rerenderWith, culls } = setup();
    const before = culls();
    rerenderWith({ ...BASE_VIEWPORT, x: 380, y: 280 });
    expect(culls()).toBe(before);
  });

  it("re-culls when a pan crosses a horizontal grid step", () => {
    const { rerenderWith, culls } = setup();
    const before = culls();
    rerenderWith({ ...BASE_VIEWPORT, x: 150 });
    expect(culls()).toBe(before + 1);
  });

  it("re-culls when a pan crosses a vertical grid step", () => {
    const { rerenderWith, culls } = setup();
    const before = culls();
    rerenderWith({ ...BASE_VIEWPORT, y: 50 });
    expect(culls()).toBe(before + 1);
  });

  it("re-culls after a zoom", () => {
    const { rerenderWith, culls } = setup();
    const before = culls();
    rerenderWith({ ...BASE_VIEWPORT, scale: 0.5 });
    expect(culls()).toBe(before + 1);
  });

  it("re-culls after a resize", () => {
    const { rerenderWith, culls } = setup();
    const before = culls();
    rerenderWith(BASE_VIEWPORT, { width: 1400, height: 900 });
    expect(culls()).toBe(before + 1);
  });

  it("re-culls after the graph data changes", () => {
    const { store, culls } = setup();
    const before = culls();
    act(() => {
      store.dispatch(
        loreRevisionHistoryBatch({
          entries: [makeRevisionEntry("r3", "r2", 3)],
        })
      );
    });
    expect(culls()).toBeGreaterThan(before);
  });
});
