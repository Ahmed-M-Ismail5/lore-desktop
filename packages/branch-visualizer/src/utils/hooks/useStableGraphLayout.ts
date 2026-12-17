// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useReducer, useRef, useState } from "react";

import { encodeLayout } from "../graph/compactLayout";
import { DEFAULT_LABEL_INTERVAL } from "../graph/constants";
import { buildGraphLayout } from "../graph/graphLayout";
import { getGraphLayoutClient } from "../graph/graphLayoutClient";
import { GraphLayoutEngine } from "../graph/graphLayoutEngine";
import { GraphLayoutSession } from "../graph/graphLayoutSession";
import { createGraphView, positionsOf } from "../graph/graphView";
import { recordGraphLayoutBuilt } from "../revisionFetchTelemetry";
import { resetRefOnCleanup } from "./useStableCallback";

import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { ICurrentUser } from "../../state/selectors/selectUsers";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { GraphLayoutClient } from "../graph/graphLayoutClient";
import type {
  ILayoutBuildMessage,
  ILayoutBuildParams,
  TLayoutResponse,
} from "../graph/graphLayoutEngine";
import type { ILayoutData } from "../graph/graphLayoutSession";
import type { IGraphView, IRevisionTable } from "../graph/graphView";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

// Wait this many times the last build duration between layout rebuilds, so a
// bulk load spends at most ~1/(1+factor) of the main thread on layout.
export const LAYOUT_THROTTLE_FACTOR = 3;
export const LAYOUT_THROTTLE_MAX_MS = 2000;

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

const DEFAULT_LABEL_INTERVAL_REF = { current: DEFAULT_LABEL_INTERVAL };

