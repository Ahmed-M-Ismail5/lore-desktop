// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSlice } from "@reduxjs/toolkit";

import {
  disablePlugin,
  enablePlugin,
  inspectStagedPlugin,
  installPlugin,
  linkDevPlugin,
  loadPlugins,
  revealPlugin,
  uninstallPlugin,
  unlinkDevPlugin,
} from "../actions/pluginsManagement";

import type { PayloadAction } from "@reduxjs/toolkit";
import type {
  PluginMgmtInstallOrigin,
  PluginMgmtInstallPhase,
  PluginMgmtInstallProgressPayload,
} from "@shared/plugins/pluginManagementIpc";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

export type PluginsListStatus = "idle" | "loading" | "loaded" | "error";

// "refused" is decided at staging time (not a .zip). "validating" is a picked
// zip awaiting main's inspection; "staged" means it passed (or, for a drop,
// that main validates it at install time) and can be installed, "invalid"
// that it did not.
export type StagedInstallStatus =
  | "validating"
  | "staged"
  | "invalid"
  | "refused"
  | "installing"
  | "installed"
  | "failed"
  | "cancelled";

export interface IStagedInstall {
  installId: string;
  path: string;
  fileName: string;
  size: number | null;
  origin: PluginMgmtInstallOrigin;
  status: StagedInstallStatus;
  phase?: PluginMgmtInstallPhase;
  percent?: number;
  // For "refused" this is the i18n key; for "invalid" and "failed" the bare
  // message.
  error?: string;
  pluginId?: string;
  // Set by inspection of a valid zip.
  version?: string;
  existingVersion?: string;
  fingerprint?: string;
}

export type StagedInstallInput = Omit<IStagedInstall, "status">;

export interface IPluginsScreenInstallState {
  open: boolean;
  items: IStagedInstall[];
  // True while installStagedFiles walks the queue; the modal cannot close.
  running: boolean;
  // Failures outside any one file (the native picker rejecting).
  error: string | null;
}

export const REFUSED_INSTALL_KEY = "plugins.install.refused";

export interface IPluginsScreenState {
  open: boolean;
  selectedId: string | null;
  hideDisabled: boolean;
  records: PluginRecord[];
  listStatus: PluginsListStatus;
  listError: string | null;
  // Ids installed during this screen session, newest first; the visible-list
  // selector pins them to the top because the snapshot order from main is not
  // install order.
  recentlyInstalledIds: string[];
  // Ids with an enable/disable request in flight. The row label only flips on
  // the next snapshot, so a second click would re-send the same request; the
  // UI disables the control while the id is here.
  pendingToggleIds: string[];
  // Bumped by every broadcast snapshot. List responses carry the generation
  // they were requested under and are dropped if a newer snapshot has landed
  // since, so a slow refetch cannot overwrite fresher state.
  snapshotGeneration: number;
  install: IPluginsScreenInstallState;
  // Failures of the row and pane mutations have no staged row or modal to
  // carry them, so they surface here.
  mutationError: { pluginId: string; message: string } | null;
}

export interface IPluginListResult {
  records: PluginRecord[];
  generation: number;
}

const initialInstallState: IPluginsScreenInstallState = {
  open: false,
  items: [],
  running: false,
  error: null,
};

const isZipPath = (path: string) => /\.zip$/i.test(path);

const findStagedInstall = (
  state: IPluginsScreenState,
  installId: string
): IStagedInstall | undefined =>
  state.install.items.find((item) => item.installId === installId);

export const initialStateValue: IPluginsScreenState = {
  open: false,
  selectedId: null,
  hideDisabled: false,
  records: [],
  listStatus: "idle",
  listError: null,
  recentlyInstalledIds: [],
  pendingToggleIds: [],
  snapshotGeneration: 0,
  install: initialInstallState,
  mutationError: null,
};

// Broadcasts and refetches both carry the full snapshot, so records are
// replaced wholesale; a selection that is no longer in it is dropped.
function applyRecords(
  state: IPluginsScreenState,
  records: PluginRecord[]
): void {
  state.records = records;
  state.listStatus = "loaded";
  state.listError = null;
  if (state.selectedId && !records.some((r) => r.id === state.selectedId)) {
    state.selectedId = null;
  }
}

