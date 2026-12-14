// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { randomBytes } from "crypto";
import { existsSync, mkdirSync, readdirSync, rmSync } from "fs";
import path from "path";

import { STABLE_USER_DATA_DIR } from "@shared/plugins/pluginsRoot";
import { app } from "electron";
import log from "electron-log";

export { STABLE_USER_DATA_DIR };

// Pin the userData directory to a stable, install-independent location. Must be
// called once, early in app startup, BEFORE setupDatabase() or any other
// app.getPath("userData") consumer.
export function applyAppIdentity(): void {
  const userDataPath = path.join(app.getPath("appData"), STABLE_USER_DATA_DIR);

  // Electron auto-creates the default userData dir, but a path set via
  // setPath() is not created for us — better-sqlite3 needs it to exist.
  if (!existsSync(userDataPath)) {
    mkdirSync(userDataPath, { recursive: true });
  }

  app.setPath("userData", userDataPath);
  log.info("Pinned userData path to:", userDataPath);
}

const INSTANCE_CACHE_DIR = "instance-cache";
const INSTANCE_CACHE_PREFIX = "pid-";
// `pid-<pid>-<launch id>`; the bare `pid-<pid>` form is still cleaned up.
const INSTANCE_CACHE_NAME = /^pid-(\d+)(?:-[0-9a-f]+)?$/;

export function instanceCacheRoot(appData: string): string {
  return path.join(appData, STABLE_USER_DATA_DIR, INSTANCE_CACHE_DIR);
}

// Two Chromium processes cannot share one cache dir (the second fails to move
// it and loses its GPU cache), so a spawned instance gets its own. Must run
// before the app is ready; shared data stays under the pinned userData. The
// launch id keeps a recycled PID from inheriting a dead instance's cache.
export function applySpawnedSessionData(
  env: NodeJS.ProcessEnv = process.env,
  pid: number = process.pid,
  launchId: string = randomBytes(4).toString("hex")
): string | null {
  if (!env.LORE_SPAWNED) return null;
  const dir = path.join(
    instanceCacheRoot(app.getPath("appData")),
    `${INSTANCE_CACHE_PREFIX}${pid}-${launchId}`
  );
  app.setPath("sessionData", dir);
  return dir;
}

// Removes caches of spawned instances that are no longer running. Another
// cache under this process's PID belongs to a dead instance that had it.
export function cleanupStaleInstanceCaches(
  ownDir: string | null = null,
  isAlive: (pid: number) => boolean = isProcessAlive
): void {
  const root = instanceCacheRoot(app.getPath("appData"));
  try {
    for (const name of readdirSync(root)) {
      const match = INSTANCE_CACHE_NAME.exec(name);
      if (!match) continue;
      const dir = path.join(root, name);
      if (dir === ownDir) continue;
      const pid = Number(match[1]);
      if (pid !== process.pid && isAlive(pid)) continue;
      rmSync(dir, { recursive: true, force: true });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log.warn("Could not clean stale instance caches:", error);
    }
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
