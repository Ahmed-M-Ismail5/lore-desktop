// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  createContext,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";

import { useAppSelector } from "../../state/hooks";
import {
  selectBranches,
  selectCurrentBranchId,
} from "../../state/selectors/selectBranches";
import { selectRevealedArchivedBranchIds } from "../../state/selectors/selectRevealedArchivedBranchIds";
import { selectRevisions } from "../../state/selectors/selectRevisions";
import { selectCurrentUser } from "../../state/selectors/selectUsers";
import { findEffectiveSyncedBranchId } from "../../utils/findEffectiveSyncedBranchId";
import { DEFAULT_LABEL_INTERVAL } from "../../utils/graph/constants";
import { useContentStableBranches } from "../../utils/hooks/useContentStableBranches";
import { useStableGraphLayout } from "../../utils/hooks/useStableGraphLayout";
import {
  recordGraphRenderCommitted,
  recordGraphRenderStarted,
} from "../../utils/revisionFetchTelemetry";

import type { RootState } from "../../state/store";
import type { IGraphView } from "../../utils/graph/graphView";
import type { PropsWithChildren } from "react";

const GraphLayoutContext = createContext<IGraphView | null>(null);
// The renderer's current label interval (it follows the viewport width); a
// build reads it when sent so its labels usually need no main-thread pass.
const LabelIntervalContext = createContext<{ current: number }>({
  current: DEFAULT_LABEL_INTERVAL,
});

interface IGraphLayoutProviderProps {
  reuseLanes?: boolean;
}

export const GraphLayoutProviderConnected = ({
  children,
  reuseLanes = false,
}: PropsWithChildren<IGraphLayoutProviderProps>) => {
  recordGraphRenderStarted();
  useLayoutEffect(recordGraphRenderCommitted);

  const branches = useContentStableBranches(useAppSelector(selectBranches));
  const revisions = useAppSelector(selectRevisions);
  const currentUser = useAppSelector(selectCurrentUser);
  const currentBranchId = useAppSelector(selectCurrentBranchId);
  const parentResolutionRevisions = useAppSelector(
    (state: RootState) => state.revisionsSlice.parentResolutionRevisions
  );
  const archivedBranches = useAppSelector(
    (state: RootState) => state.branchesSlice.archivedBranches
  );
  const revealedArchivedBranchIds = useAppSelector(
    selectRevealedArchivedBranchIds
  );
  const layoutAnchorNodeId = useAppSelector(
    (state: RootState) => state.branchesSlice.layoutAnchorNodeId
  );
  const currentRevisionId = useAppSelector(
    (state: RootState) => state.revisionsSlice.currentRevision
  );
  const repositoryId = useAppSelector(
    (state: RootState) => state.revisionsSlice.repositoryId
  );
  const filters = useAppSelector((state: RootState) => state.filtersSlice);
  const layoutSourceKey = useMemo(
    () => ({ repositoryId, filters }),
    [repositoryId, filters]
  );

  const effectiveSyncedBranchId = useMemo(
    () =>
      findEffectiveSyncedBranchId(
        currentBranchId,
        (id) => branches.find((b) => b.id === id) ?? archivedBranches[id]
      ),
    [currentBranchId, branches, archivedBranches]
  );

  const labelIntervalRef = useRef(DEFAULT_LABEL_INTERVAL);
  const graphStructure = useStableGraphLayout(
    revisions,
    branches,
    currentUser,
    parentResolutionRevisions,
    archivedBranches,
    revealedArchivedBranchIds,
    effectiveSyncedBranchId,
    currentRevisionId,
    reuseLanes,
    layoutAnchorNodeId,
    layoutSourceKey,
    labelIntervalRef
  );

  return (
    <LabelIntervalContext.Provider value={labelIntervalRef}>
      <GraphLayoutContext.Provider value={graphStructure}>
        {children}
      </GraphLayoutContext.Provider>
    </LabelIntervalContext.Provider>
  );
};

export const useGraphLayoutContext = (): IGraphView => {
  const graphStructure = useContext(GraphLayoutContext);
  if (graphStructure === null) {
    throw new Error(
      "useGraphLayoutContext must be used within a GraphLayoutProvider"
    );
  }
  return graphStructure;
};

export const useReportLabelInterval = (labelInterval: number): void => {
  const labelIntervalRef = useContext(LabelIntervalContext);
  useLayoutEffect(() => {
    labelIntervalRef.current = labelInterval;
  }, [labelIntervalRef, labelInterval]);
};
