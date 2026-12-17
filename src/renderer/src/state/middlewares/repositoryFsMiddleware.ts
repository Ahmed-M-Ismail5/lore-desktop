// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { commonFolder } from "@renderer/utils/commonFolder";
import i18nInstance from "@renderer/utils/i18n";
import { isIgnoreRuleFile } from "@renderer/utils/isIgnoreRuleFile";
import { startAfterRunningScans } from "@renderer/utils/runningScans";
import { loadedDirectoriesUnder } from "@renderer/utils/scanScope";
import { getStatusFilesSummary } from "@renderer/utils/statusFilesSummary";
import {
  isInRepository,
  toRepositoryRelativePathOrNull,
} from "@renderer/utils/toRepositoryRelativePaths";
import { safeDecode } from "@renderer/utils/urlHelpers";
import { ConflictResolutionSide } from "@shared/conflicts";
import { MAX_PENDING_PATHS } from "@shared/fs";
import { isRepositoryNotLoadedError } from "@shared/loreErrors";
import { SCAN_AUTO_THRESHOLD } from "@shared/scan";

import { createSessionLoadedRepository } from "./sessionLoadedRepository";
import { filesTreeListDirectories } from "../actions/filesTreeListDirectories";
import { filesTreeLoadFile } from "../actions/filesTreeLoadFile";
import { loreLoadRepository } from "../actions/loreLoadRepository";
import { loreMarkDirty } from "../actions/loreMarkDirty";
import { loreRepositoryScan } from "../actions/loreRepositoryScan";
import { markFileAsResolved } from "../actions/markFileAsResolved";
import { reconcileAppliedRepositoryView } from "../actions/reconcileAppliedRepositoryView";
import { conflictResolutionSelector } from "../selectors/conflictResolutionSelector";
import { fileTreeSelectedPathSelector } from "../selectors/fileTreeSelectedPathSelector";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { addAlertBanner } from "../slices/alertBannersSlice";
import { invalidateFiles } from "../slices/filesTreeSlice";
import { addUnscannedChanges } from "../slices/repositoriesSlice";

import type { LoreMarkDirtyFailure } from "../actions/loreMarkDirty";
import type { LoreRepositoryScanRequest } from "../actions/loreRepositoryScan";
import type { AppDispatch, RootState } from "../store";
import type { Middleware, MiddlewareAPI } from "@reduxjs/toolkit";
import type { FsNode } from "@shared/fs";

// Parent dir taking into account posix/windows paths
const parentDir = (p: string): string => {
  if (!p) return p;
  const i = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  if (i <= 0) {
    return p;
  }
  return p.slice(0, i);
};

// Leading-slash form, which is the convention the file-tree actions and
// fileTreeSelectedPathSelector use. Watcher paths arrive in the platform's
// native separators while repositoryPath comes from the CLI argument, so the
// two can disagree on slash style — hence the shared normalising helper rather
// than a local prefix chop.
const relativeToRepo = (repoPath: string, fullPath: string): string => {
  const relative = toRepositoryRelativePathOrNull(repoPath, fullPath);
  // The tree is rooted at the repository, so a path outside it is not
  // addressable here; fall back to the root as before.
  return relative === null ? "/" : `/${relative}`;
};

// The active repository's own reconcilingCount matters alongside isSyncing,
// not instead of it: isSyncing covers the revisionSync that does the actual
// disk deletion for a view-filtered repo's dropped folders; reconcilingCount
// covers the rescan that runs after, which isSyncing clearing on sync's own
// resolution would otherwise leave racing the fs watcher for those same
// paths. Scoped to whichever repository is currently active (not global):
// reconciliation is invisible background work that can run for a while on a
// large repo, so a global flag would hold back an unrelated repository's
// watcher for that whole time if the user switched away mid-reconciliation.

// Above this many listings in one batch, only folders the tree has loaded are
// re-listed: a listing is dropped unless its folder is already in the tree, so
// the rest would cost an IPC round trip each for nothing.
export const MAX_BATCH_LISTINGS = 500;

