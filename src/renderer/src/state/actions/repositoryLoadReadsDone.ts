// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAction } from "@reduxjs/toolkit";

// An activating fresh open has finished its Lore reads; what remains of the
// load is main-process work, so a scan's exclusive lock no longer blocks it.
// requestId is the logical load's: the parent's for a reauth re-dispatch.
export const repositoryLoadReadsDone = createAction<{
  requestId: string;
  repositoryPath: string;
  repositoryId: string;
  hasConflict: boolean;
}>("repository/loadReadsDone");
