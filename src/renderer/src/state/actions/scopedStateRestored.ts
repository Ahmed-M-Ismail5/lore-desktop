// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAction } from "@reduxjs/toolkit";

import type { ReduxStateSlices } from "@shared/reduxStateSlices";

export const scopedStateRestored = createAction<ReduxStateSlices>(
  "SCOPED_STATE_RESTORED"
);
