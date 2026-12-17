// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import { ArchiveIcon } from "./ArchiveIcon";
import { BranchGroup } from "./BranchGroup";
import { BranchLabel } from "./BranchLabel";
import { GraphEdge } from "./GraphEdge";
import { GraphNode } from "./GraphNode";
import { NODE_INTERACTIVE_CLASS, graphRootClass } from "./graphStyles";
import { layerGroups } from "./layerGroups";
import i18nInstance from "../../config/i18n";
import { progressiveLoadRequested } from "../../state/actions/progressiveLoad";
import { useAppDispatch, useAppSelector } from "../../state/hooks";
import { selectAllBranchesFullyLoaded } from "../../state/selectors/selectAllBranchesFullyLoaded";
import { selectAllBranchRevisionsLoaded } from "../../state/selectors/selectAllBranchRevisionsLoaded";
import {
  selectBranches,
  selectCurrentBranchId,
  selectPushedRevisionsForCurrentBranch,
} from "../../state/selectors/selectBranches";
import { selectCurrentBranchRevisionsLoaded } from "../../state/selectors/selectCurrentBranchRevisionsLoaded";
import { selectRevealedArchivedBranchIds } from "../../state/selectors/selectRevealedArchivedBranchIds";
import {
  selectRevisions,
  selectRevisionsById,
} from "../../state/selectors/selectRevisions";
import { selectRewoundRevisionId } from "../../state/selectors/selectRewoundRevisionId";
import { selectCurrentUser } from "../../state/selectors/selectUsers";
import {
  hideArchivedBranches,
  revealArchivedBranches,
  viewedBranchChanged,
} from "../../state/slices/branchesSlice";
import {
  branchLaneSelected,
  clearBranchPulse,
  focusApplied,
  focusRequestDropped,
  setSelection,
} from "../../state/slices/revisionsSlice";
import { ClickContextType } from "../../types/contextMenu";
import { GraphNodeType } from "../../types/types";
import { computeBranchRelationship } from "../../utils/computeBranchRelationship";
import { findEffectiveSyncedBranchId } from "../../utils/findEffectiveSyncedBranchId";
import { getNodeBranchDetails } from "../../utils/getNodeBranchDetails";
import { getRevisionAuthorId } from "../../utils/getRevisionAuthorId";
import {
  createAppearanceCache,
  labelKey,
} from "../../utils/graph/appearance/appearanceCache";
import {
  buildEdgeProps,
  buildLabelNodeProps,
  buildLabelProps,
  buildNodeProps,
} from "../../utils/graph/appearance/elementProps";
import { collectRewoundRevisionIds } from "../../utils/graph/collectRewoundRevisionIds";
import { cullCompactGraph } from "../../utils/graph/compactCull";
import {
  BASE_SCALE,
  DEFAULT_LABEL_INTERVAL,
} from "../../utils/graph/constants";
import {
  CULL_BUFFER_PX,
  cullBoundsForViewport,
  sameCullBounds,
} from "../../utils/graph/cullBounds";
import {
  ARCHIVED_LINEAGE_HEX,
  PERSONAL_BRANCH_HEX,
  stringToColor,
} from "../../utils/graph/getColorFromString";
import {
  branchHeadOf,
  labelsFor,
  lookupNode,
  newestNode,
  newestNodeOfBranch,
} from "../../utils/graph/graphView";
import { isNodeInView } from "../../utils/graph/isNodeInView";
import { notifyRevisionSelected } from "../../utils/graph/notifyRevisionSelected";
import { resolveFocusRequest } from "../../utils/graph/resolveFocusRequest";
import { shouldFitToCurrentTip } from "../../utils/graph/shouldFitToCurrentTip";
import { shouldTriggerProgressiveLoad } from "../../utils/graph/shouldTriggerProgressiveLoad";
import { hasCurrentUserPendingChanges } from "../../utils/hasCurrentUserPendingChanges";
import { useFocusSelection } from "../../utils/hooks/useFocusSelection";
import {
  clearTimerRefOnCleanup,
  resetRefOnCleanup,
  useStableCallback,
} from "../../utils/hooks/useStableCallback";
import { isDefault } from "../../utils/isDefault";
import { isPersonal } from "../../utils/isPersonal";
import {
  useGraphLayoutContext,
  useReportLabelInterval,
} from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { RootState } from "../../state/store";
import type {
  BranchLabelClickHandler,
  ClickContext,
  MenuRenderFunction,
  NodeMenuTrigger,
  MenuState,
  SwitchBranchRequestHandler,
  RevisionSelectedHandler,
} from "../../types/contextMenu";
import type {
  IArchiveIcon,
  IRevisionNode,
  IViewportDimensions,
  TGraphNode,
} from "../../types/types";
import type { IAppearanceContext } from "../../utils/graph/appearance/appearanceCache";
import type { ICullBounds } from "../../utils/graph/culling";
import type { HexColor } from "../../utils/graph/getColorFromString";
import type { IGraphView } from "../../utils/graph/graphView";
import type { IRenderLabelPlacement } from "../../utils/graph/renderTypes";
import type { INodeLookup } from "../../utils/graph/resolveFocusRequest";
import type {
  IFitToViewportOptions,
  IGraphBounds,
  IViewportState,
} from "../../utils/hooks/useViewport";
import type { TFunction } from "i18next";
import type { CSSProperties } from "react";

const getUserInitial = (name: string | undefined): string =>
  !name || name.trim() === "" ? "" : name.trim()[0].toUpperCase();

export interface IRevisionsGraphConnectedProps {
  viewportDimensions: IViewportDimensions;
  viewport: IViewportState;
  fitNodesInViewport: (
    node: TGraphNode | null,
    options?: IFitToViewportOptions
  ) => void | Promise<boolean | void>;
  translateViewport?: (dy: number) => void;
  setGraphBounds: (bounds: IGraphBounds) => void;
  onMenuTrigger?: MenuRenderFunction;
  onSwitchBranchRequest?: SwitchBranchRequestHandler;
  onRevisionSelected?: RevisionSelectedHandler;
  onBranchLabelClick?: BranchLabelClickHandler;
  onMenuStateChange: (state: MenuState | null) => void;
  menuOpen?: boolean;
  nodeMenuTrigger?: NodeMenuTrigger;
}

interface IPanArmed {
  seq: number;
  gestures: number;
}

// Closures built inside the component would share, and so keep alive, the
// render scope they were created in; these hold only their arguments.
const createNodeLookup = (latest: {
  current: { view: IGraphView | null };
}): INodeLookup => ({
  get: (nodeId) => {
    const { view } = latest.current;
    return view ? lookupNode(view, nodeId) : undefined;
  },
  head: (branchId) => {
    const { view } = latest.current;
    return view ? branchHeadOf(view, branchId) : undefined;
  },
});

