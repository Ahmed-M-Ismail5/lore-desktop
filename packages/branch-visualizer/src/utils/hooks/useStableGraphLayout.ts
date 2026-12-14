// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useReducer, useRef, useState } from "react";

import { buildGraphLayout } from "../graph/graphLayout";
import { getGraphLayoutClient } from "../graph/graphLayoutClient";
import { recordGraphLayoutBuilt } from "../revisionFetchTelemetry";

import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { ICurrentUser } from "../../state/selectors/selectUsers";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

// Wait this many times the last build duration between layout rebuilds, so a
// bulk load spends at most ~1/(1+factor) of the main thread on layout.
export const LAYOUT_THROTTLE_FACTOR = 3;
export const LAYOUT_THROTTLE_MAX_MS = 2000;

interface ILayoutData {
  revisions: IRevisionData[];
  branches: IBranchListEntry[];
  edgeOnlyRevisions?: Record<string, IRevisionData>;
  archivedBranches?: Record<string, LoreBranchListEntryEventData>;
}

// Leading edge applies at once after a quiet period; changes arriving faster
// than the adaptive interval collapse into one trailing apply of the latest.
const useCoalescedLayoutData = (
  data: ILayoutData,
  lastBuildMsRef: { current: number },
  sourceKey: unknown
): ILayoutData => {
  const appliedRef = useRef(data);
  const lastAppliedAtRef = useRef(Number.NEGATIVE_INFINITY);
  const lastSourceKeyRef = useRef(sourceKey);
  const [, forceRender] = useReducer((n: number) => n + 1, 0);

  const interval = Math.min(
    LAYOUT_THROTTLE_MAX_MS,
    lastBuildMsRef.current * LAYOUT_THROTTLE_FACTOR
  );
  const elapsed = performance.now() - lastAppliedAtRef.current;
  const prev = appliedRef.current;
  const sourceChanged = !Object.is(lastSourceKeyRef.current, sourceKey);
  // Only growth within the same repository and filter is bulk streaming;
  // repo switches, filter changes, and shrinks apply immediately.
  const isGrowth =
    !sourceChanged &&
    (data.revisions.length > prev.revisions.length ||
      data.branches.length > prev.branches.length);
  if (sourceChanged || (prev !== data && (!isGrowth || elapsed >= interval))) {
    appliedRef.current = data;
    lastAppliedAtRef.current = performance.now();
    lastSourceKeyRef.current = sourceKey;
  }

  const stale = appliedRef.current !== data;
  useEffect(() => {
    if (!stale) return;
    const wait = Math.max(
      0,
      interval - (performance.now() - lastAppliedAtRef.current)
    );
    const timer = setTimeout(() => {
      appliedRef.current = data;
      lastAppliedAtRef.current = performance.now();
      lastSourceKeyRef.current = sourceKey;
      forceRender();
    }, wait);
    return () => clearTimeout(timer);
  }, [stale, data, interval, sourceKey]);

  return appliedRef.current;
};

