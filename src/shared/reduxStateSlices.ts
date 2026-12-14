// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Main writes one row per key and refuses any other, so a renderer (or a
// plugin with raw ipcRenderer) cannot pick the row it writes.
export const PERSISTED_SLICE_KEYS = [
  "global",
  "auth",
  "branches",
  "users",
  "servers",
  "repositories",
  "repositoryView",
  "pendingViewApply",
] as const;

// Slices an instance also keeps under its own repository, so a second instance
// restores its own repository and view. `repositories` is scoped only for its
// `lastLoadedRepositoryHash`; its list stays shared.
export const SCOPED_SLICE_KEYS = [
  "repositories",
  "repositoryView",
  "pendingViewApply",
] as const;

// What a running instance takes from a repository's scoped rows when it
// switches to it; the load itself sets `lastLoadedRepositoryHash`.
export const ADOPTED_SCOPED_SLICE_KEYS = [
  "repositoryView",
  "pendingViewApply",
] as const satisfies readonly (typeof SCOPED_SLICE_KEYS)[number][];

export type PersistedSliceKey = (typeof PERSISTED_SLICE_KEYS)[number];

export type ReduxStateSlices = Partial<Record<PersistedSliceKey, unknown>>;

// The sync save cannot reject across sendSync, so failure travels as a value.
export type SaveReduxStateSyncResult =
  | { ok: true }
  | { ok: false; error: string };

export type AdoptReduxStateScopeResult =
  | { ok: true; slices: ReduxStateSlices }
  | { ok: false; error: string };

export const isPersistedSliceKey = (key: string): key is PersistedSliceKey =>
  (PERSISTED_SLICE_KEYS as readonly string[]).includes(key);
