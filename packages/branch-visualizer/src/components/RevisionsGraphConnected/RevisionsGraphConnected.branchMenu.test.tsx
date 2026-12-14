// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, fireEvent, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { RevisionsGraphConnected } from "./RevisionsGraphConnected";
import {
  archivedBranchInfoReceived,
  branchArchived,
  hideArchivedBranches,
  loreBranchListEntry,
  viewedBranchChanged,
  visibleArchivedBranchesReceived,
} from "../../state/slices/branchesSlice";
import { setFilter } from "../../state/slices/filtersSlice";
import { loreRevisionHistoryBatch } from "../../state/slices/revisionsSlice";
import { rootReducer } from "../../state/store";
import { BranchCategory } from "../../types/types";
import { createBranchStateController } from "../../utils/graph/branchStateController";
import { GraphLayoutProviderConnected } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { RootState } from "../../state/store";
import type {
  BranchLabelClickHandler,
  BranchLabelClickContext,
  ClickContext,
  EdgeClickContext,
  MenuRenderFunction,
  RevisionSelectedHandler,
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
  onRevisionSelected,
  onMenuTrigger = () => null,
  fitNodesInViewport = vi.fn(),
  store = makeStore(),
  controller = createBranchStateController(),
  viewport = { x: 400, y: 300, scale: 1 },
}: {
  onBranchLabelClick?: BranchLabelClickHandler;
  onRevisionSelected?: RevisionSelectedHandler;
  onMenuTrigger?: MenuRenderFunction;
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
              onMenuTrigger={onMenuTrigger}
              onMenuStateChange={vi.fn()}
              onRevisionSelected={onRevisionSelected}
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

type BranchContext = BranchLabelClickContext | EdgeClickContext;

const setup = (
  extra: { onBranchLabelClick?: BranchLabelClickHandler } = {}
) => {
  const contexts: BranchContext[] = [];
  const onMenuTrigger = vi.fn((context: ClickContext) => {
    contexts.push(context as BranchContext);
    return null;
  });
  const onRevisionSelected = vi.fn();
  const store = makeStore();
  const { container } = renderGraph({
    store,
    onMenuTrigger,
    onRevisionSelected,
    ...extra,
  });
  const last = () => contexts[contexts.length - 1];
  return { store, container, onRevisionSelected, last };
};

const edgeHitTarget = (container: HTMLElement, branchId: string) => {
  const target = container.querySelector(
    `[data-branch-id="${branchId}"] .edge-hit`
  );
  if (!target) throw new Error(`edge for ${branchId} not found`);
  return target;
};

describe("RevisionsGraphConnected branch menu viewBranch", () => {
  beforeAll(() => {
    Object.defineProperty(SVGElement.prototype, "getComputedTextLength", {
      value: () => 40,
      configurable: true,
    });
  });

  it("a label menu views the branch like a left-click and reports it as viewed afterwards", () => {
    const onBranchLabelClick = vi.fn();
    const { store, container, onRevisionSelected, last } = setup({
      onBranchLabelClick,
    });
    const label = labelHitTarget(container, "feature");

    fireEvent.contextMenu(label);
    expect(last().isViewedBranch).toBe(false);
    expect(onRevisionSelected).not.toHaveBeenCalled();

    const context = last();
    act(() => context.viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBe("b3");
    expect(selectedLanes(container)).toEqual(["b3"]);
    expect(pulsingBranches(container)).toEqual(["b3"]);
    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b3",
      revisionId: null,
    });
    expect(onBranchLabelClick).toHaveBeenCalledWith("b3");

    fireEvent.contextMenu(label);
    expect(last().isViewedBranch).toBe(true);
  });

  it("a lane menu views the branch", () => {
    const { store, container, onRevisionSelected, last } = setup();

    fireEvent.contextMenu(edgeHitTarget(container, "b3"));
    expect(last().isViewedBranch).toBe(false);
    const context = last();
    act(() => context.viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBe("b3");
    expect(selectedLanes(container)).toEqual(["b3"]);
    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b3",
      revisionId: null,
    });
    fireEvent.contextMenu(edgeHitTarget(container, "b3"));
    expect(last().isViewedBranch).toBe(true);
  });

  it("views a revealed archived branch", () => {
    const { store, container, onRevisionSelected, last } = setup();

    fireEvent.contextMenu(labelHitTarget(container, "archived-feature"));
    expect(last().isRevealedArchived).toBe(true);
    const context = last();
    act(() => context.viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBe("b2");
    expect(selectedLanes(container)).toEqual(["b2"]);
    expect(onRevisionSelected).toHaveBeenCalledWith({
      branchId: "b2",
      revisionId: null,
    });
  });

  it("calling it for the already viewed branch keeps it viewed", () => {
    const { store, container, last } = setup();
    const label = labelHitTarget(container, "feature");
    fireEvent.contextMenu(label);
    const context = last();
    act(() => context.viewBranch());
    act(() => context.viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBe("b3");
  });

  it("does nothing for a personal branch shown before the current user is known", () => {
    const store = makeStore();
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
          name: "personal",
          category: BranchCategory.PERSONAL,
          latest: "p1",
          stack: [{ branch: "b1", revision: "r1" }],
          created: 1003,
        })
      )
    );
    store.dispatch(
      loreRevisionHistoryBatch({ entries: [revision("p1", 4, "r1", "b4")] })
    );
    const contexts: BranchContext[] = [];
    const onBranchLabelClick = vi.fn();
    const onRevisionSelected = vi.fn();
    const { container } = renderGraph({
      store,
      onBranchLabelClick,
      onRevisionSelected,
      onMenuTrigger: (context: ClickContext) => {
        contexts.push(context as BranchContext);
        return null;
      },
    });

    fireEvent.contextMenu(edgeHitTarget(container, "b4"));
    act(() => contexts[contexts.length - 1].viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBeNull();
    expect(selectedLanes(container)).toEqual([]);
    expect(pulsingBranches(container)).toEqual([]);
    expect(onBranchLabelClick).not.toHaveBeenCalled();
    expect(onRevisionSelected).not.toHaveBeenCalled();
  });

  it("does not preview a deleted branch from a retained menu context", () => {
    const onBranchLabelClick = vi.fn();
    const { store, container, onRevisionSelected, last } = setup({
      onBranchLabelClick,
    });
    fireEvent.contextMenu(labelHitTarget(container, "feature"));
    const context = last();
    act(() => {
      store.dispatch(branchArchived("b3"));
    });

    act(() => context.viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBeNull();
    expect(onRevisionSelected).not.toHaveBeenCalled();
    expect(onBranchLabelClick).not.toHaveBeenCalled();
  });

  it("anchors a label-menu preview when leaving a temporary archive reveal", () => {
    const { store, container, last } = setup();
    act(() => {
      store.dispatch(hideArchivedBranches({ branchIds: ["b2"] }));
      store.dispatch(viewedBranchChanged("b2"));
    });
    expect(store.getState().branchesSlice.layoutAnchorNodeId).toBeNull();

    fireEvent.contextMenu(labelHitTarget(container, "feature"));
    const context = last();
    act(() => context.viewBranch());

    expect(store.getState().branchesSlice.viewedBranchId).toBe("b3");
    expect(store.getState().branchesSlice.layoutAnchorNodeId).toBe("label:b3");
  });
});
