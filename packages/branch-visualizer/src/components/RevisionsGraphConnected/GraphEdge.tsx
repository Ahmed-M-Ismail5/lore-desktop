// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useMemo } from "react";

import { edgeCssPath } from "../../utils/graph/appearance/elementProps";
import { CurveShape } from "../../utils/graph/edgePath";

import type { TGraphNode } from "../../types/types";
import type { IEdgeAppearance } from "../../utils/graph/appearance/edgeAppearance";
import type { CSSProperties } from "react";

export interface IEdgeProps {
  from: TGraphNode;
  to: TGraphNode;
  appearance: IEdgeAppearance;
  curveShape?: CurveShape;
  ownerLaneY?: number;
  onRightClick?: (event: React.MouseEvent) => void;
  onClick?: (event: React.MouseEvent) => void;
  onDoubleClick?: (event: React.MouseEvent) => void;
}

export const GraphEdge = ({
  from,
  to,
  appearance,
  curveShape = CurveShape.L_SHAPE,
  ownerLaneY = 0,
  onRightClick,
  onClick,
  onDoubleClick,
}: IEdgeProps) => {
  const { vars, attrs, tooltipBranchName, tooltipBranchNames } = appearance;
  const hasNames = !!tooltipBranchNames && tooltipBranchNames.length > 0;
  const d = useMemo(
    () => edgeCssPath(from, to, curveShape, ownerLaneY),
    [from, to, curveShape, ownerLaneY]
  );
  const visibleStyle = useMemo(
    () => ({ ...vars, d }) as CSSProperties,
    [vars, d]
  );
  const clickable = !!(onClick || onDoubleClick || onRightClick);
  const hitStyle = useMemo(
    () => ({ d, cursor: clickable ? "pointer" : undefined }) as CSSProperties,
    [d, clickable]
  );

  return (
    <g>
      <path
        className="edge"
        style={visibleStyle}
        strokeLinecap="round"
        {...attrs}
      />
      <path
        className="edge-hit"
        style={hitStyle}
        onContextMenu={onRightClick}
        onClick={onClick}
        onDoubleClick={onDoubleClick}
        {...(hasNames
          ? { "data-branch-names": JSON.stringify(tooltipBranchNames) }
          : tooltipBranchName
            ? { "data-tooltip": tooltipBranchName }
            : {})}
      />
    </g>
  );
};
