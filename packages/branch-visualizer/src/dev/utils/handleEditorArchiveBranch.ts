// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { sendPlatformEvent } from "./mockBridge";
import { PlatformEventTag } from "../../types/platformEvents";

interface IEditorArchiveBranchArgs {
  id?: string;
}

const SIMULATED_ENGINE_DELAY_MS = 100;

export const handleEditorArchiveBranch = (
  correlationId: string,
  args: string
) => {
  const parsed = JSON.parse(args || "{}") as IEditorArchiveBranchArgs;
  const branchId = parsed.id;
  if (!branchId) return;

  setTimeout(() => {
    sendPlatformEvent(correlationId, {
      tagName: PlatformEventTag.BRANCH_ARCHIVED,
      data: { branchId },
    });
  }, SIMULATED_ENGINE_DELAY_MS);
};
