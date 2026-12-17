// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import path from "path";

import { hashRepositoryPath } from "@shared/hashRepositoryPath";
import { ipcEvent } from "@shared/ipcEvents";
import { OBSERVABILITY_CONSENT_SETTING_KEYS } from "@shared/observability";
import { PERFORMANCE_SETTING_KEYS } from "@shared/performanceSettings";
import {
  ADOPTED_SCOPED_SLICE_KEYS,
  isPersistedSliceKey,
  SCOPED_SLICE_KEYS,
} from "@shared/reduxStateSlices";
import Database from "better-sqlite3";
import { app } from "electron";
import log from "electron-log";

import { ensureKnownRepositoryIdentityColumns } from "./knownRepositoryMigrations";
import { ensurePluginRegistryUserDisabledColumn } from "./pluginRegistryMigrations";
import { backupReduxState } from "./reduxStateBackup";
import { splitReduxStateIntoSlices } from "./reduxStateSlicesMigration";

import type { AppSettings } from "@shared/appSettings";
import type {
  AdoptReduxStateScopeResult,
  ReduxStateSlices,
  SaveReduxStateSyncResult,
} from "@shared/reduxStateSlices";
import type { Database as SQLiteDB } from "better-sqlite3";

export type RecentProject = { path: string; name: string; openedAt: number };

let db: SQLiteDB;
let reduxStateScope: string | null = null;
let pendingReduxStateScope: string | null = null;
const MAX_RECENT_PROJECTS = 10;

// Case-insensitive filesystems map one repository to several spellings.
export const reduxStateScopeForRepository = (
  repoPath: string
): string | null =>
  repoPath
    ? process.platform === "win32"
      ? repoPath.toLowerCase()
      : repoPath
    : null;

// Saves also write the scoped slices under this repository, and loads prefer
// them. Null (no repository) keeps the shared rows only.
export const setReduxStateScope = (repoPath: string) => {
  reduxStateScope = reduxStateScopeForRepository(repoPath);
  pendingReduxStateScope = null;
};

// For a repository opened in a running instance: its renderer still holds the
// previous state, which would overwrite the repository's scoped rows. Saves
// keep to the shared rows until the renderer adopts the scope, or a reloaded
// renderer loads the whole state.
export const deferReduxStateScope = (repoPath: string) => {
  const scope = reduxStateScopeForRepository(repoPath);
  if (scope && scope === reduxStateScope) return;
  reduxStateScope = null;
  pendingReduxStateScope = scope;
};

