// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice } from "@reduxjs/toolkit";

import type { PayloadAction } from "@reduxjs/toolkit";
import type { IConfirmationDialogConnectedProps } from "@renderer/components/connected/ConfirmationDialogConnected";

export interface IInitialStateType extends IConfirmationDialogConnectedProps {}

export const initialState: IInitialStateType = {
  open: false,
  title: "",
};

const confirmationDialogSlice = createSlice({
  name: "confirmationDialogSlice",
  initialState: initialState,
  reducers: {
    setConfirmationDialogState: (
      _state,
      action: PayloadAction<IConfirmationDialogConnectedProps>
    ) => {
      return {
        ...initialState,
        ...action.payload,
      };
    },
    // Updates an open dialog in place; keeps its onCancel/onConfirm.
    patchConfirmationDialogState: (
      state,
      action: PayloadAction<Partial<IConfirmationDialogConnectedProps>>
    ) => {
      if (state.open) Object.assign(state, action.payload);
    },
    resetConfirmationDialogState: () => initialState,
  },
});

export const {
  setConfirmationDialogState,
  patchConfirmationDialogState,
  resetConfirmationDialogState,
} = confirmationDialogSlice.actions;

export default confirmationDialogSlice.reducer;