const createTranslate =
  (t: TFunction) => (key: string, options?: { name: string }) =>
    t(key, options);

const createViewBranch =
  (
    viewBranchFromGraph: (
      branchId: string,
      viaLabel: boolean,
      anchorNodeId?: string
    ) => void,
    branchId: string,
    anchorNodeId: string | undefined
  ) =>
  () =>
    viewBranchFromGraph(branchId, false, anchorNodeId);

const isOtherUsersPersonal = (
  branchId: string,
  branchesById: Record<string, IBranchListEntry>,
  archivedBranches: RootState["branchesSlice"]["archivedBranches"],
  currentUser: ReturnType<typeof selectCurrentUser>
): boolean => {
  if (!currentUser) return false;
  const branch =
    branchesById[branchId] ??
    (Object.prototype.hasOwnProperty.call(archivedBranches, branchId)
      ? archivedBranches[branchId]
      : undefined);
  if (!branch) return false;
  return isPersonal(branch) && branch.creator !== currentUser.id;
};

const NODE_PREVIEW_DELAY_MS = 500;
const LABEL_DOUBLE_CLICK_WINDOW_MS = 400;
const FOCUS_WAIT_MS = 5000;

export const RevisionsGraphConnected = ({
  viewportDimensions,
  viewport,
  fitNodesInViewport,
  translateViewport,
  setGraphBounds,
  onMenuTrigger,
  onSwitchBranchRequest,
  onRevisionSelected,
  onBranchLabelClick,
  onMenuStateChange,
  menuOpen,
  nodeMenuTrigger = "click",
}: IRevisionsGraphConnectedProps) => {
  const dispatch = useAppDispatch();
  const branches = useAppSelector(selectBranches);
  const revisions = useAppSelector(selectRevisions);
  const users = useAppSelector((state) => state.usersSlice.list);
  const selectedRevisionId = useAppSelector(
    (state) => state.revisionsSlice.selectedRevisionId
  );
  const selectedBranchId = useAppSelector(
    (state) => state.revisionsSlice.selectedBranchId
  );
  const currentUser = useAppSelector(selectCurrentUser);
  const currentBranchId = useAppSelector(selectCurrentBranchId);
  const pushedRevisionsMap = useAppSelector(
    selectPushedRevisionsForCurrentBranch
  );
  const allRevisionsLoaded = useAppSelector(selectAllBranchRevisionsLoaded);
  const currentBranchLoaded = useAppSelector(
    selectCurrentBranchRevisionsLoaded
  );
  const allBranchesFullyLoaded = useAppSelector(selectAllBranchesFullyLoaded);
  const progressiveLoadStatus = useAppSelector(
    (state: RootState) => state.revisionsSlice.progressiveLoadStatus
  );
  const graphVisible = useAppSelector(
    (state: RootState) => state.revisionsSlice.graphVisible
  );
  const currentRevisionId = useAppSelector(
    (state: RootState) => state.revisionsSlice.currentRevision
  );
  const rewoundRevisionId = useAppSelector(selectRewoundRevisionId);
  const focusRequest = useAppSelector(
    (state: RootState) => state.revisionsSlice.focusRequest
  );
  const revisionLists = useAppSelector(
    (state: RootState) => state.revisionsSlice.list
  );
  const branchList = useAppSelector(
    (state: RootState) => state.branchesSlice.list
  );
  const branchPulse = useAppSelector(
    (state: RootState) => state.revisionsSlice.branchPulse
  );
  const archivedBranches = useAppSelector(
    (state: RootState) => state.branchesSlice.archivedBranches
  );
  const revealedArchivedBranchIds = useAppSelector(
    selectRevealedArchivedBranchIds
  );
  const viewedBranchId = useAppSelector(
    (state: RootState) => state.branchesSlice.viewedBranchId
  );
  const stickyRevealedArchivedBranchIds = useAppSelector(
    (state: RootState) => state.branchesSlice.revealedArchivedBranchIds
  );
  const viewedBranchTemporarilyRevealed =
    viewedBranchId !== null &&
    Object.prototype.hasOwnProperty.call(archivedBranches, viewedBranchId) &&
    !stickyRevealedArchivedBranchIds.includes(viewedBranchId);
  const labelMoveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelLabelMove = useStableCallback(() => {
    if (labelMoveTimerRef.current === null) return;
    clearTimeout(labelMoveTimerRef.current);
    labelMoveTimerRef.current = null;
  });
  useEffect(() => cancelLabelMove, [cancelLabelMove]);
  const focusSeq = useAppSelector((state) => state.revisionsSlice.focusSeq);
  useEffect(cancelLabelMove, [viewedBranchId, focusSeq, cancelLabelMove]);
  const laneYByBranchRef = useRef<Record<string, { laneY: number }> | null>(
    null
  );
  const latestRef = useRef({
    view: null as IGraphView | null,
    viewport,
  });
  const viewportScaleRef = useRef(viewport.scale);
  viewportScaleRef.current = viewport.scale;
  const revealedArchivedBranchIdLookup = useMemo(() => {
    const lookup: Record<string, true> = Object.create(null);
    for (const id of revealedArchivedBranchIds) lookup[id] = true;
    return lookup;
  }, [revealedArchivedBranchIds]);

  const { t } = useTranslation(undefined, { i18n: i18nInstance });

  const effectiveSyncedBranchId = useMemo(
    () =>
      findEffectiveSyncedBranchId(
        currentBranchId,
        (id) => branches.find((b) => b.id === id) ?? archivedBranches[id]
      ),
    [currentBranchId, branches, archivedBranches]
  );

  const graphStructure = useGraphLayoutContext();
  laneYByBranchRef.current = graphStructure.branchRecords;
  latestRef.current = { view: graphStructure, viewport };
  const labelInterval = viewportDimensions.width
    ? viewportDimensions.width / BASE_SCALE
    : DEFAULT_LABEL_INTERVAL;

  useReportLabelInterval(labelInterval);

  const labels = useMemo(
    () => labelsFor(graphStructure, labelInterval),
    [graphStructure, labelInterval]
  );

  const graphBounds = graphStructure.summary.graphBounds;

  // Track previous bounds to avoid unnecessary updates
  const prevBoundsRef = useRef<IGraphBounds | null>(null);

  useEffect(() => {
    if (!graphBounds) return;

    const prev = prevBoundsRef.current;
    if (
      !prev ||
      prev.minX !== graphBounds.minX ||
      prev.maxX !== graphBounds.maxX ||
      prev.minY !== graphBounds.minY ||
      prev.maxY !== graphBounds.maxY
    ) {
      prevBoundsRef.current = graphBounds;
      setGraphBounds(graphBounds);
    }
  }, [graphBounds, setGraphBounds]);

  const targetNodeForFocus = useMemo(() => {
    const activeBranch = branches.find(
      (branch) => branch.id === currentBranchId
    );

    // A branch's label node is one of its nodes, so the newest node of the
    // branch also covers a branch with only a label.
    return (
      (activeBranch
        ? newestNodeOfBranch(graphStructure, activeBranch.id)
        : newestNode(graphStructure)) ?? null
    );
  }, [currentBranchId, graphStructure, branches]);

  const [nodeLookup] = useState(() => createNodeLookup(latestRef));

  const currentBranchLatest = branches.find(
    (b) => b.id === currentBranchId
  )?.latest;

  const parentByBranchId = useMemo(() => {
    const parents: Record<string, string | undefined> = Object.create(null);
    for (const branch of [
      ...Object.values(archivedBranches),
      ...branchList.remote,
      ...branchList.local,
    ]) {
      parents[branch.id] = branch.stack[0]?.branch;
    }
    return parents;
  }, [branchList, archivedBranches]);

  const focusResolution = useMemo(
    () =>
      focusRequest === null
        ? null
        : resolveFocusRequest({
            request: focusRequest,
            currentBranchLoaded,
            allRevisionsLoaded,
            revisionLists,
            nodes: nodeLookup,
            branchRecords: graphStructure.branchRecords,
            listedBranchIds: [...branchList.local, ...branchList.remote].map(
              (b) => b.id
            ),
            shownBranchIds: branches.map((b) => b.id),
            parentByBranchId,
          }),
    [
      focusRequest,
      currentBranchLoaded,
      allRevisionsLoaded,
      revisionLists,
      nodeLookup,
      // nodeLookup reads the latest view; re-resolve when it changes.
      graphStructure,
      branchList,
      branches,
      parentByBranchId,
    ]
  );

  // undefined = not yet fitted this load cycle; otherwise the branch id fitted.
  const fittedBranchIdRef = useRef<string | null | undefined>(undefined);
  const fittedLatestRef = useRef<string | undefined>(undefined);
  const focusActedSinceFitRef = useRef(false);

  const initialFitServesFocus =
    focusResolution?.type === "act" &&
    targetNodeForFocus !== null &&
    shouldFitToCurrentTip({
      fittedBranchId: fittedBranchIdRef.current,
      currentBranchId,
      fittedLatest: fittedLatestRef.current,
      currentLatest: currentBranchLatest,
      targetNodeId: targetNodeForFocus.id,
      focusActedSinceFit: focusActedSinceFitRef.current,
    });

  // Fit once per load cycle at reveal, then again only when this branch's own
  // tip advances (e.g. a commit) and that revision's node has arrived. Later
  // branches arriving can move targetNodeForFocus, and refitting then would
  // yank the viewport out from under the user.
  useEffect(() => {
    if (!currentBranchLoaded) {
      // Re-arm: the branch list was re-requested, a new load cycle is starting.
      fittedBranchIdRef.current = undefined;
      focusActedSinceFitRef.current = false;
      return;
    }
    const fitArgs = {
      fittedBranchId: fittedBranchIdRef.current,
      currentBranchId,
      fittedLatest: fittedLatestRef.current,
      currentLatest: currentBranchLatest,
      targetNodeId: targetNodeForFocus?.id,
    };
    if (!shouldFitToCurrentTip(fitArgs)) return;
    if (!targetNodeForFocus) return;
    if (
      !shouldFitToCurrentTip({
        ...fitArgs,
        focusActedSinceFit: focusActedSinceFitRef.current,
      })
    ) {
      fittedLatestRef.current = currentBranchLatest;
      return;
    }
    focusActedSinceFitRef.current = false;

    fitNodesInViewport(
      initialFitServesFocus && focusResolution?.type === "act"
        ? focusResolution.node
        : targetNodeForFocus
    );
    fittedBranchIdRef.current = currentBranchId;
    fittedLatestRef.current = currentBranchLatest;
  }, [
    initialFitServesFocus,
    focusResolution,
    fitNodesInViewport,
    targetNodeForFocus,
    currentBranchLoaded,
    currentBranchId,
    currentBranchLatest,
  ]);

  const branchStateController = useContext(BranchStateControllerContext);
  const selectBranchLane = useFocusSelection(
    branchStateController,
    graphStructure.branchRecords
  );

  const focusPanRef = useRef<{ seq: number; hostPulse: string | null } | null>(
    null
  );
  const focusDeadlineRef = useRef<{ seq: number; at: number | null } | null>(
    null
  );

  const stopFocusMotion = useStableCallback(() => {
    if (focusPanRef.current !== null) void fitNodesInViewport(null);
    focusPanRef.current = null;
    branchStateController?.clearPulse();
  });

  useEffect(() => resetRefOnCleanup(focusPanRef, null), []);

  // The stable handlers below read these at call time; effects that call them
  // list them so they still re-run when those values change.
  useEffect(() => {
    if (selectedBranchId === null && selectedRevisionId === null) {
      stopFocusMotion();
    }
  }, [
    selectedBranchId,
    selectedRevisionId,
    stopFocusMotion,
    branchStateController,
    fitNodesInViewport,
  ]);

  const trackPan = useStableCallback(
    (
      seq: number,
      node: TGraphNode,
      pulseBranchId: string | null,
      options: IFitToViewportOptions = { animate: true }
    ) => {
      const pan = { seq, hostPulse: null as string | null };
      focusPanRef.current = pan;
      void Promise.resolve(fitNodesInViewport(node, options)).then(
        (completed) => {
          if (focusPanRef.current !== pan) return;
          focusPanRef.current = null;
          if (pulseBranchId !== null && completed !== false)
            branchStateController?.pulse(pulseBranchId);
          if (completed !== false && pan.hostPulse !== null) {
            branchStateController?.pulse(pan.hostPulse);
          }
        }
      );
    }
  );

  const panToBranchHead = useStableCallback(
    (
      branchId: string,
      pulse: boolean,
      view: IGraphView | null,
      vp: IViewportState
    ) => {
      const head = view ? branchHeadOf(view, branchId) : undefined;
      if (!head || isNodeInView(head, vp, viewportDimensions)) {
        if (pulse) branchStateController?.pulse(branchId);
        return;
      }
      trackPan(0, head, pulse ? branchId : null);
    }
  );

  const headPanTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHeadPan = useStableCallback(() => {
    if (headPanTimerRef.current === null) return;
    clearTimeout(headPanTimerRef.current);
    headPanTimerRef.current = null;
  });
  useEffect(() => cancelHeadPan, [cancelHeadPan]);
  useEffect(cancelHeadPan, [focusSeq, cancelHeadPan]);

  const pendingShiftRef = useRef<{ branchId: string; laneY: number } | null>(
    null
  );
  const pendingHeadPanRef = useRef<{
    branchId: string;
    pulse: boolean;
    armed: IPanArmed;
  } | null>(null);
  const focusSeqRef = useRef(focusSeq);
  focusSeqRef.current = focusSeq;
  const isPanWanted = useStableCallback(
    (state: RootState, branchId: string, armed: IPanArmed) =>
      state.revisionsSlice.focusSeq === armed.seq &&
      state.revisionsSlice.selectedBranchId === branchId &&
      state.revisionsSlice.selectedRevisionId === null &&
      (branchStateController?.userGestures() ?? 0) === armed.gestures
  );
  useEffect(() => {
    pendingShiftRef.current = null;
    pendingHeadPanRef.current = null;
  }, [focusSeq]);

  const viewBranch = useStableCallback(
    (
      branchId: string,
      viaLabel: boolean,
      anchorNodeId?: string,
      panToHead = false
    ) => {
      cancelLabelMove();
      cancelHeadPan();
      pendingShiftRef.current = null;
      pendingHeadPanRef.current = null;
      const armed = {
        seq: focusSeqRef.current,
        gestures: branchStateController?.userGestures() ?? 0,
      };
      // A label click pans only after the double-click window, so the label
      // does not move between the two clicks.
      const panHead = () => {
        if (!panToHead) return;
        const { view, viewport: vp } = latestRef.current;
        panToBranchHead(branchId, !viaLabel, view, vp);
      };
      const panHeadAfterWindow = () => {
        if (!viaLabel) {
          panHead();
          return;
        }
        headPanTimerRef.current = setTimeout(() => {
          headPanTimerRef.current = null;
          dispatch((_dispatch, getState) => {
            if (
              getState().branchesSlice.viewedBranchId !== branchId ||
              !isPanWanted(getState(), branchId, armed)
            )
              return;
            panHead();
          });
        }, LABEL_DOUBLE_CLICK_WINDOW_MS);
      };
      if (branchId === viewedBranchId) {
        panHeadAfterWindow();
        return;
      }
      if (!viewedBranchTemporarilyRevealed) {
        dispatch(viewedBranchChanged(branchId));
        panHeadAfterWindow();
        return;
      }
      const moveAnchored = () => {
        const laneY = laneYByBranchRef.current?.[branchId]?.laneY;
        pendingShiftRef.current =
          laneY === undefined ? null : { branchId, laneY };
        pendingHeadPanRef.current = panToHead
          ? { branchId, pulse: !viaLabel, armed }
          : null;
        dispatch(viewedBranchChanged(branchId, anchorNodeId));
      };
      if (!viaLabel) {
        moveAnchored();
        return;
      }
      const armedFor = viewedBranchId;
      labelMoveTimerRef.current = setTimeout(() => {
        labelMoveTimerRef.current = null;
        dispatch((_dispatch, getState) => {
          if (getState().branchesSlice.viewedBranchId !== armedFor) return;
          if (panToHead && !isPanWanted(getState(), branchId, armed))
            panToHead = false;
          moveAnchored();
        });
      }, LABEL_DOUBLE_CLICK_WINDOW_MS);
    }
  );

  useLayoutEffect(() => {
    const shift = pendingShiftRef.current;
    const headPan = pendingHeadPanRef.current;
    pendingShiftRef.current = null;
    pendingHeadPanRef.current = null;
    let vp = latestRef.current.viewport;
    if (shift && viewedBranchId === shift.branchId) {
      const laneY = graphStructure.branchRecords[shift.branchId]?.laneY;
      const dy =
        laneY === undefined
          ? 0
          : (shift.laneY - laneY) * viewportScaleRef.current;
      if (dy !== 0) {
        translateViewport?.(dy);
        vp = { ...vp, y: vp.y + dy };
      }
    }
    if (headPan && viewedBranchId === headPan.branchId) {
      dispatch((_dispatch, getState) => {
        if (!isPanWanted(getState(), headPan.branchId, headPan.armed)) return;
        panToBranchHead(headPan.branchId, headPan.pulse, graphStructure, vp);
      });
    }
  }, [
    graphStructure,
    viewedBranchId,
    translateViewport,
    panToBranchHead,
    isPanWanted,
    dispatch,
    viewportDimensions,
    branchStateController,
    fitNodesInViewport,
  ]);

  useEffect(() => {
    if (focusRequest === null || focusResolution === null) return;
    const { seq } = focusRequest;
    if (focusDeadlineRef.current?.seq !== seq) {
      focusDeadlineRef.current = { seq, at: null };
      stopFocusMotion();
    }

    if (focusResolution.type === "drop") {
      if (focusResolution.warning) console.warn(focusResolution.warning);
      dispatch(focusRequestDropped(seq));
      return;
    }

    if (focusResolution.type === "wait") {
      if (!currentBranchLoaded || !allRevisionsLoaded) return;
      if (focusDeadlineRef.current.at === null) {
        focusDeadlineRef.current.at = Date.now() + FOCUS_WAIT_MS;
      }
      const timer = setTimeout(
        () => {
          console.warn(
            `[FocusRevision] Gave up waiting for branch ${focusRequest.branchId} after ${FOCUS_WAIT_MS}ms`
          );
          dispatch(focusRequestDropped(seq));
        },
        Math.max(0, focusDeadlineRef.current.at - Date.now())
      );
      return () => clearTimeout(timer);
    }

    const { node, branchId, revisionId, pulse } = focusResolution;
    focusActedSinceFitRef.current = true;
    selectBranchLane(branchId);
    dispatch(focusApplied({ seq, branchId, revisionId }));
    if (focusRequest.notify) {
      notifyRevisionSelected(
        onRevisionSelected,
        revisionId === null ? null : { branchId, revisionId }
      );
    }

    if (
      initialFitServesFocus ||
      (viewport.scale === BASE_SCALE &&
        isNodeInView(node, viewport, viewportDimensions))
    ) {
      if (pulse) branchStateController?.pulse(branchId);
      return;
    }

    trackPan(seq, node, pulse ? branchId : null, {
      animate: true,
      resetScale: true,
    });
  }, [
    focusRequest,
    focusResolution,
    initialFitServesFocus,
    currentBranchLoaded,
    allRevisionsLoaded,
    viewport,
    viewportDimensions,
    branchStateController,
    selectBranchLane,
    stopFocusMotion,
    trackPan,
    fitNodesInViewport,
    onRevisionSelected,
    dispatch,
  ]);

  useEffect(() => {
    if (branchPulse === null) return;
    dispatch(clearBranchPulse());
    if (focusPanRef.current) {
      focusPanRef.current.hostPulse = branchPulse.branchId;
      return;
    }
    branchStateController?.pulse(branchPulse.branchId);
  }, [branchPulse, branchStateController, dispatch]);

  const branchesWithColorById = useMemo(() => {
    const result: {
      [branchId: string]: {
        branch: IBranchListEntry;
        color: HexColor;
      };
    } = Object.create(null);
    for (const branch of graphStructure.branches) {
      const isRevealedArchived = branch.id in revealedArchivedBranchIdLookup;
      result[branch.id] = {
        branch,
        color: isRevealedArchived
          ? ARCHIVED_LINEAGE_HEX
          : isPersonal(branch)
            ? PERSONAL_BRANCH_HEX
            : stringToColor(branch.id),
      };
    }
    return result;
  }, [graphStructure.branches, revealedArchivedBranchIdLookup]);

  const visibilityBoundsRef = useRef<ICullBounds | null>(null);
  const visibilityBounds = useMemo(() => {
    const next = cullBoundsForViewport(viewport, viewportDimensions);
    const previous = visibilityBoundsRef.current;
    if (previous && sameCullBounds(previous, next)) return previous;
    visibilityBoundsRef.current = next;
    return next;
  }, [viewport, viewportDimensions]);
  const viewportMinX =
    viewportDimensions.width === 0 || viewportDimensions.height === 0
      ? -Infinity
      : -viewport.x / viewport.scale - CULL_BUFFER_PX;

  const culledLayout = useMemo(
    () =>
      cullCompactGraph({
        bounds: visibilityBounds,
        view: graphStructure,
        labels,
        branchesWithColorById,
      }),
    [visibilityBounds, graphStructure, labels, branchesWithColorById]
  );
  const culledGraph = culledLayout.culled;

  const loadedRevisionXBounds = graphStructure.summary.revisionXBounds;

  useEffect(() => {
    // Gated on allRevisionsLoaded — first progressive load is delayed until Path 3 collapses remote-archived lanes.
    if (
      !graphVisible ||
      progressiveLoadStatus !== "idle" ||
      allBranchesFullyLoaded ||
      !allRevisionsLoaded ||
      loadedRevisionXBounds === null
    ) {
      return;
    }
    if (
      !shouldTriggerProgressiveLoad({
        viewportMinX,
        leftmostLoadedX: loadedRevisionXBounds.min,
        rightmostLoadedX: loadedRevisionXBounds.max,
      })
    ) {
      return;
    }

    dispatch(progressiveLoadRequested());
  }, [
    viewportMinX,
    loadedRevisionXBounds,
    progressiveLoadStatus,
    graphVisible,
    allBranchesFullyLoaded,
    allRevisionsLoaded,
    dispatch,
  ]);

  const revisionsById = useAppSelector(selectRevisionsById);

  // Actual current Lore branch - usually a personal branch
  const currentBranch = useMemo(
    () =>
      currentBranchId
        ? (branches.find((branch) => branch.id === currentBranchId) ?? null)
        : null,
    [branches, currentBranchId]
  );

  // Null when the tracked branch is hidden archived — prevents falling through to a visible ancestor like main.
  const currentlyTrackedBranch = useMemo(() => {
    if (!effectiveSyncedBranchId) return null;
    return branchesWithColorById[effectiveSyncedBranchId]?.branch ?? null;
  }, [effectiveSyncedBranchId, branchesWithColorById]);

  const skippedRevisionIds = useMemo(() => {
    const restoreOps: Array<{
      index: number;
      restoredFromId: string;
      revisionId: string;
      parentId: string;
    }> = [];

    for (let i = 0; i < revisions.length; i++) {
      const restoredFromId =
        revisions[i].metadata["restored-from"] ||
        revisions[i].metadata["promoted-from"];
      if (restoredFromId) {
        restoreOps.push({
          index: i,
          restoredFromId,
          revisionId: revisions[i].revision,
          parentId: revisions[i].parent[0],
        });
      }
    }

    const skipped = new Set<string>();

    for (let i = restoreOps.length - 1; i >= 0; i--) {
      const { restoredFromId, revisionId, parentId } = restoreOps[i];
      if (!revisionsById[restoredFromId]) continue;
      if (skipped.has(revisionId)) continue;

      const sourceBranchId = revisionsById[revisionId]?.metadata.branch;
      const targetBranchId = revisionsById[restoredFromId]?.metadata.branch;
      const isCrossBranch = targetBranchId !== sourceBranchId;

      if (isCrossBranch && !branchesWithColorById[targetBranchId]) continue;

      let current = revisionsById[parentId];
      let steps = 0;
      while (
        current &&
        current.revision !== restoredFromId &&
        current.metadata.branch === sourceBranchId &&
        steps < revisions.length
      ) {
        skipped.add(current.revision);
        current = revisionsById[current.parent?.[0]];
        steps += 1;
      }
    }

    return skipped;
  }, [revisions, revisionsById, branchesWithColorById]);

  const rewoundRevisionIds = useMemo(() => {
    if (!rewoundRevisionId || !effectiveSyncedBranchId)
      return new Set<string>();
    return collectRewoundRevisionIds(
      branchesWithColorById[effectiveSyncedBranchId]?.branch.latest,
      rewoundRevisionId,
      effectiveSyncedBranchId,
      revisionsById
    );
  }, [
    effectiveSyncedBranchId,
    rewoundRevisionId,
    branchesWithColorById,
    revisionsById,
  ]);

  const userColorsById = useMemo(() => {
    const result: { [userId: string]: HexColor } = {};
    for (const [userId] of Object.entries(users)) {
      result[userId] = stringToColor(userId);
    }
    return result;
  }, [users]);

  // Read per node and label while rendering; a find() per call over thousands
  // of branches made every render quadratic.
  const branchesById = useMemo(() => {
    const byId: Record<string, IBranchListEntry> = Object.create(null);
    for (const branch of branches) byId[branch.id] = branch;
    return byId;
  }, [branches]);

  const isOtherUsersPersonalBranch = useStableCallback(
    (branchId: string): boolean =>
      isOtherUsersPersonal(
        branchId,
        branchesById,
        archivedBranches,
        currentUser
      )
  );

  const isSelectableBranch = useStableCallback((branchId: string): boolean => {
    const branch = branches.find((b) => b.id === branchId);
    if (!branch || !isPersonal(branch)) return true;
    return !!currentUser && branch.creator === currentUser.id;
  });

  const hoverPreviewTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  );
  const hoverPreviewNodeIdRef = useRef<string | null>(null);
  const menuOpenRef = useRef(false);
  menuOpenRef.current = !!menuOpen;

  useEffect(() => {
    if (!menuOpen) hoverPreviewNodeIdRef.current = null;
  }, [menuOpen]);

  useEffect(() => clearTimerRefOnCleanup(hoverPreviewTimerRef), []);

  const triggerMenu = useStableCallback(
    (context: ClickContext, anchor: Omit<MenuState, "context" | "content">) => {
      if (!onMenuTrigger) return;
      hoverPreviewNodeIdRef.current = null;
      try {
        const content = onMenuTrigger(context, () => onMenuStateChange(null));
        if (content) onMenuStateChange({ ...anchor, context, content });
      } catch (error) {
        console.error("Error in onMenuTrigger callback:", error);
      }
    }
  );

  const applySelection = useStableCallback(
    (
      branchId: string,
      revisionId: string | null,
      viaLabel: boolean,
      anchorNodeId?: string,
      panToHead = false
    ) => {
      if (!isSelectableBranch(branchId)) return;
      const selection = { branchId, revisionId };
      stopFocusMotion();
      viewBranch(branchId, viaLabel, anchorNodeId, panToHead);
      dispatch(setSelection(selection));
      notifyRevisionSelected(onRevisionSelected, selection);
    }
  );

  const selectRevision = useStableCallback(
    (
      event: React.MouseEvent,
      branchId: string,
      revisionId: string | null,
      labelAnchorNodeId?: string
    ) => {
      if (event.button !== 0) return;
      applySelection(
        branchId,
        revisionId,
        revisionId === null,
        revisionId ?? labelAnchorNodeId
      );
    }
  );

  const viewBranchFromGraph = useStableCallback(
    (branchId: string, viaLabel: boolean, anchorNodeId?: string) => {
      if (!branchesWithColorById[branchId] || !isSelectableBranch(branchId))
        return;
      // Drops focus requests still in flight, which would move it back.
      dispatch(branchLaneSelected(branchId));
      selectBranchLane(branchId);
      applySelection(branchId, null, viaLabel, anchorNodeId, true);
      if (viaLabel) branchStateController?.pulse(branchId);
      if (!onBranchLabelClick) return;
      try {
        onBranchLabelClick(branchId);
      } catch (error) {
        console.error("Error in onBranchLabelClick callback:", error);
      }
    }
  );

  const buildBranchClickPayload = useStableCallback(
    (branchId: string, anchorNodeId?: string) => {
      const branchData = branchesWithColorById[branchId];
      if (!branchData) return null;
      const isRevealedArchived = branchId in revealedArchivedBranchIdLookup;
      const branchName = isRevealedArchived
        ? t("archive.displayName", { name: branchData.branch.name })
        : branchData.branch.displayName;
      const lookup = (id: string) =>
        branches.find((b) => b.id === id) ?? archivedBranches[id];
      const targetEffective = findEffectiveSyncedBranchId(branchId, lookup);
      const currentEffective =
        currentBranchId !== null
          ? findEffectiveSyncedBranchId(currentBranchId, lookup)
          : null;
      return {
        branchId,
        branchName,
        isRevealedArchived,
        isPersonalBranch: isPersonal(branchData.branch),
        ...computeBranchRelationship(
          branchId,
          currentBranchId,
          currentlyTrackedBranch?.id ?? null
        ),
        isDefaultBranch: isDefault(branchData.branch),
        isSameEffectiveBranch:
          targetEffective !== null && targetEffective === currentEffective,
        hasCurrentUserPendingChanges: hasCurrentUserPendingChanges(
          branchId,
          branches,
          currentUser
        ),
        isViewedBranch: branchId === viewedBranchId,
        viewBranch: createViewBranch(
          viewBranchFromGraph,
          branchId,
          anchorNodeId
        ),
      };
    }
  );

  const buildNodeContext = useStableCallback(
    (node: IRevisionNode): ClickContext => {
      const branchData = branchesWithColorById[node.branchId];
      if (!branchData) {
        console.warn(`Branch ${node.branchId} not found in branch list`);
      }
      const authorId = getRevisionAuthorId(node.revision.metadata);
      const authorUser = users[authorId];
      const isRevealedArchived =
        node.branchId in revealedArchivedBranchIdLookup;
      const branchDisplayName = branchData?.branch
        ? isRevealedArchived
          ? t("archive.displayName", { name: branchData.branch.name })
          : branchData.branch.displayName
        : t("graph.unknownBranch");

      return {
        type: ClickContextType.NODE,
        node,
        revision: node.revision,
        displayInfo: {
          branch: {
            id: node.branchId,
            name: branchDisplayName,
            color: branchData?.color || themeVars.color.foreground.secondary,
          },
          author: {
            id: authorId,
            name: authorUser?.name || t("graph.unknownUser"),
            initial:
              !authorUser || authorUser.isUnresolved
                ? "?"
                : getUserInitial(authorUser.name),
            avatarColor:
              userColorsById[authorId] || themeVars.color.foreground.secondary,
          },
        },
        branchDetails: getNodeBranchDetails({
          nodeId: node.id,
          nodeBranchId: node.branchId,
          branch: branchData?.branch,
          currentBranchId,
          trackedBranchId: currentlyTrackedBranch?.id ?? null,
          currentRevisionId,
          isRevealedArchived,
          rewoundRevisionId,
        }),
      };
    }
  );

  const handleNodeClick = useStableCallback(
    (node: IRevisionNode, event: React.MouseEvent) => {
      if (isOtherUsersPersonalBranch(node.branchId)) return;
      if (event.button !== 0) return;
      selectRevision(event, node.branchId, node.id);
      if (nodeMenuTrigger === "click") {
        triggerMenu(buildNodeContext(node), event);
      }
    }
  );

  const handleNodeMouseEnter = useStableCallback(
    (node: IRevisionNode, event: React.MouseEvent<SVGGElement>) => {
      if (hoverPreviewTimerRef.current !== null) {
        clearTimeout(hoverPreviewTimerRef.current);
        hoverPreviewTimerRef.current = null;
      }
      if (nodeMenuTrigger !== "hover") return;
      if (isOtherUsersPersonalBranch(node.branchId)) return;
      if (menuOpenRef.current && hoverPreviewNodeIdRef.current === null) return;
      const element = event.currentTarget;
      hoverPreviewTimerRef.current = setTimeout(() => {
        hoverPreviewTimerRef.current = null;
        if (!element.isConnected) return;
        if (menuOpenRef.current && hoverPreviewNodeIdRef.current === null)
          return;
        const rect = element.getBoundingClientRect();
        triggerMenu(buildNodeContext(node), {
          clientX: rect.left + rect.width / 2,
          clientY: rect.top,
          anchorRect: rect,
        });
        hoverPreviewNodeIdRef.current = node.id;
      }, NODE_PREVIEW_DELAY_MS);
    }
  );

  const handleNodeMouseLeave = useStableCallback((node: IRevisionNode) => {
    if (hoverPreviewTimerRef.current !== null) {
      clearTimeout(hoverPreviewTimerRef.current);
      hoverPreviewTimerRef.current = null;
    }
    if (hoverPreviewNodeIdRef.current === node.id) {
      hoverPreviewNodeIdRef.current = null;
      onMenuStateChange(null);
      menuOpenRef.current = false;
    }
  });

  const handleArchiveIconClick = useStableCallback(
    (icon: IArchiveIcon, event: React.MouseEvent) => {
      if (event.button !== 0) return;
      cancelHeadPan();
      const shouldReveal = icon.branchIds.some(
        (id) => !(id in revealedArchivedBranchIdLookup)
      );
      const payload = {
        branchIds: icon.branchIds,
        anchorNodeId: icon.branchPointRevisionId,
      };
      dispatch(
        shouldReveal
          ? revealArchivedBranches(payload)
          : hideArchivedBranches(payload)
      );
    }
  );

  const handleBranchLabelClick = useStableCallback(
    (branchId: string, anchorNodeId: string, event: React.MouseEvent) => {
      if (isOtherUsersPersonalBranch(branchId)) return;
      const payload = buildBranchClickPayload(branchId, anchorNodeId);
      if (!payload) return;
      triggerMenu({ type: ClickContextType.BRANCH_LABEL, ...payload }, event);
    }
  );

  const handleBranchLabelDoubleClick = useStableCallback(
    (branchId: string, event: React.MouseEvent) => {
      if (event.button !== 0) return;
      cancelHeadPan();
      if (!onSwitchBranchRequest) return;
      if (isOtherUsersPersonalBranch(branchId)) return;
      const payload = buildBranchClickPayload(branchId);
      if (!payload || payload.isSameEffectiveBranch) return;
      branchStateController?.clearPulse();
      try {
        onSwitchBranchRequest(branchId);
      } catch (error) {
        console.error("Error in onSwitchBranchRequest callback:", error);
      }
    }
  );

  // No pan inside the double-click window: both clicks land here first, and
  // moving the label under the cursor would drop the dblclick.
  const handleBranchLabelPrimaryClick = useStableCallback(
    (branchId: string, anchorNodeId: string, event: React.MouseEvent) => {
      if (!onBranchLabelClick && !onRevisionSelected && !onSwitchBranchRequest)
        return;
      if (event.button !== 0 || isOtherUsersPersonalBranch(branchId)) return;
      viewBranchFromGraph(branchId, true, anchorNodeId);
    }
  );

  const handleEdgeClick = useStableCallback(
    (branchId: string, event: React.MouseEvent) => {
      if (isOtherUsersPersonalBranch(branchId)) return;
      const payload = buildBranchClickPayload(branchId);
      if (!payload) return;
      triggerMenu({ type: ClickContextType.EDGE, ...payload }, event);
    }
  );

  const revisionUserDataById = useMemo(() => {
    const result: {
      [revisionId: string]: { initial: string; color: HexColor };
    } = {};
    for (const revision of revisions) {
      const authorId = getRevisionAuthorId(revision.metadata);
      if (authorId && users[authorId]) {
        result[revision.revision] = {
          initial: users[authorId].isUnresolved
            ? "?"
            : getUserInitial(users[authorId].name),
          color: userColorsById[authorId],
        };
      }
    }
    return result;
  }, [revisions, users, userColorsById]);

  const otherUsersPersonalBranchIds = useMemo(() => {
    const lookup: Record<string, true> = Object.create(null);
    const isOther = (id: string) =>
      isOtherUsersPersonal(id, branchesById, archivedBranches, currentUser);
    for (const b of branches) {
      if (isOther(b.id)) lookup[b.id] = true;
    }
    for (const id of revealedArchivedBranchIds) {
      if (isOther(id)) lookup[id] = true;
    }
    return lookup;
  }, [
    branches,
    revealedArchivedBranchIds,
    branchesById,
    archivedBranches,
    currentUser,
  ]);

  const translate = useMemo(() => createTranslate(t), [t]);

  const appearanceContext: IAppearanceContext = useMemo(
    () => ({
      branchesWithColorById,
      otherUsersPersonalBranchIds,
      trackedBranchId: currentlyTrackedBranch?.id ?? null,
      currentBranchId: currentBranch?.id ?? null,
      currentUserId: currentUser?.id ?? null,
      currentRevisionId,
      rewoundRevisionId,
      skippedRevisionIds,
      rewoundRevisionIds,
      pushedRevisionsMap,
      revisionUserDataById,
      revealedArchivedBranchIds: revealedArchivedBranchIdLookup,
      archivedBranches,
      users,
      syncedBranchId: currentBranchId ?? null,
      viewedBranchId,
      t: translate,
      menuEnabled: !!onMenuTrigger,
      switchEnabled: !!onSwitchBranchRequest,
      selectEnabled: !!onBranchLabelClick || !!onRevisionSelected,
      selectedRevisionId,
    }),
    [
      branchesWithColorById,
      otherUsersPersonalBranchIds,
      currentlyTrackedBranch?.id,
      currentBranch?.id,
      currentUser?.id,
      currentRevisionId,
      rewoundRevisionId,
      skippedRevisionIds,
      rewoundRevisionIds,
      pushedRevisionsMap,
      revisionUserDataById,
      revealedArchivedBranchIdLookup,
      archivedBranches,
      users,
      currentBranchId,
      viewedBranchId,
      translate,
      onMenuTrigger,
      onSwitchBranchRequest,
      onBranchLabelClick,
      onRevisionSelected,
      selectedRevisionId,
    ]
  );

  const { edgesById } = culledLayout;

  const labelsByKey = useMemo(() => {
    const index: Record<string, IRenderLabelPlacement> = Object.create(null);
    for (const label of labels) index[labelKey(label)] = label;
    return index;
  }, [labels]);

  const appearanceLayout = useMemo(
    () => ({ nodes: culledLayout.nodes, edgesById, labelsByKey }),
    [culledLayout.nodes, edgesById, labelsByKey]
  );

  const appearanceCache = useMemo(
    () => createAppearanceCache(appearanceLayout, appearanceContext),
    [appearanceLayout, appearanceContext]
  );

  const groups = useMemo(
    () =>
      layerGroups(
        culledGraph,
        graphStructure.branchRecords,
        currentlyTrackedBranch?.id ?? null,
        currentBranch?.id ?? null
      ),
    [
      culledGraph,
      graphStructure.branchRecords,
      currentlyTrackedBranch?.id,
      currentBranch?.id,
    ]
  );

  const rootStyle = useMemo(
    () => ({ "--zoom": viewport.scale }) as CSSProperties,
    [viewport.scale]
  );

  const clearBranchHover = useStableCallback(() => {
    branchStateController?.setHovered(null);
  });

  const handleBranchPointerOver = useStableCallback(
    (event: React.PointerEvent) => {
      const target = event.target as Element;
      const group =
        event.buttons || target.closest(".archive-icon")
          ? null
          : target.closest("[data-branch-id]");
      branchStateController?.setHovered(
        group && !group.hasAttribute("data-inert")
          ? group.getAttribute("data-branch-id")
          : null
      );
    }
  );

  const renderEdge = (edgeId: string, ownerLaneY: number) => {
    const edge = edgesById[edgeId];
    if (!edge) return null;
    const fromNode = culledLayout.nodes[edge.from];
    const toNode = culledLayout.nodes[edge.to];
    const appearance = appearanceCache.get("edge", edgeId);
    if (!fromNode || !toNode || !appearance) return null;
    const anchorNodeId =
      toNode.branchId === edge.ownerBranchId ||
      fromNode.branchId !== edge.ownerBranchId
        ? edge.to
        : edge.from;
    return (
      <GraphEdge
        key={edge.id}
        {...buildEdgeProps(appearance, edge, fromNode, toNode, ownerLaneY)}
        onClick={
          appearance.clickable
            ? (e) =>
                handleBranchLabelPrimaryClick(
                  edge.ownerBranchId,
                  anchorNodeId,
                  e
                )
            : undefined
        }
        onDoubleClick={
          appearance.clickable
            ? (e) => handleBranchLabelDoubleClick(edge.ownerBranchId, e)
            : undefined
        }
        onRightClick={
          appearance.interactive
            ? (e) => handleEdgeClick(edge.ownerBranchId, e)
            : undefined
        }
      />
    );
  };

  const renderNode = (nodeId: string, laneY: number) => {
    const node = culledLayout.nodes[nodeId];
    const appearance = appearanceCache.get("node", nodeId);
    if (!node || !appearance) return null;
    if (node.type === GraphNodeType.REVISION) {
      if (!("radius" in appearance)) return null;
      const graphNode = (
        <GraphNode key={node.id} {...buildNodeProps(appearance, node, laneY)} />
      );
      if (!appearance.interactive) return graphNode;
      return (
        <g
          key={node.id}
          className={NODE_INTERACTIVE_CLASS}
          onClick={(e) => handleNodeClick(node, e)}
          onMouseEnter={(e) => handleNodeMouseEnter(node, e)}
          onMouseLeave={() => handleNodeMouseLeave(node)}
          style={{ cursor: "pointer" }}
        >
          {graphNode}
        </g>
      );
    }
    if (!("displayedName" in appearance)) return null;
    return (
      <g
        key={node.id}
        onClick={(e) =>
          handleBranchLabelPrimaryClick(node.branchId, node.id, e)
        }
        onContextMenu={(e) => handleBranchLabelClick(node.branchId, node.id, e)}
        onDoubleClick={(e) => handleBranchLabelDoubleClick(node.branchId, e)}
      >
        <GraphNode
          key={node.id}
          {...buildLabelNodeProps(appearance, node, laneY)}
        />
      </g>
    );
  };

  const renderLabel = (key: string, laneY: number) => {
    const label = labelsByKey[key];
    const appearance = appearanceCache.get("label", key);
    if (!label || !appearance) return null;
    return (
      <BranchLabel
        key={key}
        {...buildLabelProps(appearance, label, laneY)}
        onClick={(e) =>
          handleBranchLabelPrimaryClick(label.branchId, label.leftNodeId, e)
        }
        onRightClick={(e) =>
          handleBranchLabelClick(label.branchId, label.leftNodeId, e)
        }
        onDoubleClick={(e) => handleBranchLabelDoubleClick(label.branchId, e)}
      />
    );
  };

  const renderIcon = (index: number, laneY: number) => {
    const icon = graphStructure.archiveIcons[index];
    if (!icon) return null;
    return (
      <ArchiveIcon
        key={`archive-icon-${icon.branchPointRevisionId}-${icon.branchIds.join(",")}`}
        icon={icon}
        archivedBranches={archivedBranches}
        onClick={handleArchiveIconClick}
        laneY={laneY}
      />
    );
  };

  return (
    <g
      className={graphRootClass}
      style={rootStyle}
      onPointerOver={handleBranchPointerOver}
      onPointerLeave={clearBranchHover}
      onPointerDownCapture={clearBranchHover}
    >
      <g>
        {groups.edges.map((group) => (
          <BranchGroup
            key={group.branchId}
            layer="edges"
            branchId={group.branchId}
            laneY={group.laneY}
            tracked={group.tracked}
            current={group.current}
            inert={group.branchId in otherUsersPersonalBranchIds}
          >
            {group.edgeIds.map((edgeId) => renderEdge(edgeId, group.laneY))}
          </BranchGroup>
        ))}
      </g>
      <g>
        {groups.nodes.map((group) => (
          <BranchGroup
            key={group.branchId}
            layer="nodes"
            branchId={group.branchId}
            laneY={group.laneY}
            tracked={group.tracked}
            current={group.current}
            inert={group.branchId in otherUsersPersonalBranchIds}
          >
            {group.nodeIds.map((nodeId) => renderNode(nodeId, group.laneY))}
            {group.labelKeys.map((key) => renderLabel(key, group.laneY))}
          </BranchGroup>
        ))}
      </g>
      <g>
        {groups.overlays.map((group) => (
          <BranchGroup
            key={group.branchId}
            layer="overlays"
            branchId={group.branchId}
            laneY={group.laneY}
            tracked={group.tracked}
            current={group.current}
            inert={group.branchId in otherUsersPersonalBranchIds}
          >
            {group.iconIndices.map((index) => renderIcon(index, group.laneY))}
          </BranchGroup>
        ))}
      </g>
    </g>
  );
};
