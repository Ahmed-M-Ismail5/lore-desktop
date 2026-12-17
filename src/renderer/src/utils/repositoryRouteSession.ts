// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// True from route exit until the next route mount; a load alone never re-enables it. Post-write refreshes use
// the persisted last-loaded path and must not reopen a repository main unloaded.
let exited = false;

let mountCount = 0;

// Lets an in-flight load tell whether a route mounted after it started.
export const getRepositoryRouteMountCount = (): number => mountCount;

export const markRepositoryRouteExited = (): void => {
  exited = true;
};

export const markRepositoryRouteActive = (): void => {
  exited = false;
  mountCount += 1;
};

export const isRepositoryRouteExited = (): boolean => exited;

// Repositories whose post-write checkDirty refresh was skipped while exited;
// the next open must run it, since a plain reopen never clears stale dirty flags.
const pendingCheckDirty: Record<string, true> = Object.create(null);

export const recordSkippedCheckDirty = (repositoryPath: string): void => {
  pendingCheckDirty[repositoryPath] = true;
};

export const hasSkippedCheckDirty = (repositoryPath: string): boolean =>
  !!pendingCheckDirty[repositoryPath];

export const clearSkippedCheckDirty = (repositoryPath: string): void => {
  delete pendingCheckDirty[repositoryPath];
};
