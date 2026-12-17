// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { Text } from "@epicgames/eds-react";
import { createAsyncThunk } from "@reduxjs/toolkit";
import i18n from "@renderer/utils/i18n";

import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "./confirmationDialog";
import {
  closeInstallModal,
  setInstallRunning,
  stageInstallFiles,
} from "../slices/pluginsScreenSlice";

import type {
  IPluginListResult,
  StagedInstallInput,
} from "../slices/pluginsScreenSlice";
import type { RootState } from "../store";
import type {
  PluginMgmtInspectArgs,
  PluginMgmtInspectResult,
  PluginMgmtInstallArgs,
} from "@shared/plugins/pluginManagementIpc";

// ipcRenderer.invoke wraps every main-side rejection as
// "Error invoking remote method '<channel>': Error: <msg>"; the UI only
// wants <msg>. Wrappers can nest when main itself relays an invoke, so strip
// until nothing changes. An empty message falls back to the error's name so
// the UI never shows a blank error.
const IPC_WRAPPER = /^Error invoking remote method '[^']+': (?:Error: )?/;

export const toBareErrorMessage = (error: unknown): string => {
  let message = error instanceof Error ? error.message : String(error);
  for (;;) {
    const stripped = message.replace(IPC_WRAPPER, "");
    if (stripped === message) break;
    message = stripped;
  }
  if (message.trim()) return message;
  return error instanceof Error ? error.name : String(error);
};

type ThunkConfig = { state: RootState; rejectValue: string };

// loadPlugins alone carries its generation on the rejection too: it is the only
// thunk whose failure writes listStatus/listError, so it is the only one that
// could paint a list error over records a newer broadcast already delivered.
type LoadThunkConfig = {
  state: RootState;
  rejectValue: string;
  rejectedMeta: { generation: number };
};

// The generation is read when the thunk starts, so a response that lands
// after a newer broadcast is recognisable as stale by the slice.
const currentGeneration = (getState: () => RootState) =>
  getState().pluginsScreen.snapshotGeneration;

const fetchList = async (generation: number): Promise<IPluginListResult> => ({
  records: await window.api.pluginMgmtList(),
  generation,
});

// Mutations resolve void and the authoritative snapshot arrives separately, so
// every mutation refetches the list rather than guessing the new state.
export const loadPlugins = createAsyncThunk<
  IPluginListResult,
  void,
  LoadThunkConfig
>("pluginsScreen/load", async (_, { getState, rejectWithValue }) => {
  const generation = currentGeneration(getState);
  try {
    return await fetchList(generation);
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error), { generation });
  }
});

export const enablePlugin = createAsyncThunk<
  IPluginListResult,
  string,
  ThunkConfig
