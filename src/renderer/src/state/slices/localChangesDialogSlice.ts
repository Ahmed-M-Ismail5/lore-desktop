// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice } from "@reduxjs/toolkit";

import type { PayloadAction } from "@reduxjs/toolkit";

export type LocalChangesRetryAction =
  | {
      kind: "sync";
      repositoryId: string;
      repositoryPath: string;
      revision?: string;
      branchId?: string;
      force?: boolean;
      reset?: boolean;
      viewRules?: string[];
    }
  | {
      kind: "branchSwitch";
      repositoryId: string;
      repositoryPath: string;
      branch: string;
      force?: boolean;
    };

export interface LocalChangesDialogPayload {
  repositoryId: string;
  repositoryPath: string;
  blockingPaths: string[];
  hasMoreBlockingPaths: boolean;
  retry: LocalChangesRetryAction;
}

export interface LocalChangesDialogState {
  pending: LocalChangesDialogPayload | null;
}

export const initialState: LocalChangesDialogState = {
  pending: null,
};

const localChangesDialogSlice = createSlice({
  name: "localChangesDialog",
  initialState,
  reducers: {
    openLocalChangesDialog: (
      state,
      action: PayloadAction<LocalChangesDialogPayload>
    ) => {
      state.pending = action.payload;
    },
    closeLocalChangesDialog: (state) => {
      state.pending = null;
    },
  },
});

export const { openLocalChangesDialog, closeLocalChangesDialog } =
  localChangesDialogSlice.actions;

export default localChangesDialogSlice.reducer;