// Activates the deferred scope and returns its slices for the renderer to
// apply. A failed read throws before activation, leaving saves on the shared
// rows rather than writing stale state into the scope.
export const adoptReduxStateScope = (): ReduxStateSlices => {
  const scope = pendingReduxStateScope;
  if (!scope) return {};
  const scoped = readScopedSlices(scope);
  const slices: ReduxStateSlices = {};
  for (const key of ADOPTED_SCOPED_SLICE_KEYS) {
    if (Object.hasOwn(scoped, key)) slices[key] = scoped[key];
  }
  reduxStateScope = scope;
  pendingReduxStateScope = null;
  return slices;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const scopedPayload = (key: string, value: unknown): unknown =>
  key === "repositories"
    ? {
        lastLoadedRepositoryHash: isRecord(value)
          ? (value.lastLoadedRepositoryHash ?? "")
          : "",
      }
    : value;

export const setupDatabase = () => {
  const dbPath = path.join(app.getPath("userData"), "app_state.db");

  log.info("Opening db at:", dbPath);

  db = new Database(dbPath);

  // WAL mode allows concurrent reads/writes from multiple processes
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 3000");

  db.prepare(
    `
CREATE TABLE IF NOT EXISTS redux_state (
  id INTEGER PRIMARY KEY CHECK (id = 0),
  state TEXT NOT NULL CHECK (json_valid(state))
)
`
  ).run();

  // One row per persisted slice, so a save writes only what changed.
  // redux_state row 0 stays as the pre-split copy for a downgraded build.
  db.prepare(
    `
CREATE TABLE IF NOT EXISTS redux_state_slices (
  slice TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (json_valid(state))
)
`
  ).run();

  db.prepare(
    `
CREATE TABLE IF NOT EXISTS redux_state_scoped_slices (
  scope TEXT NOT NULL,
  slice TEXT NOT NULL,
  state TEXT NOT NULL CHECK (json_valid(state)),
  PRIMARY KEY (scope, slice)
)
`
  ).run();

  db.prepare(
    `
  CREATE TABLE IF NOT EXISTS app_settings (
    id INTEGER PRIMARY KEY CHECK (id = 0),
    settings TEXT NOT NULL CHECK (json_valid(settings))
  )
`
  ).run();

  db.prepare(
    `
  CREATE TABLE IF NOT EXISTS recent_projects (
    path TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    opened_at INTEGER NOT NULL
  )
`
  ).run();

  db.prepare(
    `
  CREATE TABLE IF NOT EXISTS open_instances (
    pid INTEGER PRIMARY KEY,
    repo_path TEXT NOT NULL
  )
`
  ).run();

  db.prepare(
    `
  CREATE TABLE IF NOT EXISTS plugin_registry (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    path TEXT NOT NULL,
    version TEXT NOT NULL,
    engines_urc TEXT NOT NULL,
    trust TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    user_disabled INTEGER NOT NULL DEFAULT 0,
    installed_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    manifest_json TEXT NOT NULL CHECK (json_valid(manifest_json)),
    error TEXT
  )
`
  ).run();

  db.prepare(
    `
  CREATE TABLE IF NOT EXISTS known_repositories (
    key TEXT PRIMARY KEY,
    path TEXT NOT NULL,
    source TEXT NOT NULL,
    added_at INTEGER
  )
`
  ).run();

  ensurePluginRegistryUserDisabledColumn(db);
  ensureKnownRepositoryIdentityColumns(db);
  try {
    splitReduxStateIntoSlices(db);
  } catch (error) {
    // Not fatal: load falls back to row 0, and the first save writes every slice.
    log.warn("Could not split the saved Redux state into slices:", error);
  }

  db.prepare(
    `
  CREATE INDEX IF NOT EXISTS idx_plugin_registry_source ON plugin_registry(source)
`
  ).run();
};

export const getDatabase = (): SQLiteDB => db;

export interface StateSaveTiming {
  stringifyMs: number;
  writeMs: number;
  bytes: number;
}

let stateSaveObserver: ((t: StateSaveTiming) => void) | undefined;

export const setStateSaveObserver = (fn?: (t: StateSaveTiming) => void) => {
  stateSaveObserver = fn;
};

// The payload comes from the renderer, which plugins can reach through raw
// ipcRenderer: any key outside the allow-list rejects the whole save, so a
// caller can never choose the row it writes.
export const saveReduxStateSlices = (slices: unknown) => {
  if (!slices || typeof slices !== "object" || Array.isArray(slices)) {
    throw new Error("Redux state save expects an object of slices");
  }
  const entries = Object.entries(slices);
  for (const [key, value] of entries) {
    if (!isPersistedSliceKey(key)) {
      throw new Error(
        `Refusing to save unknown Redux state slice ${JSON.stringify(key)}`
      );
    }
    if (value === undefined) {
      throw new Error(`Redux state slice ${key} has no value`);
    }
  }

  const upsert = db.prepare(`
    INSERT INTO redux_state_slices (slice, state) VALUES (?, json(?))
    ON CONFLICT(slice) DO UPDATE SET state = excluded.state
  `);

  // Every slice is serialized before the transaction opens, so the write
  // timing covers only SQLite; a slice that fails to serialize writes nothing.
  const stringifyStart = performance.now();
  const rows = entries.map(([key, value]): [string, string] => [
    key,
    JSON.stringify(value),
  ]);
  const scope = reduxStateScope;
  const scopedRows = scope
    ? entries
        .filter(([key]) =>
          (SCOPED_SLICE_KEYS as readonly string[]).includes(key)
        )
        .map(([key, value]): [string, string] => [
          key,
          JSON.stringify(scopedPayload(key, value)),
        ])
    : [];
  const upsertScoped = db.prepare(`
    INSERT INTO redux_state_scoped_slices (scope, slice, state) VALUES (?, ?, json(?))
    ON CONFLICT(scope, slice) DO UPDATE SET state = excluded.state
  `);
  const writeStart = performance.now();
  db.transaction(() => {
    for (const [key, json] of rows) {
      upsert.run(key, json);
    }
    for (const [key, json] of scopedRows) {
      upsertScoped.run(scope, key, json);
    }
  })();
  const writeEnd = performance.now();
  log.debug("Redux state saved:", entries.map(([key]) => key).join(", "));
  if (stateSaveObserver) {
    try {
      stateSaveObserver({
        stringifyMs: writeStart - stringifyStart,
        writeMs: writeEnd - writeStart,
        bytes: rows.reduce((sum, [, json]) => sum + Buffer.byteLength(json), 0),
      });
    } catch {
      // Diagnostics must never fail a save that already succeeded.
    }
  }
};

const readScopedSlices = (scope: string): Record<string, unknown> => {
  const rows = db
    .prepare(
      "SELECT slice, state FROM redux_state_scoped_slices WHERE scope = ?"
    )
    .all(scope) as { slice: string; state: string }[];
  const slices: Record<string, unknown> = {};
  for (const row of rows) {
    if (!(SCOPED_SLICE_KEYS as readonly string[]).includes(row.slice)) continue;
    try {
      slices[row.slice] = JSON.parse(row.state);
    } catch {
      log.warn(`Ignoring invalid scoped Redux state slice ${row.slice}`);
    }
  }
  return slices;
};

const overlayScopedSlices = (state: Record<string, unknown>) => {
  if (!reduxStateScope) return state;
  for (const [slice, value] of Object.entries(
    readScopedSlices(reduxStateScope)
  )) {
    state[slice] =
      slice === "repositories"
        ? {
            ...(isRecord(state.repositories) ? state.repositories : {}),
            ...(isRecord(value) ? value : {}),
          }
        : value;
  }
  return state;
};

const loadSharedReduxState = () => {
  const slices = db
    .prepare("SELECT slice, state FROM redux_state_slices")
    .all() as { slice: string; state: string }[];

  if (slices.length > 0) {
    const state: Record<string, unknown> = {};
    for (const row of slices) {
      // A row a newer build added is not this build's to restore.
      if (!isPersistedSliceKey(row.slice)) continue;
      try {
        state[row.slice] = JSON.parse(row.state);
      } catch {
        throw new Error(
          `Invalid redux state JSON in SQLite slice ${row.slice}`
        );
      }
    }
    log.debug("Redux state loaded from slices");
    return state;
  }

  // No slice rows: the split did not run or found nothing, so the pre-split
  // row is still the saved state.
  const row = db
    .prepare("SELECT state FROM redux_state WHERE id = 0")
    .get() as { state: string };

  if (row?.state) {
    try {
      log.debug("Redux state loaded");
      return JSON.parse(row.state);
    } catch {
      throw new Error("Invalid redux state JSON in SQLite");
    }
  }

  log.debug("No Redux state found in SQLite");
  return {};
};

export const loadReduxState = () => {
  // A renderer that loads everything holds no stale state to keep out.
  if (pendingReduxStateScope) {
    reduxStateScope = pendingReduxStateScope;
    pendingReduxStateScope = null;
  }
  const state = loadSharedReduxState();
  return isRecord(state) ? overlayScopedSlices(state) : state;
};

// Merges over the stored row: callers save only the keys they own (main's
// window-size save would otherwise erase everything else, consent included).
// Immediate, so a second instance cannot write between the read and the write.
export const saveAppSettings = (settings: AppSettings) => {
  db.transaction(() => {
    const merged = { ...loadAppSettings(), ...settings };
    db.prepare(
      `
    INSERT INTO app_settings (id, settings) VALUES (0, json(?))
    ON CONFLICT(id) DO UPDATE SET settings = excluded.settings
  `
    ).run(JSON.stringify(merged));
  }).immediate();
  log.debug("App settings saved");
};

const restrictedSettingKeys: readonly string[] = [
  ...OBSERVABILITY_CONSENT_SETTING_KEYS,
  ...PERFORMANCE_SETTING_KEYS,
];

// The renderer, plugins included, is untrusted: accept only a plain object and
// drop main-owned keys, which only their dedicated IPC paths may write.
const sanitizeRendererAppSettings = (value: unknown): AppSettings | null => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return Object.fromEntries(
    Object.entries(value).filter(
      ([key]) => !restrictedSettingKeys.includes(key)
    )
  ) as AppSettings;
};

