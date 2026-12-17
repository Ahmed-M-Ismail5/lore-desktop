// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import { loreBranchListEntry } from "../../state/slices/branchesSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import { rootReducer } from "../../state/store";
import { FakeWorker } from "../../utils/graph/__tests__/fakeLayoutWorker";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { setGraphLayoutWorkerFactory } from "../../utils/graph/graphLayoutClient";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type {
  LoreBranchListEntryEventData,
  LoreRevisionHistoryEntryEventData,
} from "@lore-vcs/sdk/types/events";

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
      latest: "r4",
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
        makeRevisionEntry("r3", "r2", 3),
        makeRevisionEntry("r4", "r3", 4),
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

// useId values differ between two mounted trees; nothing else may.
const withoutReactIds = (html: string) => html.replace(/_r_\w+?_/g, "_r_");

describe("RevisionsGraphConnected through the layout worker", () => {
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

  it("draws the same graph from the transferred compact layout as from the in-thread build", async () => {
    const inThread = render(
      graphElement(
        makeStore(),
        createBranchStateController(),
        BASE_VIEWPORT,
        BASE_DIMENSIONS
      )
    );
    const expected = inThread.container.innerHTML;
    inThread.unmount();
    expect(expected).toContain('data-branch-id="main-id"');

    const worker = new FakeWorker();
    vi.stubGlobal("Worker", class {});
    setGraphLayoutWorkerFactory(() => worker);
    const viaWorker = render(
      graphElement(
        makeStore(),
        createBranchStateController(),
        BASE_VIEWPORT,
        BASE_DIMENSIONS
      )
    );
    expect(worker.builds().length).toBeGreaterThan(0);
    await act(async () => worker.answer());
    expect(worker.requests.some((request) => request.type === "applied")).toBe(
      true
    );
    expect(withoutReactIds(viaWorker.container.innerHTML)).toBe(
      withoutReactIds(expected)
    );
  });
});