const isLoadedDirectory = (nodes: FsNode[], path: string): boolean => {
  if (path === "/") return true;
  let level = nodes;
  let accumulated = "";
  for (const chunk of path.slice(1).split("/")) {
    accumulated = accumulated ? `${accumulated}/${chunk}` : chunk;
    const node = level.find((n) => n.relativePath === accumulated);
    if (!node?.children) return false;
    level = node.children;
  }
  return true;
};

const folderPathsByTree = new WeakMap<FsNode[], Set<string>>();

const knownFolderPaths = (nodes: FsNode[]): Set<string> => {
  let paths = folderPathsByTree.get(nodes);
  if (paths) return paths;
  const collected = new Set<string>();
  const walk = (list: FsNode[]) => {
    for (const node of list) {
      if (node.type !== "directory") continue;
      collected.add(node.relativePath);
      if (node.children) walk(node.children);
    }
  };
  walk(nodes);
  paths = collected;
  folderPathsByTree.set(nodes, paths);
  return paths;
};

const isKnownFolder = (nodes: FsNode[], path: string): boolean =>
  path === "/" || knownFolderPaths(nodes).has(path.slice(1));

const isUnder = (path: string, scope: string): boolean =>
  scope === "/" || path === scope || path.startsWith(`${scope}/`);

// The open conflict file renders from the variants + backup, not the working
// copy. A current-deleted conflict has no backed-up content, only the
// initialised flag, so check both.
const isConflictFileInResolution = (
  state: RootState,
  repositoryId: string,
  selectedFilePath: string
): boolean => {
  const unslashed = selectedFilePath.startsWith("/")
    ? selectedFilePath.slice(1)
    : selectedFilePath;
  return (
    !!state.submitFlow.conflictOriginalContents?.[repositoryId]?.[unslashed] ||
    !!state.submitFlow.conflictInitialized?.[repositoryId]?.[unslashed]
  );
};

// An unknown count (still counting, or the count failed) counts as large.
const isOverAutoScanLimit = (repository: { fileCount?: number }): boolean =>
  repository.fileCount === undefined ||
  repository.fileCount > SCAN_AUTO_THRESHOLD;

// A fileDirty write queues behind an in-flight scan, so a running scan buffers
// watcher batches like any other multi-step operation.
const isScanInFlight = (state: RootState): boolean => {
  const scanState = lastLoadedRepositorySelector(state)?.scanState;
  return scanState === "scanning" || scanState === "scanning-folder";
};

const areNonScanOpsInFlight = (state: RootState): boolean =>
  state.branches.isSwitchingBranch ||
  state.branches.isMergingBranch ||
  state.revisions.isCommitting ||
  state.revisions.isSyncing ||
  (lastLoadedRepositorySelector(state)?.reconcilingCount ?? 0) > 0;

const areOpsInFlight = (state: RootState): boolean =>
  areNonScanOpsInFlight(state) || isScanInFlight(state);

const openFsRefreshOperation = (): string =>
  toOperationRef(openOperation("backgroundRefresh", "fsChange"));