export const loadAppSettings = () => {
  const row = db
    .prepare("SELECT settings FROM app_settings WHERE id = 0")
    .get() as { settings?: string } | undefined;

  if (row?.settings) {
    try {
      const parsed = JSON.parse(row.settings) as AppSettings;
      log.debug("App settings loaded");
      return parsed;
    } catch {
      throw new Error("Invalid app settings JSON in SQLite");
    }
  }

  log.debug("No app settings found in SQLite");
  return {} as AppSettings;
};

export const addRecentProject = (projectPath: string, name: string) => {
  const insert = db.prepare(`
    INSERT INTO recent_projects (path, name, opened_at) VALUES (?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET name = excluded.name, opened_at = excluded.opened_at
  `);

  const prune = db.prepare(`
    DELETE FROM recent_projects WHERE path NOT IN (
      SELECT path FROM recent_projects ORDER BY opened_at DESC LIMIT ?
    )
  `);

  db.transaction(() => {
    insert.run(projectPath, name, Date.now());
    prune.run(MAX_RECENT_PROJECTS);
  })();
};

export const loadRecentProjects = (): RecentProject[] => {
  const rows = db
    .prepare(
      "SELECT path, name, opened_at FROM recent_projects ORDER BY opened_at DESC LIMIT ?"
    )
    .all(MAX_RECENT_PROJECTS) as {
    path: string;
    name: string;
    opened_at: number;
  }[];

  return rows.map((row) => ({
    path: row.path,
    name: row.name,
    openedAt: row.opened_at,
  }));
};