// Built outside the hook so the cleanup keeps only these two alive, not the
// render (and its graph view) that registered it.
const releaseOnCleanup =
  (client: GraphLayoutClient, session: GraphLayoutSession) => () => {
    client.release(session.id);
    session.forceReset("worker");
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
  sourceKey?: unknown,
  labelIntervalRef: { current: number } = DEFAULT_LABEL_INTERVAL_REF
): IGraphView => {
  // The last applied layout; the next build keeps its x positions.
  const appliedViewRef = useRef<IGraphView | null>(null);
  const lastBuildMsRef = useRef(0);
  const [session] = useState(() => new GraphLayoutSession());
  const threadEngineRef = useRef<GraphLayoutEngine | null>(null);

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

  const params = (): ILayoutBuildParams => ({
    currentUser,
    revealedArchivedBranchIds,
    syncedBranchId: syncedBranchId ?? null,
    currentRevisionId: currentRevisionId ?? null,
    reuseLanes,
    anchorNodeId: layoutAnchorNodeId ?? undefined,
    labelInterval: labelIntervalRef.current,
  });

  const previousPositions = (
    receiver: "worker" | "thread",
    inline: boolean
  ): ILayoutBuildMessage["previousPositions"] => {
    const view = appliedViewRef.current;
    if (!view) return { inline: {} };
    // An unseeded receiver (first build, or after release) may no longer
    // hold the applied version.
    if (!inline && view.source === receiver && session.isSeeded(receiver)) {
      return { version: view.version };
    }
    return { inline: positionsOf(view) };
  };

  const recordBuild = (start: number) => {
    lastBuildMsRef.current = performance.now() - start;
    recordGraphLayoutBuilt(lastBuildMsRef.current);
  };

  const toView = (
    response: Extract<TLayoutResponse, { type: "layout" }>,
    table: IRevisionTable,
    layoutBranches: IBranchListEntry[],
    source: "worker" | "thread"
  ) =>
    createGraphView(
      response.compact,
      response.summary,
      layoutBranches,
      table,
      response.version,
      source,
      appliedViewRef.current
    );

  const buildInThread = (layoutData: ILayoutData): IGraphView => {
    const engine = (threadEngineRef.current ??= new GraphLayoutEngine());
    const start = performance.now();
    const send = (inline: boolean) => {
      const { message, table } = session.message(
        "thread",
        sourceKey,
        layoutData,
        params(),
        previousPositions("thread", inline)
      );
      return { response: engine.build({ ...message, id: 0 }).response, table };
    };
    let sent = send(false);
    if (sent.response.type === "resync") {
      session.forceReset("thread");
      sent = send(true);
    }
    if (sent.response.type !== "layout") {
      throw new Error("Graph layout engine did not build");
    }
    recordBuild(start);
    return toView(sent.response, sent.table, layoutData.branches, "thread");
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

  const inThreadView = useMemo(
    () => (client ? null : buildInThread(data)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [client, ...layoutDeps]
  );

  const [workerResult, setWorkerResult] = useState<{
    sourceKey: unknown;
    view: IGraphView;
  } | null>(null);
  const workerView =
    workerResult && Object.is(workerResult.sourceKey, sourceKey)
      ? workerResult.view
      : null;

  const latestSourceKeyRef = useRef(sourceKey);
  latestSourceKeyRef.current = sourceKey;
  const nextRequestSeqRef = useRef(0);
  const appliedRequestSeqRef = useRef(-1);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return resetRefOnCleanup(mountedRef, false);
  }, []);

  // The worker is shared by every mounted visualizer; free this one's state.
  useEffect(() => {
    if (!client) return;
    return releaseOnCleanup(client, session);
  }, [client, session]);

  // The client keeps one build in flight per session and sends only the
  // newest waiting one, but a result that lands is applied even if newer
  // requests are pending: while revisions stream in faster than a build
  // takes, waiting for the newest would hold the graph on the pending layout
  // until streaming stops. A result applies if it is for the current source
  // and nothing requested after it has landed yet.
  useEffect(() => {
    if (!client) return;
    const seq = nextRequestSeqRef.current++;
    const requestSourceKey = sourceKey;
    const layoutData = data;
    const isApplicable = () =>
      mountedRef.current &&
      Object.is(latestSourceKeyRef.current, requestSourceKey) &&
      seq > appliedRequestSeqRef.current;
    // An older request's reset would be sent after the newest request's
    // delta and supersede it with older data; the newest request answers too
    // and resets itself if it must.
    const isNewest = () => seq === nextRequestSeqRef.current - 1;
    const apply = (view: IGraphView) => {
      appliedRequestSeqRef.current = seq;
      setWorkerResult({ sourceKey: requestSourceKey, view });
    };
    const send = (inline: boolean) => {
      let table: IRevisionTable | null = null;
      let start = 0;
      client
        .build(session.id, () => {
          start = performance.now();
          const prepared = session.message(
            "worker",
            requestSourceKey,
            layoutData,
            params(),
            previousPositions("worker", inline)
          );
          table = prepared.table;
          return prepared.message;
        })
        .then(
          (response) => {
            if (!response) return;
            if (response.type === "resync") {
              if (!isApplicable() || !isNewest()) return;
              session.forceReset("worker");
              send(true);
              return;
            }
            recordBuild(start);
            // Starting the queued build can break the client before this
            // reply resolves; the fallback has already dropped worker views.
            if (isApplicable() && !client.isBroken()) {
              apply(
                toView(
                  response,
                  table as IRevisionTable,
                  layoutData.branches,
                  "worker"
                )
              );
            }
          },
          () => {
            if (!mountedRef.current) return;
            if (client.isBroken()) {
              // appliedViewRef still seeds the first in-thread build's positions.
              setWorkerResult(null);
              setWorkerFailed(true);
              return;
            }
            if (isApplicable()) apply(buildInThread(layoutData));
          }
        );
    };
    send(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, sourceKey, ...layoutDeps]);

  // Until the first worker result lands, the empty-revision layout keeps
  // branch lanes available without a full build on the main thread.
  const pendingView = useMemo(() => {
    if (!client || workerView) return null;
    const layout = buildGraphLayout([], data.branches, currentUser);
    const { compact, summary } = encodeLayout(
      layout,
      () => -1,
      data.branches.length,
      labelIntervalRef.current
    );
    return createGraphView(
      compact,
      summary,
      data.branches,
      null,
      -1,
      "pending",
      appliedViewRef.current
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, workerView, data.branches, currentUser]);

  const graphView = (inThreadView ?? workerView ?? pendingView) as IGraphView;

  useEffect(() => {
    appliedViewRef.current = graphView;
    if (graphView.source === "worker") {
      client?.markApplied(session.id, graphView.version);
    }
    if (graphView.source === "thread") {
      threadEngineRef.current?.markApplied(graphView.version);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graphView]);

  return graphView;
};
