// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { NOT_A_REPOSITORY_ERROR } from "@shared/loreErrors";

export class SourceSwitchedError extends Error {
  constructor() {
    super("Source repository is no longer the active repository");
  }
}

export interface InstanceLifecycleDeps {
  pid: number;
  normalizeRepositoryPath: (rawPath: string) => Promise<string>;
  setRepositoryPathAndInitFS: (
    newPath: string,
    signal?: AbortSignal,
    isCanonical?: boolean,
    isStillCurrent?: () => boolean
  ) => Promise<boolean>;
  setIsValidRepositoryPath: (isValid: boolean) => void;
  unloadRepository: () => void;
  registerOpenInstance: (pid: number, repositoryPath: string) => void;
  unregisterOpenInstance: (pid: number) => void;
  prepareMovedRepository: (
    sourcePath: string,
    targetPath: string,
    signal?: AbortSignal,
    sourceKey?: string
  ) => Promise<() => Promise<void>>;
  removeRepositoryRecords: (
    repositoryPath: string,
    options: { removeBackups: boolean; sourceKey?: string }
  ) => Promise<void>;
  rebuildMenuWithRecentProjects: () => void;
  startDeferredWatcher: () => void;
}

export function createInstanceLifecycleCallbacks(deps: InstanceLifecycleDeps) {
  async function onInstanceMoved(
    sourcePath: string,
    targetPath: string,
    isSourceLoaded: () => boolean,
    signal?: AbortSignal,
    sourceKey?: string
  ): Promise<void> {
    // Resolved now the target exists, so a symlinked parent gives the same
    // spelling findInstancePidForRepo and the registry look up by.
    const canonicalTarget = await deps.normalizeRepositoryPath(targetPath);
    // Aborted means the caller's deadline passed and it already reported
    // failure; a late finish must not activate or migrate anything.
    signal?.throwIfAborted();
    // Registry writes are deferred until the destination validates, so a
    // deadline anywhere before that leaves main, the renderer and the
    // records on the source and the target unregistered.
    const commitMigration = await deps.prepareMovedRepository(
      sourcePath,
      canonicalTarget,
      signal,
      sourceKey
    );
    signal?.throwIfAborted();
    // Validated even when the source is no longer loaded: the guard in
    // setRepositoryPathAndInitFS then skips only activation, so an unverified
    // target is never committed to the registry.
    try {
      const isValid = await deps.setRepositoryPathAndInitFS(
        canonicalTarget,
        signal,
        true,
        isSourceLoaded
      );
      signal?.throwIfAborted();
      // No yield follows setRepositoryPathAndInitFS's isStillCurrent guard
      // (it throws SourceSwitchedError), so a changed loaded path here is
      // our own activation, not a user switch.
      // A failed check must not mark a repository opened meanwhile invalid.
      if (isValid || isSourceLoaded()) deps.setIsValidRepositoryPath(isValid);
      if (!isValid) {
        throw new Error(`${NOT_A_REPOSITORY_ERROR}: ${canonicalTarget}`);
      }
      void commitMigration();
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof SourceSwitchedError) {
        void commitMigration();
        deps.rebuildMenuWithRecentProjects();
        return;
      }
      // The files already moved: unload rather than stay on the missing
      // source, and drop its records, but do not keep an unverified target.
      // Skip the unload if the user opened another repository meanwhile.
      if (isSourceLoaded()) {
        deps.unloadRepository();
        deps.unregisterOpenInstance(deps.pid);
      }
      void deps.removeRepositoryRecords(sourcePath, {
        removeBackups: false,
        sourceKey,
      });
      deps.rebuildMenuWithRecentProjects();
      throw error;
    }
    try {
      deps.registerOpenInstance(deps.pid, canonicalTarget);
    } finally {
      // Activation already switched paths; the watcher must start even if
      // registration throws. Last: startup is synchronous and can stall on a
      // bad share, so nothing deadline-bound may run after it.
      deps.startDeferredWatcher();
    }
    deps.rebuildMenuWithRecentProjects();
  }

  function onInstanceDeleted(
    deletedPath: string,
    sourceStillLoaded: boolean,
    sourceKey?: string
  ): void {
    if (sourceStillLoaded) {
      deps.unloadRepository();
      deps.unregisterOpenInstance(deps.pid);
    }
    void deps.removeRepositoryRecords(deletedPath, {
      removeBackups: true,
      sourceKey,
    });
    deps.rebuildMenuWithRecentProjects();
  }

  return { onInstanceMoved, onInstanceDeleted };
}