export const removeRecentProjectIfUnchanged = (
  projectPath: string,
  openedAt: number
) => {
  db.prepare(
    "DELETE FROM recent_projects WHERE path = ? AND opened_at = ?"
  ).run(projectPath, openedAt);
};

type RepositoryIdentity = { path: string; hash: string };

// Payloads name their repository by path or path hash; a moved repository's
// identifiers must follow it or its saved view is unreachable at the new path.
const rekeyScopedSlice = (
  slice: string,
  value: unknown,
  from: RepositoryIdentity,
  to: RepositoryIdentity
): unknown => {
  if (!isRecord(value)) return value;
  if (slice === "repositoryView" && isRecord(value.byRepositoryPath)) {
    const byPath: Record<string, unknown> = Object.create(null);
    const entries = Object.entries(value.byRepositoryPath);
    const hasSource = entries.some(([key]) => key === from.hash);
    for (const [key, view] of entries) {
      if (key === to.hash && hasSource) continue;
      byPath[key === from.hash ? to.hash : key] = view;
    }
    return { ...value, byRepositoryPath: byPath };
  }
  if (
    slice === "pendingViewApply" &&
    isRecord(value.pending) &&
    value.pending.repositoryPath === from.path
  ) {
    return { ...value, pending: { ...value.pending, repositoryPath: to.path } };
  }
  if (
    slice === "repositories" &&
    value.lastLoadedRepositoryHash === from.hash
  ) {
    return { ...value, lastLoadedRepositoryHash: to.hash };
  }
  return value;
};