>("pluginsScreen/enable", async (id, { getState, rejectWithValue }) => {
  const generation = currentGeneration(getState);
  try {
    await window.api.pluginMgmtEnable(id);
    return await fetchList(generation);
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

export const disablePlugin = createAsyncThunk<
  IPluginListResult,
  string,
  ThunkConfig
>("pluginsScreen/disable", async (id, { getState, rejectWithValue }) => {
  const generation = currentGeneration(getState);
  try {
    await window.api.pluginMgmtDisable(id);
    return await fetchList(generation);
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

// Resolves null when the user cancels, so the slice can tell a cancellation
// apart from a snapshot that happens to be unchanged.
export const uninstallPlugin = createAsyncThunk<
  IPluginListResult | null,
  string,
  ThunkConfig
>("pluginsScreen/uninstall", async (id, thunkApi) => {
  const { dispatch, getState, rejectWithValue } = thunkApi;
  const generation = currentGeneration(getState);
  try {
    const { response } = await dispatch(
      confirmationDialog({
        title: i18n.t("plugins.uninstall.title", { name: id }),
        content: (
          <Text variant="paragraphMD">
            {i18n.t("plugins.uninstall.text", { name: id })}
          </Text>
        ),
        confirmButtonText: i18n.t("plugins.uninstall.confirm"),
        confirmButtonVariant: "critical",
      })
    ).unwrap();

    if (response !== ConfirmationDialogResponse.CONFIRM) return null;

    await window.api.pluginMgmtUninstall(id);
    return await fetchList(generation);
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

export type InstallPluginResult =
  | ({ status: "installed"; pluginId: string } & IPluginListResult)
  | { status: "cancelled" };

export const installPlugin = createAsyncThunk<
  InstallPluginResult,
  PluginMgmtInstallArgs,
  ThunkConfig
>("pluginsScreen/install", async (args, { getState, rejectWithValue }) => {
  const generation = currentGeneration(getState);
  try {
    // Main asks for any confirmation itself, in its own dialog.
    const result = await window.api.pluginMgmtInstall(args);
    if (result.status === "declined") return { status: "cancelled" };

    return {
      status: "installed",
      pluginId: result.pluginId,
      ...(await fetchList(generation)),
    };
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

// Keyed by installId so the slice can find the row; main's own concurrency
// limit bounds how many run at once.
export const inspectStagedPlugin = createAsyncThunk<
  PluginMgmtInspectResult,
  PluginMgmtInspectArgs & { installId: string },
  ThunkConfig
>("pluginsScreen/inspect", async (args, { rejectWithValue }) => {
  try {
    return await window.api.pluginMgmtInspect({
      zipPath: args.zipPath,
      origin: args.origin,
    });
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

const INSPECT_BATCH_SIZE = 4;

// Stages the files, then validates each picked zip right away so problems
// show before the user presses Install. Dropped zips are checked at install.
export const stageAndInspectFiles = createAsyncThunk<
  void,
  StagedInstallInput[],
  { state: RootState }
>("pluginsScreen/stageAndInspect", async (inputs, { dispatch, getState }) => {
  dispatch(stageInstallFiles(inputs));
  const ids = new Set(inputs.map((input) => input.installId));
  const pending = getState().pluginsScreen.install.items.filter(
    (item) => item.status === "validating" && ids.has(item.installId)
  );
  // Submitted in small waves so main's pending cap is never reached.
  for (let at = 0; at < pending.length; at += INSPECT_BATCH_SIZE) {
    await Promise.all(
      pending.slice(at, at + INSPECT_BATCH_SIZE).map((item) =>
        dispatch(
          inspectStagedPlugin({
            installId: item.installId,
            zipPath: item.path,
            origin: item.origin,
          })
        )
      )
    );
  }
});

const stagedItems = (getState: () => RootState) =>
  getState().pluginsScreen.install.items;

// Installs only the rows that were ready when the user clicked, one at a time,
// re-reading the queue each turn so a row removed while waiting is skipped. A
// row that finishes validating mid-batch was never reviewed, so it is left for
// another click. One failure does not stop the rest. The modal closes itself
// when every attempted row installed and nothing else is validating or ready:
// refused, invalid and cancelled rows do not hold it open, a failed install does.
export const installStagedFiles = createAsyncThunk<
  void,
  void,
  { state: RootState }
>("pluginsScreen/installStaged", async (_, { dispatch, getState }) => {
  dispatch(setInstallRunning(true));
  const queue = stagedItems(getState)
    .filter((item) => item.status === "staged")
    .map((item) => item.installId);
  let installed = 0;
  let failed = 0;
  try {
    for (const installId of queue) {
      const item = stagedItems(getState).find(
        (row) => row.installId === installId && row.status === "staged"
      );
      if (!item) continue;
      const action = await dispatch(
        installPlugin({
          zipPath: item.path,
          origin: item.origin,
          installId: item.installId,
          ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
        })
      );
      if (installPlugin.rejected.match(action)) failed += 1;
      else if (action.payload.status === "installed") installed += 1;
    }
  } finally {
    dispatch(setInstallRunning(false));
  }

  const leftover = stagedItems(getState).some(
    (item) => item.status === "validating" || item.status === "staged"
  );
  if (installed > 0 && failed === 0 && !leftover) {
    dispatch(closeInstallModal());
  }
});

// "canceled" is spelled as PluginMgmtLinkDevResult spells it; installPlugin's
// own "cancelled" is a separate, renderer-side status.
export type LinkDevPluginResult =
  | ({ status: "linked"; pluginId: string } & IPluginListResult)
  | { status: "canceled" };

// Takes no argument: main opens the folder dialog itself, so no renderer-chosen
// path crosses the boundary.
export const linkDevPlugin = createAsyncThunk<
  LinkDevPluginResult,
  void,
  ThunkConfig
>("pluginsScreen/linkDev", async (_, { getState, rejectWithValue }) => {
  const generation = currentGeneration(getState);
  try {
    const result = await window.api.pluginMgmtLinkDev();
    if (result.status === "canceled") return { status: "canceled" };
    return {
      status: "linked",
      pluginId: result.pluginId,
      ...(await fetchList(generation)),
    };
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

// Null on cancellation, as uninstallPlugin: an unchanged snapshot is not the
// same thing as the user backing out.
export const unlinkDevPlugin = createAsyncThunk<
  IPluginListResult | null,
  string,
  ThunkConfig
>("pluginsScreen/unlinkDev", async (id, thunkApi) => {
  const { dispatch, getState, rejectWithValue } = thunkApi;
  const generation = currentGeneration(getState);
  try {
    const { response } = await dispatch(
      confirmationDialog({
        title: i18n.t("plugins.unlink.title", { name: id }),
        content: (
          <Text variant="paragraphMD">
            {i18n.t("plugins.unlink.text", { name: id })}
          </Text>
        ),
        confirmButtonText: i18n.t("plugins.unlink.confirm"),
        confirmButtonVariant: "critical",
      })
    ).unwrap();

    if (response !== ConfirmationDialogResponse.CONFIRM) return null;

    await window.api.pluginMgmtUnlinkDev(id);
    return await fetchList(generation);
  } catch (error) {
    return rejectWithValue(toBareErrorMessage(error));
  }
});

export const revealPlugin = createAsyncThunk<void, string, ThunkConfig>(
  "pluginsScreen/reveal",
  async (id, { rejectWithValue }) => {
    try {
      await window.api.pluginMgmtReveal(id);
      return undefined;
    } catch (error) {
      return rejectWithValue(toBareErrorMessage(error));
    }
  }
);
