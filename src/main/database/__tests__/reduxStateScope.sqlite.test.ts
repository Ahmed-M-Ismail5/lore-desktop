// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import fs from "fs";
import os from "os";
import path from "path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  adoptReduxStateScope,
  deferReduxStateScope,
  getDatabase,
  loadReduxState,
  saveReduxStateSlices,
  setReduxStateScope,
  setupDatabase,
} from "../database";

const { userData } = vi.hoisted(() => ({ userData: { dir: "" } }));

vi.mock("electron", () => ({
  app: { getPath: () => userData.dir },
}));

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The list differs per saver, so a test can tell the shared list from one a
// scoped row replaced.
const stateFor = (repo: string, hash: string) => ({
  global: { migrationVersion: 8 },
  repositories: {
    list: {
      shared: { repositoryPath: "/repos/shared" },
      [hash]: { repositoryPath: repo },
    },
    lastLoadedRepositoryHash: hash,
  },
  repositoryView: { byRepositoryPath: { [repo]: { tab: repo } } },
  pendingViewApply: {
    pending: { repositoryPath: repo, repositoryId: `id-${hash}` },
  },
});

const scopedRows = (scope: string) =>
  getDatabase()
    .prepare(
      "SELECT slice, state FROM redux_state_scoped_slices WHERE scope = ? ORDER BY slice"
    )
    .all(scope);

beforeEach(() => {
  userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), "redux-scope-db-"));
  setReduxStateScope("");
});

afterEach(() => {
  getDatabase()?.close();
  fs.rmSync(userData.dir, { recursive: true, force: true });
});

describe("per-repository Redux state", () => {
  it("each instance restores its own repository, view and pending apply after the other saved last", () => {
    setupDatabase();

    setReduxStateScope("/repos/a");
    saveReduxStateSlices(stateFor("/repos/a", "ha"));
    setReduxStateScope("/repos/b");
    saveReduxStateSlices(stateFor("/repos/b", "hb"));

    setReduxStateScope("/repos/a");
    const a = loadReduxState() as ReturnType<typeof stateFor>;
    expect(a.repositories.lastLoadedRepositoryHash).toBe("ha");
    expect(a.repositoryView.byRepositoryPath).toHaveProperty("/repos/a");
    expect(a.repositoryView.byRepositoryPath).not.toHaveProperty("/repos/b");
    expect(a.pendingViewApply.pending.repositoryId).toBe("id-ha");
    expect(a.repositories.list).toEqual(
      stateFor("/repos/b", "hb").repositories.list
    );

    setReduxStateScope("/repos/b");
    const b = loadReduxState() as ReturnType<typeof stateFor>;
    expect(b.repositories.lastLoadedRepositoryHash).toBe("hb");
    expect(b.pendingViewApply.pending.repositoryId).toBe("id-hb");
  });

  it("keeps the repository list shared", () => {
    setupDatabase();
    setReduxStateScope("/repos/a");
    saveReduxStateSlices(stateFor("/repos/a", "ha"));

    setReduxStateScope("/repos/b");
    const b = loadReduxState() as ReturnType<typeof stateFor>;
    expect(b.repositories.list).toEqual(
      stateFor("/repos/a", "ha").repositories.list
    );
  });

  it("falls back to the unscoped rows for a repository with no scoped state", () => {
    setupDatabase();
    saveReduxStateSlices(stateFor("/repos/old", "old"));

    setReduxStateScope("/repos/new");
    const state = loadReduxState() as ReturnType<typeof stateFor>;
    expect(state.repositories.lastLoadedRepositoryHash).toBe("old");
    expect(state.repositoryView.byRepositoryPath).toHaveProperty("/repos/old");
  });

  it("writes no scoped rows without a repository", () => {
    setupDatabase();
    saveReduxStateSlices(stateFor("/repos/a", "ha"));
    const count = getDatabase()
      .prepare("SELECT COUNT(*) AS n FROM redux_state_scoped_slices")
      .get() as { n: number };
    expect(count.n).toBe(0);
  });
});

describe("opening a repository in a running instance", () => {
  // A no-repository startup, then repository A is picked: the renderer still
  // holds the shared state, which here names another repository.
  const startWithoutRepositoryThenOpenA = () => {
    setupDatabase();
    setReduxStateScope("/repos/a");
    saveReduxStateSlices(stateFor("/repos/a", "ha"));
    setReduxStateScope("/repos/other");
    saveReduxStateSlices(stateFor("/repos/other", "ho"));

    setReduxStateScope("");
    loadReduxState();
    deferReduxStateScope("/repos/a");
  };

  it("keeps saves out of the repository's scoped rows until the renderer adopts it", () => {
    startWithoutRepositoryThenOpenA();
    const before = scopedRows("/repos/a");

    saveReduxStateSlices(stateFor("/repos/other", "ho"));

    expect(scopedRows("/repos/a")).toEqual(before);
  });

  it("returns the repository's saved view and pending apply, then saves under it", () => {
    startWithoutRepositoryThenOpenA();

    const adopted = adoptReduxStateScope() as ReturnType<typeof stateFor>;
    expect(Object.keys(adopted).sort()).toEqual([
      "pendingViewApply",
      "repositoryView",
    ]);
    expect(adopted.repositoryView).toEqual(
      stateFor("/repos/a", "ha").repositoryView
    );
    expect(adopted.pendingViewApply.pending.repositoryId).toBe("id-ha");

    saveReduxStateSlices({ pendingViewApply: { pending: null } });
    const reloaded = loadReduxState() as ReturnType<typeof stateFor>;
    expect(reloaded.pendingViewApply).toEqual({ pending: null });
    expect(reloaded.repositories.lastLoadedRepositoryHash).toBe("ha");
  });

  it("adopts nothing when no repository was opened since the last adopt", () => {
    startWithoutRepositoryThenOpenA();
    adoptReduxStateScope();
    expect(adoptReduxStateScope()).toEqual({});
  });

  it("returns nothing for a repository with no scoped rows, and saves under it after", () => {
    setupDatabase();
    deferReduxStateScope("/repos/new");
    expect(adoptReduxStateScope()).toEqual({});

    saveReduxStateSlices(stateFor("/repos/new", "hn"));
    expect(scopedRows("/repos/new")).toHaveLength(3);
  });

  it("activates a deferred repository when a reloaded renderer loads the whole state", () => {
    startWithoutRepositoryThenOpenA();

    const state = loadReduxState() as ReturnType<typeof stateFor>;
    expect(state.pendingViewApply.pending.repositoryId).toBe("id-ha");
    expect(adoptReduxStateScope()).toEqual({});
  });

  it("leaves an already active repository active", () => {
    setupDatabase();
    setReduxStateScope("/repos/a");
    deferReduxStateScope("/repos/a");

    saveReduxStateSlices(stateFor("/repos/a", "ha"));
    expect(scopedRows("/repos/a")).toHaveLength(3);
  });
});