// The source's rows replace the target's: rows already there may be left by a previous
// repository at that path. All-or-nothing, so a failure leaves the source rows intact.
export const migrateReduxStateScope = (
  sourcePath: string,
  targetPath: string
) => {
  const source = reduxStateScopeForRepository(sourcePath);
  const target = reduxStateScopeForRepository(targetPath);
  if (!source || !target || source === target) return;
  const sourceHash = hashRepositoryPath(sourcePath);
  const targetHash = hashRepositoryPath(targetPath);
  db.transaction(() => {
    const rows = db
      .prepare(
        "SELECT slice, state FROM redux_state_scoped_slices WHERE scope = ?"
      )
      .all(source) as { slice: string; state: string }[];
    // Rows at the target are leftovers of a previous occupant, including slices
    // the source lacks, so none may survive.
    db.prepare("DELETE FROM redux_state_scoped_slices WHERE scope = ?").run(
      target
    );
    const upsert = db.prepare(
      `INSERT OR REPLACE INTO redux_state_scoped_slices (scope, slice, state)
       VALUES (?, ?, json(?))`
    );
    for (const row of rows) {
      let state = row.state;
      try {
        state = JSON.stringify(
          rekeyScopedSlice(
            row.slice,
            JSON.parse(row.state),
            { path: sourcePath, hash: sourceHash },
            { path: targetPath, hash: targetHash }
          )
        );
      } catch {
        log.warn(`Moving unparsed scoped Redux state slice ${row.slice}`);
      }
      upsert.run(target, row.slice, state);
    }
    db.prepare("DELETE FROM redux_state_scoped_slices WHERE scope = ?").run(
      source
    );
  })();
};
export const removeRecentProject = (projectPath: string) => {
  db.prepare("DELETE FROM recent_projects WHERE path = ?").run(projectPath);
};

export const clearRecentProjects = () => {
  db.prepare("DELETE FROM recent_projects").run();
};

export interface FolderIdentity {
  dev: string;
  ino: string;
}

export interface KnownRepositoryRecord {
  path: string;
  // null for rows admitted before identities were recorded, until backfilled.
  identity: FolderIdentity | null;
}

// Re-admitting a path keeps its first source and time: those record how main
// first came to trust it. refreshIdentity replaces the recorded identity with
// the folder there now, for an admission main witnessed itself (a re-clone or a
// restore from backup leaves a new folder at the same path). It updates every
// row for this exact path, so a confirmed entry's legacy alias key stays in
// step, and never a row for a different path.
export const addKnownRepository = (
  key: string,
  repoPath: string,
  source: string,
  identity: FolderIdentity | null = null,
  refreshIdentity = false
) => {
  db.transaction(() => {
    db.prepare(
      `
    INSERT INTO known_repositories (key, path, source, added_at, dev, ino)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(key) DO NOTHING
  `
    ).run(
      key,
      repoPath,
      source,
      Date.now(),
      identity?.dev ?? null,
      identity?.ino ?? null
    );
    if (refreshIdentity && identity) {
      db.prepare(
        "UPDATE known_repositories SET dev = ?, ino = ? WHERE path = ?"
      ).run(identity.dev, identity.ino, repoPath);
    }
  })();
};

export const findKnownRepositoryRecord = (
  key: string
): KnownRepositoryRecord | null => {
  const row = db
    .prepare("SELECT path, dev, ino FROM known_repositories WHERE key = ?")
    .get(key) as
    | { path: string; dev: string | null; ino: string | null }
    | undefined;
  if (!row) return null;
  return {
    path: row.path,
    identity:
      row.dev !== null && row.ino !== null
        ? { dev: row.dev, ino: row.ino }
        : null,
  };
};

// Only fills rows that have none: a recorded identity is never overwritten,
// or a retargeted path could launder itself through a later load.
export const backfillKnownRepositoryIdentity = (
  repoPath: string,
  identity: FolderIdentity
) => {
  db.prepare(
    "UPDATE known_repositories SET dev = ?, ino = ? WHERE path = ? AND dev IS NULL"
  ).run(identity.dev, identity.ino, repoPath);
};

export const findKnownRepositoryPath = (key: string): string | null => {
  const row = db
    .prepare("SELECT path FROM known_repositories WHERE key = ?")
    .get(key) as { path: string } | undefined;
  return row?.path ?? null;
};

export const removeKnownRepository = (key: string) => {
  db.prepare("DELETE FROM known_repositories WHERE key = ?").run(key);
};

