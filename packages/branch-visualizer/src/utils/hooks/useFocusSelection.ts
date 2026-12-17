// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useEffect, useRef } from "react";

import { useStableCallback } from "./useStableCallback";

import type { IBranchStateController } from "../graph/branchStateController";
import type { IBranchRenderRecord } from "../graph/renderTypes";

export const useFocusSelection = (
  controller: IBranchStateController | null,
  branchRecords: Record<string, IBranchRenderRecord>
): ((branchId: string) => void) => {
  const selectedBranchIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!controller) return;
    const selected = selectedBranchIdRef.current;
    if (selected !== null && !(selected in branchRecords)) {
      selectedBranchIdRef.current = null;
    }
    controller.setSelected(selectedBranchIdRef.current);
  }, [controller, branchRecords]);

  return useStableCallback((branchId: string) => {
    selectedBranchIdRef.current = branchId;
    controller?.setSelected(branchId);
  });
};