// A stale response changes nothing: the broadcast that superseded it already
// applied the authoritative records and set "loaded". In particular it must
// not end the loading state, which by then belongs to a newer request.
function applyListResult(
  state: IPluginsScreenState,
  result: IPluginListResult
): void {
  if (result.generation === state.snapshotGeneration) {
    applyRecords(state, result.records);
  }
}

// Shared by install and dev-link so the two pin orders cannot drift: newest
// first, no duplicates.
function pinRecentlyInstalled(
  state: IPluginsScreenState,
  pluginId: string
): void {
  state.recentlyInstalledIds = [
    pluginId,
    ...state.recentlyInstalledIds.filter((id) => id !== pluginId),
  ];
}

function markTogglePending(state: IPluginsScreenState, pluginId: string): void {
  if (state.pendingToggleIds.includes(pluginId)) return;
  state.pendingToggleIds.push(pluginId);
}

function clearTogglePending(
  state: IPluginsScreenState,
  pluginId: string
): void {
  state.pendingToggleIds = state.pendingToggleIds.filter(
    (id) => id !== pluginId
  );
}

// RTK's rejected shape narrowed to what these thunks carry: the bare
// rejectWithValue message, or the thrown error when nothing was rejected with.
type RejectedMutation = {
  payload: string | undefined;
  error: { message?: string };
};

function setMutationError(
  state: IPluginsScreenState,
  pluginId: string,
  action: RejectedMutation
): void {
  state.mutationError = {
    pluginId,
    message: action.payload ?? action.error.message ?? "",
  };
}