export const useStableGraphLayout = (
  revisions: IRevisionData[],
  branches: IBranchListEntry[],
  currentUser: ICurrentUser | null,
  edgeOnlyRevisions?: Record<string, IRevisionData>,
  archivedBranches?: Record<string, LoreBranchListEntryEventData>,
  revealedArchivedBranchIds?: string[],
  syncedBranchId?: string | null,
  currentRevisionId?: string | null,
  reuseLanes = false,
  layoutAnchorNodeId: string | null = null,
  sourceKey?: unknown
) => {
  const previousPositionsRef = useRef<Record<string, number>>({});
  const lastBuildMsRef = useRef(0);

  const liveData = useMemo(
    () => ({ revisions, branches, edgeOnlyRevisions, archivedBranches }),
    [revisions, branches, edgeOnlyRevisions, archivedBranches]
  );
  const data = useCoalescedLayoutData(liveData, lastBuildMsRef, sourceKey);

  // Null in environments without Worker (jsdom, unit tests): build in-thread.
  const [workerFailed, setWorkerFailed] = useState(false);
  const client = useMemo(
    () => (workerFailed ? null : getGraphLayoutClient()),
    [workerFailed]
  );

  const buildInThread = (
    layoutData: ILayoutData,
    previousPositions: Record<string, number>
  ) => {
    const start = performance.now();
    const layout = buildGraphLayout(
      layoutData.revisions,
      layoutData.branches,
      currentUser,
      layoutData.edgeOnlyRevisions,
      previousPositions,
      layoutData.archivedBranches,
      revealedArchivedBranchIds,
      syncedBranchId ?? null,
      currentRevisionId ?? null,
      { reuseLanes, anchorNodeId: layoutAnchorNodeId ?? undefined }
    );
    lastBuildMsRef.current = performance.now() - start;
    recordGraphLayoutBuilt(lastBuildMsRef.current);
    return layout;
  };

  const layoutDeps = [
    data,
    currentUser,
    revealedArchivedBranchIds,
    syncedBranchId,
    currentRevisionId,
    reuseLanes,
    layoutAnchorNodeId,
  ];

  const inThreadStructure = useMemo(
    () => (client ? null : buildInThread(data, previousPositionsRef.current)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, ...layoutDeps]
  );

  const [workerResult, setWorkerResult] = useState<{
    sourceKey: unknown;
    layout: ReturnType<typeof buildGraphLayout>;
  } | null>(null);
  const workerStructure =
    workerResult && Object.is(workerResult.sourceKey, sourceKey)
      ? workerResult.layout
      : null;

  const latestSourceKeyRef = useRef(sourceKey);
  latestSourceKeyRef.current = sourceKey;
  const nextRequestSeqRef = useRef(0);
  const appliedRequestSeqRef = useRef(-1);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Results are not dropped when a newer request supersedes them: while
  // revisions stream in faster than a build takes, every request is
  // superseded before it lands, and dropping them would hold the graph on the
  // pending layout until streaming stops. A result applies if it is for the
  // current source and nothing requested after it has landed yet.
  useEffect(() => {
    if (!client) return;
    const seq = nextRequestSeqRef.current++;
    const start = performance.now();
    const requestSourceKey = sourceKey;
    const isApplicable = () =>
      mountedRef.current &&
      Object.is(latestSourceKeyRef.current, requestSourceKey) &&
      seq > appliedRequestSeqRef.current;
    const apply = (layout: ReturnType<typeof buildGraphLayout>) => {
      appliedRequestSeqRef.current = seq;
      setWorkerResult({ sourceKey: requestSourceKey, layout });
    };
    client
      .build([
        data.revisions,
        data.branches,
        currentUser,
        data.edgeOnlyRevisions,
        previousPositionsRef.current,
        data.archivedBranches,
        revealedArchivedBranchIds,
        syncedBranchId ?? null,
        currentRevisionId ?? null,
        { reuseLanes, anchorNodeId: layoutAnchorNodeId ?? undefined },
      ])
      .then(
        (layout) => {
          if (!layout) return;
          lastBuildMsRef.current = performance.now() - start;
          recordGraphLayoutBuilt(lastBuildMsRef.current);
          if (isApplicable()) apply(layout);
        },
        () => {
          if (!mountedRef.current) return;
          if (client.isBroken()) {
            setWorkerFailed(true);
            return;
          }
          if (isApplicable()) {
            apply(buildInThread(data, previousPositionsRef.current));
          }
        }
      );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, sourceKey, ...layoutDeps]);

  // Until the first worker result lands, the empty-revision layout keeps
  // branch lanes available without a full build on the main thread.
  const pendingStructure = useMemo(
    () =>
      client && !workerStructure
        ? buildGraphLayout([], data.branches, currentUser)
        : null,
    [client, workerStructure, data.branches, currentUser]
  );

  const graphStructure = (inThreadStructure ??
    workerStructure ??
    pendingStructure) as ReturnType<typeof buildGraphLayout>;

  useEffect(() => {
    const next: Record<string, number> = {};
    for (const node of Object.values(graphStructure.nodes)) {
      next[node.id] = node.x;
    }
    previousPositionsRef.current = next;
  }, [graphStructure.nodes]);

  return graphStructure;
};
