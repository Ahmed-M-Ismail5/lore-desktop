// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useContext, useMemo } from "react";

import { makeBranchGroupRef } from "./branchGroupRef";
import { BranchStateControllerContext } from "../GraphViewport/BranchStateControllerContext";

import type { TBranchLayer } from "../../utils/graph/branchStateController";
import type { ReactNode } from "react";

export interface IBranchGroupProps {
  branchId: string;
  layer: TBranchLayer;
  laneY: number;
  tracked?: boolean;
  current?: boolean;
  inert?: boolean;
  children?: ReactNode;
}

const groupTransform = (laneY: number): string => `translate(0px, ${laneY}px)`;

export function BranchGroup({
  branchId,
  layer,
  laneY,
  tracked,
  current,
  inert,
  children,
}: IBranchGroupProps) {
  const controller = useContext(BranchStateControllerContext);
  const ref = useMemo(
    () => makeBranchGroupRef(controller, branchId, layer),
    [controller, branchId, layer]
  );
  return (
    <g
      ref={ref}
      data-branch-id={branchId}
      data-tracked={tracked ? "" : undefined}
      data-current={current ? "" : undefined}
      data-inert={inert ? "" : undefined}
      style={{ transform: groupTransform(laneY) }}
    >
      {children}
    </g>
  );
}
