// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAction } from "@reduxjs/toolkit";

export const progressiveLoadRequested = createAction(
  "revisions/progressiveLoadRequested"
);

export type ProgressiveLoadRequestedType = ReturnType<
  typeof progressiveLoadRequested
>;
