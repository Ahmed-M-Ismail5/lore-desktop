// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Fragment, useEffect, useMemo, useRef } from "react";

import { useAppSelector } from "../../state/hooks";
import { selectBranches } from "../../state/selectors/selectBranches";
import { selectLocale } from "../../state/selectors/selectLanguage";
import { selectRevealedArchivedBranchIds } from "../../state/selectors/selectRevealedArchivedBranchIds";
import {
  DATE_AXIS_BORDER_COLOR,
  DATE_AXIS_BORDER_PX,
  DATE_AXIS_DIVIDER_COLOR,
  DATE_AXIS_DIVIDER_WIDTH_PX,
  DATE_AXIS_HEIGHT_PX,
  DATE_AXIS_LABEL_COLOR,
  DATE_AXIS_LABEL_FONT_SIZE,
  DATE_AXIS_PANEL_BOTTOM_PX,
  DATE_AXIS_PANEL_FILL,
  DATE_AXIS_PANEL_HEIGHT_PX,
  DATE_AXIS_PANEL_TOP_PX,
  DATE_AXIS_STICKY_DASH_ARRAY,
  GRAPH_FONT_FAMILY,
} from "../../utils/graph/constants";
import { buildDateAxisPanels } from "../../utils/graph/dateAxisPanels";
import {
  branchMembershipKey,
  nextDateAxisPartition,
} from "../../utils/graph/dateAxisPartition";
import { useGraphLayoutContext } from "../GraphLayoutProviderConnected/GraphLayoutProviderConnected";

import type { RootState } from "../../state/store";
import type { IViewportDimensions } from "../../types/types";
import type { IDateAxisPartition } from "../../utils/graph/dateAxisPartition";
import type { IViewportState } from "../../utils/hooks/useViewport";

export interface IDateAxisProps {
  viewport: IViewportState;
  settledScale: number;
  dimensions: IViewportDimensions;
}

export const DateAxisConnected = ({
  viewport,
  settledScale,
  dimensions,
}: IDateAxisProps) => {
  const graphStructure = useGraphLayoutContext();
  const locale = useAppSelector(selectLocale);
  const archivedBranches = useAppSelector(
    (state: RootState) => state.branchesSlice.archivedBranches
  );
  const revealedArchivedBranchIds = useAppSelector(
    selectRevealedArchivedBranchIds
  );
  const filters = useAppSelector((state: RootState) => state.filtersSlice);
  const branches = useAppSelector(selectBranches);
  const branchIds = useMemo(() => branchMembershipKey(branches), [branches]);

  const partitionRef = useRef<IDateAxisPartition | null>(null);

  // Keyed on settledScale, never on viewport.x/y: no pan frame may re-walk.
  const partition = useMemo(
    () =>
      nextDateAxisPartition(
        graphStructure.summary.days,
        settledScale,
        locale,
        [archivedBranches, revealedArchivedBranchIds, filters, branchIds],
        partitionRef.current
      ),
    [
      graphStructure.summary.days,
      settledScale,
      locale,
      archivedBranches,
      revealedArchivedBranchIds,
      filters,
      branchIds,
    ]
  );

  useEffect(() => {
    partitionRef.current = partition;
  }, [partition]);

  const { buckets } = partition;

  if (dimensions.width === 0) {
    return null;
  }

  const panels = buildDateAxisPanels(
    buckets,
    viewport.scale,
    viewport.x,
    dimensions.width
  );

  return (
    <g>
      <rect
        x={0}
        y={0}
        width={dimensions.width}
        height={DATE_AXIS_HEIGHT_PX}
        fill={DATE_AXIS_PANEL_FILL}
      />
      <rect
        x={0}
        y={DATE_AXIS_PANEL_BOTTOM_PX}
        width={dimensions.width}
        height={DATE_AXIS_BORDER_PX}
        fill={DATE_AXIS_BORDER_COLOR}
      />
      {panels.map((panel) => (
        <rect
          key={panel.key}
          x={panel.left}
          y={DATE_AXIS_PANEL_TOP_PX}
          width={panel.right - panel.left}
          height={DATE_AXIS_PANEL_HEIGHT_PX}
          fill="transparent"
        />
      ))}
      {panels.map((panel) => (
        <Fragment key={panel.key}>
          {!panel.isThinned && (
            <line
              x1={panel.left}
              x2={panel.left}
              y1={DATE_AXIS_PANEL_TOP_PX}
              y2={DATE_AXIS_PANEL_BOTTOM_PX}
              stroke={DATE_AXIS_DIVIDER_COLOR}
              strokeWidth={DATE_AXIS_DIVIDER_WIDTH_PX}
              shapeRendering="crispEdges"
            />
          )}
          {panel.hasRightDivider && (
            <line
              x1={panel.right}
              x2={panel.right}
              y1={DATE_AXIS_PANEL_TOP_PX}
              y2={DATE_AXIS_PANEL_BOTTOM_PX}
              stroke={DATE_AXIS_DIVIDER_COLOR}
              strokeWidth={DATE_AXIS_DIVIDER_WIDTH_PX}
              shapeRendering="crispEdges"
            />
          )}
          {panel.stickyEdgeX !== null && (
            <line
              x1={panel.stickyEdgeX}
              x2={panel.stickyEdgeX}
              y1={DATE_AXIS_PANEL_TOP_PX}
              y2={DATE_AXIS_PANEL_BOTTOM_PX}
              stroke={DATE_AXIS_LABEL_COLOR}
              strokeWidth={DATE_AXIS_DIVIDER_WIDTH_PX}
              strokeDasharray={DATE_AXIS_STICKY_DASH_ARRAY}
              shapeRendering="crispEdges"
            />
          )}
        </Fragment>
      ))}
      {panels.map((panel) =>
        panel.isThinned ? null : (
          <text
            key={panel.key}
            x={panel.labelX}
            y={DATE_AXIS_PANEL_TOP_PX + DATE_AXIS_PANEL_HEIGHT_PX / 2}
            dominantBaseline="central"
            fill={DATE_AXIS_LABEL_COLOR}
            fontSize={DATE_AXIS_LABEL_FONT_SIZE}
            // Must match the family measureLabelWidth measured against.
            fontFamily={GRAPH_FONT_FAMILY}
          >
            {panel.label}
          </text>
        )
      )}
    </g>
  );
};
