// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { toForwardSlashes } from "./toForwardSlashes";
import { toRepositoryFullPath } from "./toRepositoryRelativePaths";

// Per-file change counters, keyed by absolute forward-slash path. User-controlled keys.
const fileGenerations: Record<string, number> = Object.create(null);
// Added/deleted paths may be directories whose children the watcher omits, so
// these bump every descendant image.
const treeGenerations: Record<string, number> = Object.create(null);
// Past this many tracked paths the tables are dropped and the epoch advances,
// so an evicted entry cannot revive a URL Chromium already cached.
const MAX_TRACKED_PATHS = 5000;
let overflowGeneration = 0;
// Unique per renderer load and per repository activation: the watcher is torn
// down between activations, so edits made while closed are never counted.
const sessionNonce = Date.now().toString(36);
let activationCount = 0;
let trackedPaths = 0;
const listeners = new Set<() => void>();
let attached = false;

// Windows volumes are case-insensitive, so spellings must share one key.
const normalizeKey = (path: string): string => {
  const key = toForwardSlashes(path);
  return typeof navigator !== "undefined" && /^win/i.test(navigator.platform)
    ? key.toLowerCase()
    : key;
};

const resetTables = () => {
  for (const table of [fileGenerations, treeGenerations]) {
    for (const key of Object.keys(table)) delete table[key];
  }
  trackedPaths = 0;
  overflowGeneration += 1;
};

// Status refreshes re-run the load for the open repository without touching the
// watcher; only a new path or a reopen after close restarts it.
let activeRepositoryPath: string | null = null;

export const markMarkdownImageRepositoryActivated = (
  repositoryPath: string
) => {
  if (activeRepositoryPath === repositoryPath) return;
  activeRepositoryPath = repositoryPath;
  activationCount += 1;
  notify();
};

export const markMarkdownImageRepositoryClosed = () => {
  activeRepositoryPath = null;
};

const bump = (table: Record<string, number>, key: string) => {
  if (!(key in table)) trackedPaths += 1;
  table[key] = (table[key] ?? 0) + 1;
};

const notify = () => {
  for (const listener of listeners) listener();
};

// Attached lazily and never detached: the counters must outlive any one preview
// so a reopened README does not reuse a cached response for a changed image.
const ensureAttached = () => {
  if (attached || typeof window === "undefined" || !window.api) return;
  attached = true;
  window.api.onRepositoryFsChange((_event, { added, modified, deleted }) => {
    for (const path of [...added, ...modified, ...deleted]) {
      const key = normalizeKey(path);
      bump(fileGenerations, key);
    }
    for (const path of [...added, ...deleted]) {
      const key = normalizeKey(path);
      bump(treeGenerations, key);
    }
    if (trackedPaths > MAX_TRACKED_PATHS) resetTables();
    notify();
  });
  // An overflow does not name its files, so every image is treated as changed.
  window.api.onRepositoryFsOverflow(() => {
    resetTables();
    notify();
  });
};

export const getMarkdownImageGeneration = (
  repositoryPath: string,
  imagePath: string
): string => {
  ensureAttached();
  const key = normalizeKey(
    toRepositoryFullPath(repositoryPath, imagePath)
  );
  let ancestors = 0;
  for (let i = key.indexOf("/", 1); i !== -1; i = key.indexOf("/", i + 1)) {
    ancestors += treeGenerations[key.slice(0, i)] ?? 0;
  }
  return `${sessionNonce}.${activationCount}.${overflowGeneration}.${fileGenerations[key] ?? 0}.${ancestors}`;
};

export const subscribeMarkdownImageGeneration = (
  listener: () => void
): (() => void) => {
  ensureAttached();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