// By path rather than key: a confirmed admission can file the same path
// under a second, older alias key (repositoryRegistry.ts), so a single
// key-based delete can leave one row behind.
export const removeKnownRepositoriesByPath = (path: string) => {
  db.prepare("DELETE FROM known_repositories WHERE path = ?").run(path);
};

export const registerOpenInstance = (pid: number, repoPath: string) => {
  db.prepare(
    `
    INSERT INTO open_instances (pid, repo_path) VALUES (?, ?)
    ON CONFLICT(pid) DO UPDATE SET repo_path = excluded.repo_path
  `
  ).run(pid, repoPath);
};

export const unregisterOpenInstance = (pid: number) => {
  db.prepare("DELETE FROM open_instances WHERE pid = ?").run(pid);
};

export const findInstancePidForRepo = (
  repoPath: string,
  excludePid: number
): number | null => {
  const rows = db
    .prepare("SELECT pid FROM open_instances WHERE repo_path = ? AND pid != ?")
    .all(repoPath, excludePid) as { pid: number }[];

  for (const row of rows) {
    try {
      process.kill(row.pid, 0);
      return row.pid;
    } catch {
      db.prepare("DELETE FROM open_instances WHERE pid = ?").run(row.pid);
    }
  }
  return null;
};

export const cleanupStaleInstances = () => {
  const rows = db.prepare("SELECT pid FROM open_instances").all() as {
    pid: number;
  }[];

  for (const row of rows) {
    try {
      process.kill(row.pid, 0);
    } catch {
      db.prepare("DELETE FROM open_instances WHERE pid = ?").run(row.pid);
    }
  }
};

export function initDbIPC(ipcMain: Electron.IpcMain) {
  // Redux state IPC
  ipcMain.handle(ipcEvent.SAVE_REDUX_STATE, (_event, slices: unknown) => {
    saveReduxStateSlices(slices);
  });

  // returnValue is set on every path: an unset one leaves the renderer's
  // sendSync blocked for good.
  ipcMain.on(ipcEvent.SAVE_REDUX_STATE_SYNC, (event, slices: unknown) => {
    let result: SaveReduxStateSyncResult;
    try {
      saveReduxStateSlices(slices);
      result = { ok: true };
    } catch (error) {
      log.error("Redux state save on unload failed:", error);
      result = { ok: false, error: String((error as Error)?.message ?? error) };
    }
    event.returnValue = result;
  });

  ipcMain.handle(ipcEvent.LOAD_REDUX_STATE, () => {
    return loadReduxState();
  });

  ipcMain.on(ipcEvent.ADOPT_REDUX_STATE_SCOPE, (event) => {
    let result: AdoptReduxStateScopeResult;
    try {
      result = { ok: true, slices: adoptReduxStateScope() };
    } catch (error) {
      log.error("Could not adopt the repository's saved state:", error);
      result = { ok: false, error: String((error as Error)?.message ?? error) };
    }
    event.returnValue = result;
  });

  // Plugins can reach raw ipcRenderer, so main bounds this itself: the
  // renderer needs it at most once, at boot.
  let reduxStateBackupTaken = false;
  ipcMain.handle(ipcEvent.BACKUP_REDUX_STATE, () => {
    if (reduxStateBackupTaken) return;
    reduxStateBackupTaken = true;
    const file = backupReduxState(db, app.getPath("userData"));
    if (file) {
      log.warn("Redux state could not be restored; backed up to:", file);
    } else {
      log.warn("Redux state could not be restored; nothing stored to back up");
    }
  });

  // App settings IPC
  ipcMain.handle(ipcEvent.SAVE_APP_SETTINGS, (_event, appSettings: unknown) => {
    const settings = sanitizeRendererAppSettings(appSettings);
    if (!settings) {
      log.warn("Ignoring app settings save: payload is not a plain object");
      return;
    }
    saveAppSettings(settings);
  });

  ipcMain.handle(ipcEvent.LOAD_APP_SETTINGS, () => {
    return loadAppSettings();
  });
}

export function shutdownDbIPC() {
  try {
    db.close();
  } catch (e) {
    log.error("Error during DB shutdown:", e);
  }
}
