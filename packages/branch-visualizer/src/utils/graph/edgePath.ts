// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { S_SHAPE_Y_OFFSET, SCALED_CURVE_RADIUS } from "./layoutConstants";

import type { TGraphNode } from "../../types/types";

export enum CurveShape {
  L_SHAPE = "l-shape",
  S_SHAPE = "s-shape",
}

export type IEdgeEndpoint = Pick<TGraphNode, "x" | "y" | "lane">;

export const makeCurvedPath = (
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  curveShape: CurveShape
): string => {
  const horizontalDirection = x2 - x1 >= 0 ? 1 : -1;
  const verticalDirection = y2 - y1 >= 0 ? 1 : -1;
  const radius = SCALED_CURVE_RADIUS;

  if (verticalDirection < 0) {
    if (curveShape === CurveShape.S_SHAPE) {
      const signedRadius = verticalDirection * radius;
      const runY = y1 - S_SHAPE_Y_OFFSET;
      return `M ${x1} ${y1} V ${runY - signedRadius} A ${signedRadius} ${signedRadius} 0 0 0 ${x1 + signedRadius} ${runY} H ${x2 - signedRadius} A ${signedRadius} ${signedRadius} 0 0 1 ${x2} ${runY + signedRadius} V ${y2}`;
    }
    return `M ${x1} ${y1} L ${x2 - horizontalDirection * radius} ${y1} Q ${x2} ${y1} ${x2} ${y1 + verticalDirection * radius} L ${x2} ${y2}`;
  }
  return `M ${x1} ${y1} L ${x1} ${y2 - verticalDirection * radius} Q ${x1} ${y2} ${x1 + horizontalDirection * radius} ${y2} L ${x2} ${y2}`;
};

export const buildEdgePath = (
  from: IEdgeEndpoint,
  to: IEdgeEndpoint,
  shape: CurveShape
): string =>
  from.lane !== to.lane
    ? makeCurvedPath(from.x, from.y, to.x, to.y, shape)
    : `M ${from.x},${from.y} L ${to.x},${to.y}`;

export const relativeEdgePath = (
  from: IEdgeEndpoint,
  to: IEdgeEndpoint,
  shape: CurveShape,
  ownerLaneY: number
): string =>
  buildEdgePath(
    { x: from.x, y: from.y - ownerLaneY, lane: from.lane },
    { x: to.x, y: to.y - ownerLaneY, lane: to.lane },
    shape
  );

export const toCssPath = (d: string): string => `path("${d}")`;
