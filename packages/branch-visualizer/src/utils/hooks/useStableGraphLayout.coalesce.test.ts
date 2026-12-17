// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

/**
 * @vitest-environment jsdom
 */
import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { act, renderHook } from "@testing-library/react";

import { useStableGraphLayout } from "./useStableGraphLayout";
import * as graphLayoutModule from "../graph/graphLayout";
import { materializeGraphView } from "../graph/graphView";

import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";

const makeBranch = (id: string, created: number): IBranchListEntry => ({
  id,
  name: id,
  location: LoreBranchLocation.LOCAL,
  category: "default",
  latest: "",
  stack: [],
  creator: "user-1",
  created,
  isCurrent: false,
  displayName: id,
  archived: false,
});

const makeRevision = (revision: string, branch: string): IRevisionData =>
  ({
    revision,
    revisionNumber: 1,
    parent: ["", ""],
    metadata: {
      branch,
      timestamp: 1700000000,
      message: revision,
      "committed-by": "user-1",
      "created-by": "user-1",
      "reviewed-by": "",
      "merged-by": "",
      "change-request": "",
      "status-checks": "",
    } as IRevisionMetadata,
  }) as IRevisionData;

const build = (count: number) => {
  const branches = Array.from({ length: count }, (_, i) =>
    makeBranch(`b${i}`, i)
  );
  const revisions = branches.map((b) => makeRevision(`r-${b.id}`, b.id));
  return { branches, revisions };
};

describe("useStableGraphLayout coalescing", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("collapses a burst of arrival ticks into one leading and one trailing rebuild", () => {
    vi.useFakeTimers();
    const actual = graphLayoutModule.buildGraphLayout;
    const spy = vi
      .spyOn(graphLayoutModule, "buildGraphLayout")
      .mockImplementation((...args) => {
        vi.advanceTimersByTime(100);
        return actual(...args);
      });

    const { revisions } = build(20);
    const branches = build(20).branches;
    const { result, rerender } = renderHook(
      ({ n }: { n: number }) =>
        useStableGraphLayout(revisions.slice(0, n), branches, null),
      { initialProps: { n: 1 } }
    );
    expect(spy).toHaveBeenCalledTimes(1);

    for (let n = 2; n <= 10; n++) rerender({ n });
    // Later ticks were held back while the previous build was still "hot".
    expect(spy.mock.calls.length).toBeLessThan(4);

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    const callsAfterSettle = spy.mock.calls.length;
    expect(callsAfterSettle).toBeLessThan(5);
    expect(
      Object.keys(materializeGraphView(result.current).nodes).length
    ).toBeGreaterThanOrEqual(10);
  });

  it("does not rebuild per tick for 2000 branches and stays fast", () => {
    vi.useFakeTimers();
    const actual = graphLayoutModule.buildGraphLayout;
    const spy = vi
      .spyOn(graphLayoutModule, "buildGraphLayout")
      .mockImplementation((...args) => {
        vi.advanceTimersByTime(50);
        return actual(...args);
      });
    const { branches, revisions } = build(2000);
    const start = performance.now();
    const { result, rerender } = renderHook(
      ({ n }: { n: number }) =>
        useStableGraphLayout(revisions.slice(0, n), branches, null),
      { initialProps: { n: 200 } }
    );
    const ticks = 9;
    for (let n = 400; n <= 200 * (ticks + 1); n += 200) rerender({ n });

    expect(spy.mock.calls.length).toBeLessThan(ticks + 1);
    expect(performance.now() - start).toBeLessThan(15000);

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    const revisionIds = Object.keys(
      materializeGraphView(result.current).nodes
    ).filter((id) => id.startsWith("r-"));
    expect(revisionIds).toHaveLength(200 * (ticks + 1));
  });

  it("applies immediately when sourceKey changes even if branch and revision counts grow", () => {
    vi.useFakeTimers();
    const actual = graphLayoutModule.buildGraphLayout;
    const spy = vi
      .spyOn(graphLayoutModule, "buildGraphLayout")
      .mockImplementation((...args) => {
        vi.advanceTimersByTime(100);
        return actual(...args);
      });

    const repoA = build(2);
    const repoB = build(5);
    const { result, rerender } = renderHook(
      ({
        revs,
        brs,
        sourceKey,
      }: {
        revs: IRevisionData[];
        brs: IBranchListEntry[];
        sourceKey: string;
      }) =>
        useStableGraphLayout(
          revs,
          brs,
          null,
          undefined,
          undefined,
          undefined,
          null,
          null,
          false,
          null,
          sourceKey
        ),
      {
        initialProps: {
          revs: repoA.revisions,
          brs: repoA.branches,
          sourceKey: "repo-a",
        },
      }
    );
    expect(spy).toHaveBeenCalledTimes(1);

    rerender({
      revs: repoB.revisions,
      brs: repoB.branches,
      sourceKey: "repo-b",
    });
    expect(spy).toHaveBeenCalledTimes(2);
    expect(materializeGraphView(result.current).nodes["r-b4"]).toBeDefined();
  });
});
