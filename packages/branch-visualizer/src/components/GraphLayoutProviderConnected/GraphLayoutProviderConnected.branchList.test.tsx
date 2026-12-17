// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { configureStore } from "@reduxjs/toolkit";
import { act, render } from "@testing-library/react";
import { Provider } from "react-redux";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GraphLayoutProviderConnected,
  useGraphLayoutContext,
} from "./GraphLayoutProviderConnected";
import { selectBranches } from "../../state/selectors/selectBranches";
import {
  loreBranchListEntry,
  remoteBranchTipPushed,
} from "../../state/slices/branchesSlice";
import { loreUserInfoEntry } from "../../state/slices/usersSlice";
import { rootReducer } from "../../state/store";
import { FakeWorker } from "../../utils/graph/__tests__/fakeLayoutWorker";
import { setGraphLayoutWorkerFactory } from "../../utils/graph/graphLayoutClient";
import { sameBranchList } from "../../utils/hooks/useContentStableBranches";

import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IGraphView } from "../../utils/graph/graphView";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

const entry = (
  id: string,
  overrides: Partial<LoreBranchListEntryEventData> = {}
) =>
  ({
    id,
    name: id,
    category: "",
    latest: "",
    stack: [],
    creator: "user-1",
    created: id === "main-id" ? 1000 : 2000,
    isCurrent: id === "main-id",
    location: LoreBranchLocation.REMOTE,
    archived: false,
    ...overrides,
  }) as unknown as LoreBranchListEntryEventData;

const ViewProbe = ({ views }: { views: IGraphView[] }) => {
  const view = useGraphLayoutContext();
  if (views[views.length - 1] !== view) views.push(view);
  return null;
};

const setup = async () => {
  const worker = new FakeWorker();
  vi.stubGlobal("Worker", class {});
  setGraphLayoutWorkerFactory(() => worker);
  const store = configureStore({ reducer: rootReducer });
  store.dispatch(loreBranchListEntry(entry("main-id")));
  store.dispatch(loreBranchListEntry(entry("feature-id")));
  const views: IGraphView[] = [];
  render(
    <Provider store={store}>
      <GraphLayoutProviderConnected>
        <ViewProbe views={views} />
      </GraphLayoutProviderConnected>
    </Provider>
  );
  await act(async () => worker.answer());
  return { worker, store, views };
};

describe("GraphLayoutProviderConnected branch list", () => {
  afterEach(() => {
    setGraphLayoutWorkerFactory(null);
    vi.unstubAllGlobals();
  });

  it("does not rebuild for a new branch array with the same entries", async () => {
    const { worker, store, views } = await setup();
    const builds = worker.builds().length;
    const view = views[views.length - 1];
    const before = selectBranches(store.getState());

    await act(async () => {
      store.dispatch(loreUserInfoEntry({ id: "user-2", name: "Someone" }));
    });
    await act(async () => worker.answer());

    expect(selectBranches(store.getState())).not.toBe(before);
    expect(worker.builds()).toHaveLength(builds);
    expect(views[views.length - 1]).toBe(view);
  });

  it("rebuilds when an entry changes", async () => {
    const { worker, store, views } = await setup();
    const builds = worker.builds().length;

    await act(async () => {
      store.dispatch(
        remoteBranchTipPushed({ branchId: "feature-id", revisionId: "r9" })
      );
    });
    await act(async () => worker.answer());

    expect(worker.builds().length).toBeGreaterThan(builds);
    expect(
      views[views.length - 1].branches.find((b) => b.id === "feature-id")
        ?.latest
    ).toBe("r9");
  });

  it("rebuilds when a branch is added", async () => {
    const { worker, store, views } = await setup();
    const builds = worker.builds().length;

    await act(async () => {
      store.dispatch(loreBranchListEntry(entry("other-id")));
    });
    await act(async () => worker.answer());

    expect(worker.builds().length).toBeGreaterThan(builds);
    expect(views[views.length - 1].branches.map((b) => b.id)).toContain(
      "other-id"
    );
  });
});

describe("sameBranchList", () => {
  const listed = (overrides: Partial<IBranchListEntry> = {}) =>
    ({
      ...entry("feature-id"),
      displayName: "feature",
      ...overrides,
    }) as IBranchListEntry;

  it("matches entries equal field by field, stack included", () => {
    const stack = [{ branch: "main-id", revision: "r1" }];
    expect(
      sameBranchList(
        [listed({ stack: [...stack] } as Partial<IBranchListEntry>)],
        [listed({ stack: [{ ...stack[0] }] } as Partial<IBranchListEntry>)]
      )
    ).toBe(true);
  });

  it.each([
    ["a scalar field", { latest: "r9" }],
    ["the display name", { displayName: "renamed" }],
    ["a branch point", { stack: [{ branch: "main-id", revision: "r2" }] }],
  ])("tells lists apart by %s", (_label, overrides) => {
    expect(
      sameBranchList(
        [
          listed({
            stack: [{ branch: "main-id", revision: "r1" }],
          } as Partial<IBranchListEntry>),
        ],
        [
          listed({
            stack: [{ branch: "main-id", revision: "r1" }],
            ...overrides,
          } as Partial<IBranchListEntry>),
        ]
      )
    ).toBe(false);
  });

  it("tells lists apart by order and length", () => {
    const main = listed({ id: "main-id" });
    const feature = listed();
    expect(sameBranchList([main, feature], [feature, main])).toBe(false);
    expect(sameBranchList([main], [main, feature])).toBe(false);
  });
});