export const repositoryFsMiddleware: Middleware =
  (storeApi: MiddlewareAPI<AppDispatch, RootState>) => (next) => {
    const sessionLoaded = createSessionLoadedRepository(storeApi.getState);
    // Watcher batches buffered during a multi-step operation for a
    // post-operation flush. They can't just be dropped: batches are never
    // re-delivered, and the terminal checkDirty refresh only re-examines
    // paths already marked dirty.
    let suppressedFsBatch: {
      repositoryPath: string;
      paths: Set<string>;
      // An overflowed burst's folder, absolute; widened to the repository
      // when a second, different one arrives before the flush.
      overflowFolder?: string;
      overflowRelistOnly?: boolean;
      waitsForPostOpRefresh?: boolean;
    } | null = null;

    // False = the paths are not flagged; the caller must skip its checkDirty
    // read, which would silently drop the change from status.
    // Keyed by repository path, which is user-controlled.
    const unmarkedPathsByRepository: Record<string, string[]> =
      Object.create(null);

    const markUnmarkedPaths = async (repositoryPath: string): Promise<void> => {
      const paths = unmarkedPathsByRepository[repositoryPath];
      if (!paths) return;
      delete unmarkedPathsByRepository[repositoryPath];
      if (!(await markDirtyOrWarn(repositoryPath, paths))) return;
      const state = storeApi.getState();
      if (
        sessionLoaded.current()?.repositoryPath !== repositoryPath ||
        areOpsInFlight(state) ||
        lastLoadedRepositorySelector(state)?.repositoryPath !== repositoryPath
      ) {
        return;
      }
      storeApi.dispatch(
        loreLoadRepository({
          path: repositoryPath,
          statusArgs: { staged: true, checkDirty: true },
          localStatus: true,
          operation: openFsRefreshOperation(),
          respectRouteExit: true,
        })
      );
    };

    const markDirtyOrWarn = async (
      repositoryPath: string,
      paths: string[]
    ): Promise<boolean> => {
      try {
        await storeApi
          .dispatch(loreMarkDirty({ repositoryPath, paths }))
          .unwrap();
        return true;
      } catch (failure) {
        const { message, unmarkedPaths: unmarked } =
          (failure as Partial<LoreMarkDirtyFailure> | undefined) ?? {};
        // Main refuses a repository that is no longer loaded, and unloads it
        // before the store's loaded repository changes (opening the home page
        // never changes it); keep what wasn't marked for when it is back.
        if (
          isRepositoryNotLoadedError(message) ||
          lastLoadedRepositorySelector(storeApi.getState())?.repositoryPath !==
            repositoryPath
        ) {
          if (unmarked?.length) {
            unmarkedPathsByRepository[repositoryPath] = [
              ...(unmarkedPathsByRepository[repositoryPath] ?? []),
              ...unmarked,
            ];
          }
          return false;
        }
        storeApi.dispatch(
          addAlertBanner({
            // Stable id keyed to the repo so repeated failures don't stack.
            id: `mark-dirty-error:${repositoryPath}`,
            status: "warning",
            message: i18nInstance.t("repository.markDirty.error"),
          })
        );
        return false;
      }
    };

    const bufferOverflow = (
      repositoryPath: string,
      folder: string,
      {
        relistOnly = false,
        waitsForPostOpRefresh = false,
      }: { relistOnly?: boolean; waitsForPostOpRefresh?: boolean } = {}
    ): void => {
      if (suppressedFsBatch?.repositoryPath !== repositoryPath) {
        suppressedFsBatch = { repositoryPath, paths: new Set() };
      }
      if (waitsForPostOpRefresh) {
        suppressedFsBatch.waitsForPostOpRefresh = true;
      }
      const previous = suppressedFsBatch.overflowFolder;
      suppressedFsBatch.overflowRelistOnly =
        previous === undefined
          ? relistOnly
          : !!suppressedFsBatch.overflowRelistOnly && relistOnly;
      suppressedFsBatch.overflowFolder =
        previous === undefined || previous === folder ? folder : repositoryPath;
    };

    // A slow burst never overflows the watcher, but its batches pile up here
    // during an operation; past the watcher's limit, take its overflow route.
    // Ignore-file edits stay: they need the full rescan, not a folder scan.
    const foldBufferedPathsIntoOverflow = (repositoryPath: string): void => {
      if (!suppressedFsBatch) return;
      const paths = suppressedFsBatch.paths;
      let folder: string | undefined;
      for (const p of paths) {
        const dir = parentDir(p);
        folder = folder === undefined ? dir : commonFolder(folder, dir);
      }
      suppressedFsBatch.paths = new Set([...paths].filter(isIgnoreRuleFile));
      if (folder === undefined) return;
      bufferOverflow(
        repositoryPath,
        relativeToRepo(repositoryPath, folder) === "/" ? repositoryPath : folder
      );
    };

    const flushSuppressedBatch = async (): Promise<void> => {
      const buffered = suppressedFsBatch;
      if (!buffered) return;
      const state = storeApi.getState();
      if (areOpsInFlight(state)) return;
      suppressedFsBatch = null;
      // Repo switched since buffering: reading its repo would re-activate it.
      if (
        lastLoadedRepositorySelector(state)?.repositoryPath !==
        buffered.repositoryPath
      ) {
        return;
      }
      if (buffered.paths.size > 0) await flushBufferedPaths(buffered);
      if (buffered.overflowFolder === undefined) return;
      const postFlushState = storeApi.getState();
      if (
        lastLoadedRepositorySelector(postFlushState)?.repositoryPath !==
        buffered.repositoryPath
      ) {
        return;
      }
      if (areOpsInFlight(postFlushState)) {
        bufferOverflow(buffered.repositoryPath, buffered.overflowFolder, {
          relistOnly: buffered.overflowRelistOnly,
          waitsForPostOpRefresh: areNonScanOpsInFlight(postFlushState),
        });
        return;
      }
      rescanOverflow(
        buffered.repositoryPath,
        buffered.overflowFolder,
        buffered.overflowRelistOnly
      );
    };

    const flushBufferedPaths = async (
      buffered: NonNullable<typeof suppressedFsBatch>
    ): Promise<void> => {
      if (
        !(await markDirtyOrWarn(buffered.repositoryPath, [...buffered.paths]))
      ) {
        return;
      }
      // Re-checked after the await: a new operation's terminal refresh now
      // covers the just-marked paths, and a switched repo must not be read.
      const postMarkDirtyState = storeApi.getState();
      const repository = lastLoadedRepositorySelector(postMarkDirtyState);
      if (
        !repository ||
        sessionLoaded.current()?.repositoryPath !== buffered.repositoryPath ||
        areOpsInFlight(postMarkDirtyState) ||
        repository.repositoryPath !== buffered.repositoryPath
      ) {
        return;
      }
      // Awaited: a read still running when the overflow scan settles would
      // land after it and overwrite the scan's results with older status.
      await storeApi.dispatch(
        loreLoadRepository({
          path: buffered.repositoryPath,
          statusArgs: { staged: true, checkDirty: true },
          localStatus: true,
          operation: openFsRefreshOperation(),
          respectRouteExit: true,
        })
      );
      // The conflict gate reads post-operation status, so a merge that ended
      // in conflicts correctly blocks the rescan.
      rescanForIgnoreEdits(buffered.paths, repository);
    };

    // Scans the watcher starts (ignore-file edits, overflowed bursts) share one
    // gate: one in flight, at most one pending. A scan joining the lore queue
    // mid-walk may miss paths the walk already passed, and a long burst would
    // otherwise queue one scan per watcher window. The pending scan widens to
    // cover every request it absorbs.
    type GatedScan = Pick<
      LoreRepositoryScanRequest,
      | "reason"
      | "repositoryPath"
      | "repositoryId"
      | "folderPath"
      | "folderRelativePath"
    >;
    let gatedScanInFlight = false;
    const isLoadedRepository = (repositoryPath: string) =>
      lastLoadedRepositorySelector(storeApi.getState())?.repositoryPath ===
      repositoryPath;
    let gatedScanPending: GatedScan | null = null;

    const mergeGatedScans = (a: GatedScan, b: GatedScan): GatedScan => {
      if (a.repositoryPath !== b.repositoryPath) return b;
      const full = {
        reason: b.reason,
        repositoryPath: b.repositoryPath,
        repositoryId: b.repositoryId,
      };
      if (!a.folderPath || !a.folderRelativePath) return full;
      if (!b.folderPath || !b.folderRelativePath) return full;
      const folderRelativePath = commonFolder(
        a.folderRelativePath,
        b.folderRelativePath
      );
      if (!folderRelativePath) return full;
      return {
        ...full,
        folderPath: commonFolder(a.folderPath, b.folderPath),
        folderRelativePath,
      };
    };

    const dispatchGatedScan = (args: GatedScan) => {
      if (gatedScanInFlight) {
        gatedScanPending = gatedScanPending
          ? mergeGatedScans(gatedScanPending, args)
          : args;
        return;
      }
      gatedScanInFlight = true;
      void startAfterRunningScans(args.repositoryPath, () => {
        if (!isLoadedRepository(args.repositoryPath)) return;
        // Promise.resolve: thunk dispatch returns a promise in production,
        // but keep .finally safe if a mock/plain action slips through.
        return Promise.resolve(storeApi.dispatch(loreRepositoryScan(args)));
      }).finally(() => {
        gatedScanInFlight = false;
        const pending = gatedScanPending;
        gatedScanPending = null;
        // Replay only if the repo is still the loaded one.
        if (pending && isLoadedRepository(pending.repositoryPath)) {
          dispatchGatedScan(pending);
        }
      });
    };

    // An ignore-file edit can't converge through the incremental read
    // (un-ignored files didn't change on disk, so checkDirty never visits
    // them); only a full scan re-evaluates them. Gate on lastScannedAt:
    // scanning is the only way ignoredPaths gets populated — and goes stale —
    // and a prior scan proves the user accepts the walk cost. Never-scanned
    // repos (large ones by policy) get no surprise first walk. Never scan
    // during a conflict (scan strips flagConflict).
    const rescanForIgnoreEdits = (
      changedPaths: Iterable<string>,
      repository: NonNullable<ReturnType<typeof lastLoadedRepositorySelector>>
    ): void => {
      let hasIgnoreEdit = false;
      for (const p of changedPaths) {
        if (isIgnoreRuleFile(p)) {
          hasIgnoreEdit = true;
          break;
        }
      }
      if (!hasIgnoreEdit) return;
      const hasConflict = getStatusFilesSummary(
        repository.statusFiles
      ).hasConflict;
      if (!hasConflict && repository.lastScannedAt !== undefined) {
        dispatchGatedScan({
          reason: "ignore-change",
          repositoryPath: repository.repositoryPath,
          repositoryId: repository.id,
        });
      }
    };

    // Overflowed folders held while a conflict is open: a scan strips
    // flagConflict. Scanned once a status read shows no conflict.
    let conflictDeferredOverflow: {
      repositoryPath: string;
      folder: string;
      relistOnly: boolean;
    } | null = null;

    const scanOverflowedFolder = (
      repository: NonNullable<ReturnType<typeof lastLoadedRepositorySelector>>,
      folder: string,
      relistOnly = false
    ): void => {
      const { repositoryPath } = repository;
      if (getStatusFilesSummary(repository.statusFiles).hasConflict) {
        conflictDeferredOverflow =
          conflictDeferredOverflow?.repositoryPath === repositoryPath
            ? {
                repositoryPath,
                folder: commonFolder(conflictDeferredOverflow.folder, folder),
                relistOnly: conflictDeferredOverflow.relistOnly && relistOnly,
              }
            : { repositoryPath, folder, relistOnly };
        // The read still picks up burst files that were already dirty.
        storeApi.dispatch(
          loreLoadRepository({
            path: repositoryPath,
            statusArgs: { staged: true, checkDirty: true },
            respectRouteExit: true,
            localStatus: true,
            operation: openFsRefreshOperation(),
          })
        );
        return;
      }
      const scope = relativeToRepo(repositoryPath, folder);
      const folderRelativePath = scope.slice(1);
      // Same gate as the automatic scan on open: a large repository gets a
      // banner and a user-started scan instead of a surprise walk.
      if (isOverAutoScanLimit(repository)) {
        // A shallow-root overflow only means top-level entries may have moved,
        // already relisted; a content folder's dropped events may hide edits.
        if (relistOnly && !folderRelativePath) return;
        storeApi.dispatch(
          addUnscannedChanges({
            repositoryPath,
            folderPath: folderRelativePath ? folder : repositoryPath,
            folderRelativePath,
          })
        );
        return;
      }
      dispatchGatedScan({
        reason: "watcher-overflow",
        repositoryPath,
        repositoryId: repository.id,
        ...(folderRelativePath
          ? { folderPath: folder, folderRelativePath }
          : {}),
      });
    };

    const scanConflictDeferredOverflow = (): void => {
      const deferred = conflictDeferredOverflow;
      if (!deferred) return;
      const state = storeApi.getState();
      const repository = lastLoadedRepositorySelector(state);
      if (
        !repository ||
        repository.repositoryPath !== deferred.repositoryPath ||
        areOpsInFlight(state) ||
        getStatusFilesSummary(repository.statusFiles).hasConflict
      ) {
        return;
      }
      conflictDeferredOverflow = null;
      scanOverflowedFolder(repository, deferred.folder, deferred.relistOnly);
    };

    // A burst too large for per-path work arrives as one folder: re-list only
    // what the tree has loaded under it and rescan it once.
    const rescanOverflow = (
      repositoryPath: string,
      folder: string,
      relistOnly = false
    ): void => {
      const state = storeApi.getState();
      const repository = lastLoadedRepositorySelector(state);
      const hashId = repository?.statusRevision?.revisionLocal;
      if (
        !repository ||
        !hashId ||
        repository.repositoryPath !== repositoryPath
      )
        return;

      const scope = relativeToRepo(repositoryPath, folder);
      const loadedDirs = loadedDirectoriesUnder(
        state.filesTree.list[hashId] ?? [],
        scope
      );
      if (loadedDirs.length > 0) {
        storeApi.dispatch(
          filesTreeListDirectories({ hashId, paths: loadedDirs })
        );
      }

      const selectedFilePath = fileTreeSelectedPathSelector(state);
      if (
        selectedFilePath &&
        !selectedFilePath.endsWith("/") &&
        isUnder(selectedFilePath, scope) &&
        !isConflictFileInResolution(state, repository.id, selectedFilePath)
      ) {
        storeApi.dispatch(
          filesTreeLoadFile({
            hashId,
            path: safeDecode(selectedFilePath) ?? "",
            repositoryPath,
          })
        );
      }

      scanOverflowedFolder(repository, folder, relistOnly);
    };

    window.api.onRepositoryFsOverflow(
      async (folder, unknownContents = false) => {
        const state = storeApi.getState();
        const repository = sessionLoaded.current();
        const repositoryPath = repository?.repositoryPath;
        const hashId = repository?.statusRevision?.revisionLocal;
        if (!repositoryPath || !hashId) return;
        if (!isInRepository(repositoryPath, folder)) return;

        // Cached file contents under the folder can no longer be trusted. The
        // cache, not the burst, bounds this walk.
        const scope = relativeToRepo(repositoryPath, folder);
        const cached = Object.keys(state.filesTree.files[hashId] ?? {}).filter(
          (path) => isUnder(path, scope)
        );
        if (cached.length > 0) {
          storeApi.dispatch(invalidateFiles({ hashId, paths: cached }));
        }

        if (areOpsInFlight(state)) {
          bufferOverflow(repositoryPath, folder, {
            relistOnly: unknownContents,
            waitsForPostOpRefresh: areNonScanOpsInFlight(state),
          });
          return;
        }

        rescanOverflow(repositoryPath, folder, unknownContents);
      }
    );

    window.api.onRepositoryFsChange(async ({ added, deleted, modified }) => {
      const state = storeApi.getState();
      const repository = sessionLoaded.current();
      const repositoryPath = repository?.repositoryPath;
      const selectedFilePath = fileTreeSelectedPathSelector(state);
      const hashId = repository?.statusRevision?.revisionLocal;

      if (!repositoryPath || !hashId) return;

      const selectedUnslashed = selectedFilePath.startsWith("/")
        ? selectedFilePath.slice(1)
        : selectedFilePath;
      const isConflictInResolution = isConflictFileInResolution(
        state,
        repository.id,
        selectedFilePath
      );

      // Filter every category: a batch flushed by the previous repository's
      // watcher can land after a switch, and its paths would otherwise fall
      // back to "/" below and list the root.
      const inRepository = (paths: string[]) =>
        paths.filter((p) => isInRepository(repositoryPath, p));
      const addedInRepository = inRepository(added);
      const modifiedInRepository = inRepository(modified);
      const deletedInRepository = inRepository(deleted);
      const allChanged = [
        ...addedInRepository,
        ...modifiedInRepository,
        ...deletedInRepository,
      ];
      if (allChanged.length === 0) return;
      const tree = state.filesTree.list[hashId] ?? [];
      const dirtyPaths = [
        ...addedInRepository,
        ...modifiedInRepository.filter(
          (p) => !isKnownFolder(tree, relativeToRepo(repositoryPath, p))
        ),
        ...deletedInRepository,
      ];

      // Stale the cache first — even mid-operation: this batch is never
      // re-delivered, a same-revision switch keeps this bucket, and a
      // status-read failure below must not leave changed entries trusted.
      // "/" is relativeToRepo's outside-the-repo fallback, not a file key.
      const changedRelative = allChanged
        .map((p) => relativeToRepo(repositoryPath, p))
        .filter((p) => p !== "/");
      if (changedRelative.length > 0) {
        storeApi.dispatch(invalidateFiles({ hashId, paths: changedRelative }));
      }

      // Buffer, don't act, during multi-step operations: acting would race
      // the SDK's transitional state, and refreshRepositoryStatusMiddleware
      // issues the authoritative read on the terminal action. The buffered
      // paths flush after that read settles.
      const bufferChanged = (waitsForPostOpRefresh: boolean) => {
        if (dirtyPaths.length === 0) return;
        if (suppressedFsBatch?.repositoryPath !== repositoryPath) {
          suppressedFsBatch = { repositoryPath, paths: new Set() };
        }
        if (waitsForPostOpRefresh) {
          suppressedFsBatch.waitsForPostOpRefresh = true;
        }
        for (const p of dirtyPaths) suppressedFsBatch.paths.add(p);
        if (suppressedFsBatch.paths.size > MAX_PENDING_PATHS) {
          foldBufferedPathsIntoOverflow(repositoryPath);
        }
      };
      if (areNonScanOpsInFlight(state)) {
        bufferChanged(true);
        return;
      }

      // Don't reload a conflict file we're resolving: it renders from the
      // variants + backup, not the working copy. Reloading the file we just
      // wrote would recompute the selectors and flash the result editor.
      const reloadCurrentFileIfNeeded = (path: string) => {
        if (isConflictInResolution) return;
        const relativePath = relativeToRepo(repositoryPath, path);
        if (selectedFilePath === relativePath) {
          storeApi.dispatch(
            filesTreeLoadFile({
              hashId,
              path: safeDecode(selectedFilePath) ?? "",
              repositoryPath: repository.repositoryPath,
            })
          );
        }
      };

      const affectedDirs = new Set<string>();
      for (const p of [...addedInRepository, ...deletedInRepository]) {
        affectedDirs.add(parentDir(p));
        // Sometimes modified files are detected as added ones
        reloadCurrentFileIfNeeded(p);
      }
      for (const p of modifiedInRepository) {
        affectedDirs.add(p);
        reloadCurrentFileIfNeeded(p);
      }

      // One mutation: dispatching per directory invalidates the expensive
      // file-tree selector once per directory. Runs before markDirty: disk
      // reads don't need it, and it queues behind other lore calls.
      let listingPaths = [...affectedDirs].map((dir) =>
        relativeToRepo(repositoryPath, dir)
      );
      if (listingPaths.length > MAX_BATCH_LISTINGS) {
        listingPaths = listingPaths.filter((dir) =>
          isLoadedDirectory(tree, dir)
        );
      }
      if (listingPaths.length > 0) {
        storeApi.dispatch(
          filesTreeListDirectories({ hashId, paths: listingPaths })
        );
      }

      if (dirtyPaths.length === 0) return;

      // Only the lore write waits on a scan; the disk reads above don't.
      if (isScanInFlight(storeApi.getState())) {
        bufferChanged(false);
        return;
      }

      // Mark only changed files dirty so the next status read can skip the
      // full filesystem scan.
      if (!(await markDirtyOrWarn(repositoryPath, dirtyPaths))) {
        return;
      }

      // Route exit during the await unloads main; an activating reload would reopen it.
      if (sessionLoaded.current()?.repositoryPath !== repositoryPath) {
        return;
      }

      // checkDirty re-examines the files already marked dirty against the
      // filesystem (without a full scan) and clears the flag on any whose
      // content now matches the tracked revision. This handles the case
      // where a change is reverted in the editor: the revert triggers a
      // fresh fs change that re-marks the file dirty, and checkDirty then
      // clears it so the file no longer shows as modified.
      // Deliberately NOT marked `background` — see backgroundFailureMiddleware
      // for why watcher-driven reads stay silent.
      const statusReload = storeApi.dispatch(
        loreLoadRepository({
          path: repositoryPath,
          statusArgs: { staged: true, checkDirty: true },
          localStatus: true,
          operation: openFsRefreshOperation(),
          respectRouteExit: true,
        })
      );

      // The open conflict file renders from a one-time snapshot
      // (conflictOriginalContents) plus in-app block choices — resolving it
      // externally (e.g. `lore branch merge resolve`) clears
      // flagConflictUnresolved without touching either, so the Result panel
      // keeps showing it as unresolved even after the status refresh above
      // makes the sidebar show it resolved. Re-run the same disk-reread +
      // reconciliation `markFileAsResolved` does when clicked manually.
      if (isConflictInResolution) {
        const repositoryId = repository.id;
        // Promise.resolve, not .then: the mocked dispatch in tests returns a
        // plain object with .unwrap (not a real promise/thenable).
        const reconciled = Promise.resolve(statusReload).then(() => {
          const freshState = storeApi.getState();
          const freshRepository = lastLoadedRepositorySelector(freshState);
          const statusFile =
            freshRepository &&
            getStatusFilesSummary(freshRepository.statusFiles).byPath[
              selectedUnslashed
            ];
          const alreadyReconciled =
            conflictResolutionSelector(
              freshState,
              repositoryId,
              selectedUnslashed
            ) !== ConflictResolutionSide.INDETERMINATE;

          if (
            statusFile?.flagConflict &&
            !statusFile.flagConflictUnresolved &&
            !alreadyReconciled
          ) {
            storeApi.dispatch(
              markFileAsResolved({
                repositoryId,
                filePath: selectedUnslashed,
              })
            );
          }
        });
        // A throw inside the callback would otherwise surface as an
        // unhandled rejection on the watcher path.
        void reconciled.catch(() => {});
      }

      rescanForIgnoreEdits(allChanged, repository);
    });

    return (action) => {
      const result = next(action);
      sessionLoaded.observe(action);
      if (
        conflictDeferredOverflow &&
        loreLoadRepository.fulfilled.match(action)
      ) {
        scanConflictDeferredOverflow();
      }
      const scanSettled =
        loreRepositoryScan.fulfilled.match(action) ||
        loreRepositoryScan.rejected.match(action);
      if (scanSettled && conflictDeferredOverflow) {
        scanConflictDeferredOverflow();
      }
      // A settled scan also lifts the hold that kept these from running.
      if (loreLoadRepository.fulfilled.match(action) || scanSettled) {
        const state = storeApi.getState();
        const loadedPath = lastLoadedRepositorySelector(state)?.repositoryPath;
        if (
          loadedPath &&
          unmarkedPathsByRepository[loadedPath] &&
          !areOpsInFlight(state)
        ) {
          void markUnmarkedPaths(loadedPath);
        }
      }
      if (!suppressedFsBatch) return result;

      // Flush once a repo-wide refresh read settles — the shape of the
      // authoritative post-operation refresh. Flushing on the terminal action
      // instead would race that read (supersede it or join it and get status
      // computed before the flush's markDirty landed).
      if (
        loreLoadRepository.fulfilled.match(action) ||
        loreLoadRepository.rejected.match(action)
      ) {
        // Safe: the match guard above proves the action shape; TS just can't
        // carry the thunk's generics through the || union.
        const { statusArgs } = (
          action as ReturnType<typeof loreLoadRepository.fulfilled>
        ).meta.arg;
        if (
          statusArgs &&
          !statusArgs.paths?.length &&
          (statusArgs.staged || statusArgs.checkDirty)
        ) {
          void flushSuppressedBatch();
        }
        return result;
      }

      // Same reasoning for a view-apply's post-sync rescan: areOpsInFlight
      // buffers the watcher through the active repository's reconcilingCount,
      // so this is attempted once it settles — flushSuppressedBatch's own
      // areOpsInFlight check still no-ops it if a different repository is
      // now active and reconciling.
      if (
        reconcileAppliedRepositoryView.fulfilled.match(action) ||
        reconcileAppliedRepositoryView.rejected.match(action)
      ) {
        void flushSuppressedBatch();
        return result;
      }

      if (
        scanSettled &&
        !suppressedFsBatch.waitsForPostOpRefresh &&
        (action as ReturnType<typeof loreRepositoryScan.fulfilled>).meta.arg
          .repositoryPath === suppressedFsBatch.repositoryPath
      ) {
        void flushSuppressedBatch();
      }

      return result;
    };
  };