// Not "plugins": pluginContributionsSlice already owns the `plugins/` action
// prefix (`plugins/activated` and friends).
const pluginsScreenSlice = createSlice({
  name: "pluginsScreen",
  initialState: initialStateValue,
  reducers: {
    openPluginsScreen: (state) => {
      state.open = true;
      state.mutationError = null;
    },
    // Closing resets the staged queue, which would silently abandon the
    // files not yet installed; while the queue runs the screen stays put.
    closePluginsScreen: (state) => {
      if (state.install.running) return;
      state.open = false;
      state.install = initialInstallState;
      state.recentlyInstalledIds = [];
      state.mutationError = null;
    },
    dismissMutationError: (state) => {
      state.mutationError = null;
    },
    setSelectedPlugin: (state, action: PayloadAction<string | null>) => {
      state.selectedId = action.payload;
    },
    toggleHideDisabled: (state) => {
      state.hideDisabled = !state.hideDisabled;
    },
    openInstallModal: (state) => {
      state.install = { ...initialInstallState, open: true };
    },
    // A running queue owns the modal: nothing may close it until every
    // install has settled, so the request is dropped rather than deferred.
    closeInstallModal: (state) => {
      if (state.install.running) return;
      state.install = initialInstallState;
    },
    setPluginRecords: (state, action: PayloadAction<PluginRecord[]>) => {
      state.snapshotGeneration += 1;
      applyRecords(state, action.payload);
    },
    // For failures that happen before any thunk runs (e.g. the native file
    // picker rejecting); the modal stays usable.
    setInstallError: (state, action: PayloadAction<string>) => {
      state.install.error = action.payload;
    },
    stageInstallFiles: (state, action: PayloadAction<StagedInstallInput[]>) => {
      if (state.install.running) return;
      state.install.error = null;
      for (const input of action.payload) {
        const existing = state.install.items.findIndex(
          (item) => item.path === input.path
        );
        if (existing >= 0) {
          const { status } = state.install.items[existing];
          // A failed row's fingerprint is stale; a fresh pick must re-inspect.
          const replaceable =
            input.origin === "picker" &&
            (status === "invalid" || status === "failed");
          if (!replaceable) continue;
          state.install.items.splice(existing, 1);
        }
        const accepted = input.path !== "" && isZipPath(input.path);
        if (!accepted) {
          state.install.items.push({
            ...input,
            status: "refused",
            error: REFUSED_INSTALL_KEY,
          });
          continue;
        }
        // Main inspects only picker paths: a drop path is the renderer's own
        // claim, so a drop is validated at install, behind main's confirmation.
        state.install.items.push({
          ...input,
          status: input.origin === "picker" ? "validating" : "staged",
        });
      }
    },
    removeStagedInstall: (state, action: PayloadAction<string>) => {
      const item = findStagedInstall(state, action.payload);
      if (!item || item.status === "installing") return;
      state.install.items = state.install.items.filter(
        (candidate) => candidate.installId !== action.payload
      );
    },
    setInstallRunning: (state, action: PayloadAction<boolean>) => {
      state.install.running = action.payload;
    },
    // Progress for an id we are not tracking is dropped: it belongs to an
    // install started elsewhere (another window) or one already removed.
    installProgress: (
      state,
      action: PayloadAction<PluginMgmtInstallProgressPayload>
    ) => {
      const { installId, phase, percent, message } = action.payload;
      const item = findStagedInstall(state, installId);
      if (!item) return;
      item.phase = phase;
      // Main can re-emit an earlier figure after a retry inside one attempt;
      // the bar must not run backwards.
      if (percent !== undefined && percent >= (item.percent ?? 0)) {
        item.percent = percent;
      }
      if (phase === "failed") {
        item.status = "failed";
        item.error = message;
      }
    },
  },
  extraReducers(builder) {
    builder.addMatcher(loadPlugins.pending.match, (state) => {
      state.listStatus = "loading";
    });

    builder.addMatcher(loadPlugins.fulfilled.match, (state, action) => {
      applyListResult(state, action.payload);
    });

    // Bare message only — the UI owns the translated fallback copy.
    builder.addMatcher(loadPlugins.rejected.match, (state, action) => {
      // A failure older than the latest broadcast is dropped whole, as
      // applyListResult drops a stale success: its error would hide the fresh
      // records, and ending the loading state would end a newer request's.
      // Only a rejectWithValue rejection carries a generation; a thrown or
      // aborted one has none, and is treated as current so a real failure is
      // never swallowed.
      const { generation } = action.meta;
      if (generation !== undefined && generation !== state.snapshotGeneration) {
        return;
      }
      state.listStatus = "error";
      state.listError = action.payload ?? action.error.message ?? null;
    });

    builder.addMatcher(enablePlugin.pending.match, (state, action) => {
      markTogglePending(state, action.meta.arg);
    });

    builder.addMatcher(enablePlugin.fulfilled.match, (state, action) => {
      clearTogglePending(state, action.meta.arg);
      state.mutationError = null;
      applyListResult(state, action.payload);
    });

    builder.addMatcher(enablePlugin.rejected.match, (state, action) => {
      clearTogglePending(state, action.meta.arg);
      setMutationError(state, action.meta.arg, action);
    });

    builder.addMatcher(disablePlugin.pending.match, (state, action) => {
      markTogglePending(state, action.meta.arg);
    });

    builder.addMatcher(disablePlugin.fulfilled.match, (state, action) => {
      clearTogglePending(state, action.meta.arg);
      state.mutationError = null;
      applyListResult(state, action.payload);
    });

    builder.addMatcher(disablePlugin.rejected.match, (state, action) => {
      clearTogglePending(state, action.meta.arg);
      setMutationError(state, action.meta.arg, action);
    });

    // null payload means the confirmation dialog was cancelled.
    builder.addMatcher(uninstallPlugin.fulfilled.match, (state, action) => {
      if (action.payload !== null) {
        state.mutationError = null;
        applyListResult(state, action.payload);
      }
    });

    builder.addMatcher(uninstallPlugin.rejected.match, (state, action) => {
      setMutationError(state, action.meta.arg, action);
    });

    // null payload means the confirmation dialog was cancelled. Clearing a
    // selection that was the unlinked plugin needs no code here: applyRecords
    // drops a selectedId the new snapshot no longer contains.
    builder.addMatcher(unlinkDevPlugin.fulfilled.match, (state, action) => {
      if (action.payload !== null) {
        state.mutationError = null;
        applyListResult(state, action.payload);
      }
    });

    builder.addMatcher(unlinkDevPlugin.rejected.match, (state, action) => {
      setMutationError(state, action.meta.arg, action);
    });

    // A retried reveal that works clears the refusal the last one left.
    builder.addMatcher(revealPlugin.fulfilled.match, (state) => {
      state.mutationError = null;
    });

    // Reveal mutates nothing, but a refusal from main is still the only
    // feedback the user gets that the folder could not be opened.
    builder.addMatcher(revealPlugin.rejected.match, (state, action) => {
      setMutationError(state, action.meta.arg, action);
    });

    // A retry must not keep showing the previous attempt's message.
    builder.addMatcher(linkDevPlugin.pending.match, (state) => {
      state.install.error = null;
    });

    builder.addMatcher(linkDevPlugin.fulfilled.match, (state, action) => {
      if (action.payload.status === "canceled") return;

      const { pluginId } = action.payload;
      state.mutationError = null;
      applyListResult(state, action.payload);
      pinRecentlyInstalled(state, pluginId);
      state.selectedId = pluginId;
      // Same guard as closeInstallModal. The UI disables Link while the queue
      // runs, but the reducer must not depend on the UI honouring that.
      if (!state.install.running) state.install = initialInstallState;
    });

    // Link has no staged row to carry a failure, so it surfaces where
    // setInstallError puts picker failures: inline in the modal.
    builder.addMatcher(linkDevPlugin.rejected.match, (state, action) => {
      state.install.error = action.payload ?? action.error.message ?? null;
    });

    builder.addMatcher(inspectStagedPlugin.fulfilled.match, (state, action) => {
      const item = findStagedInstall(state, action.meta.arg.installId);
      if (item?.status !== "validating") return;
      const result = action.payload;
      if (result.status === "invalid") {
        item.status = "invalid";
        item.error = result.error;
        return;
      }
      item.status = "staged";
      item.pluginId = result.pluginId;
      item.version = result.version;
      item.existingVersion = result.existingVersion;
      item.fingerprint = result.fingerprint;
    });

    builder.addMatcher(inspectStagedPlugin.rejected.match, (state, action) => {
      const item = findStagedInstall(state, action.meta.arg.installId);
      if (item?.status !== "validating") return;
      item.status = "invalid";
      item.error = action.payload ?? action.error.message;
    });

    // Each attempt starts a fresh bar: percent and phase from a previous
    // failed attempt of the same file must not bleed into this one.
    builder.addMatcher(installPlugin.pending.match, (state, action) => {
      const item = findStagedInstall(state, action.meta.arg.installId);
      if (!item) return;
      item.status = "installing";
      item.phase = undefined;
      item.percent = undefined;
      item.error = undefined;
    });

    builder.addMatcher(installPlugin.fulfilled.match, (state, action) => {
      const item = findStagedInstall(state, action.meta.arg.installId);
      if (action.payload.status === "cancelled") {
        if (item) item.status = "cancelled";
        return;
      }

      const { pluginId } = action.payload;
      state.mutationError = null;
      applyListResult(state, action.payload);
      pinRecentlyInstalled(state, pluginId);
      state.selectedId = pluginId;
      if (item) {
        item.status = "installed";
        item.pluginId = pluginId;
        item.percent = 100;
      }
    });

    builder.addMatcher(installPlugin.rejected.match, (state, action) => {
      const item = findStagedInstall(state, action.meta.arg.installId);
      if (!item) return;
      item.status = "failed";
      item.error = action.payload ?? action.error.message;
    });
  },
});

export const {
  openPluginsScreen,
  closePluginsScreen,
  dismissMutationError,
  setSelectedPlugin,
  toggleHideDisabled,
  openInstallModal,
  closeInstallModal,
  setPluginRecords,
  setInstallError,
  stageInstallFiles,
  removeStagedInstall,
  setInstallRunning,
  installProgress,
} = pluginsScreenSlice.actions;

export default pluginsScreenSlice.reducer;
