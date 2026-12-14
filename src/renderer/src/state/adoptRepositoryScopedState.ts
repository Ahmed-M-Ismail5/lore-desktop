// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import log from "electron-log/renderer";

import { scopedStateRestored } from "./actions/scopedStateRestored";

import type { Dispatch } from "@reduxjs/toolkit";

// Call right after main has switched repository. Synchronous end to end, so
// the next save already carries the repository's restored state. A failure
// leaves saves on the shared rows and must not fail the load.
export const adoptRepositoryScopedState = (dispatch: Dispatch): void => {
  try {
    const result = window.api.adoptReduxStateScope();
    if (!result.ok) {
      log.error(
        "[persist] Could not restore the repository's saved state.",
        result.error
      );
      return;
    }
    if (Object.keys(result.slices).length > 0) {
      dispatch(scopedStateRestored(result.slices));
    }
  } catch (error) {
    log.error(
      "[persist] Could not restore the repository's saved state.",
      error
    );
  }
};
