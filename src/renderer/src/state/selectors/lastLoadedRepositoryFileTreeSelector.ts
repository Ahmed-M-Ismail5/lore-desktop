// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction, LoreNodeType } from "@lore-vcs/sdk/types/enums";
import { createSelector } from "@reduxjs/toolkit";
import { createIsPathExcluded } from "@renderer/utils/createIsPathExcluded";
import {
  compareEntryNames,
  isExpandableNode,
  loreNodeTypeToFsNodeTypeMap,
  type FsNode,
} from "@shared/fs";
import { createDraft } from "immer";

import {
  lastLoadedRepositoryIgnoredPathsSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryStatusFilesSelector,
  lastLoadedRepositoryStatusRevisionSelector,
} from "./lastLoadedRepositorySelector";
import { selectLastLoadedRepositoryStatusFileIndexes } from "./lastLoadedRepositoryStatusFileIndexesSelector";

import type { RemoteTreeEntry } from "../actions/loreRevisionTreeListChildren";
import type { RootState } from "../store";
import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

export const THEIRS_SUFFIX = "~theirs";
export const BASE_SUFFIX = "~base";
export const MINE_SUFFIX = "~mine";

const sortAndDedupeNodes = (nodes: FsNode[]): FsNode[] => {
  // Null-prototype map: file/folder names from a repo may collide with
  // Object.prototype keys (e.g. "__proto__", "toString", "constructor").
  const seen: Record<string, FsNode> = Object.create(null);
  for (const n of nodes) seen[n.relativePath] = n;
  const deduped = Object.values(seen);
  // isExpandableNode alone would put a nested repository in `files`: it's
  // non-expandable because it's a boundary, not because it reads like a
  // file. Matches readDirTree's own sort.
  const isDirLike = (n: FsNode) => isExpandableNode(n) || n.isNestedRepository;
  const group = (n: FsNode) => (n.sortsAfterFiles ? 2 : isDirLike(n) ? 0 : 1);
  return deduped.sort(
    (a, b) => group(a) - group(b) || compareEntryNames(a.name, b.name)
  );
};

// Recursively merges tracked children into their disk-sourced siblings at
// every level reachable from parentPath — a synthetic (sparse-excluded)
// directory never passes through decorateNodes's own disk-driven recursion,
// so without this its own descendants would stay unmerged no matter how
// deep the toggle lets the user go. A directory is fetched for rendering
// once a tracked listing exists for it, even an empty one — never inferred
// from its type, which would leave a synthesized directory permanently
// unrendered.
function mergeTrackedChildren(
  nodes: FsNode[],
  trackedChildrenByPath: Record<string, RemoteTreeEntry[]>,
  parentPath: string,
  repositoryPath: string,
  isPathOutOfView: (path: string) => boolean
): FsNode[] {
  const trackedEntries = trackedChildrenByPath[parentPath];
  let merged = nodes;

  if (trackedEntries?.length) {
    // Null-prototype and built once: a per-node .find() here was quadratic
    // in sibling count, and names are repository-controlled so a plain
    // object risks colliding with an inherited key like "toString".
    const entryByName: Record<string, RemoteTreeEntry> = Object.create(null);
    for (const entry of trackedEntries) entryByName[entry.name] = entry;
    const diskNames: Record<string, true> = Object.create(null);

    merged = nodes.map((node) => {
      diskNames[node.name] = true;
      const entry = entryByName[node.name];
      return entry ? { ...node, trackedNodeId: entry.nodeId } : node;
    });
    for (const entry of trackedEntries) {
      if (diskNames[entry.name]) continue;
      const relativePath = parentPath
        ? `${parentPath}/${entry.name}`
        : entry.name;
      // Missing from the disk listing can mean a real exclusion, or just
      // that the listing hasn't landed yet (it races the tracked fetch), or
      // that onlyModifiedFiles/forceOnlyModified filtered an unmodified
      // sibling out upstream in decorateNodes. outOfViewPaths (which
      // already matches by ancestor) is the only authority that tells a
      // genuine exclusion apart from those — never infer one from absence
      // alone, at any depth.
      if (!isPathOutOfView(relativePath)) continue;
      merged.push({
        name: entry.name,
        relativePath,
        fullPath: `${repositoryPath}/${relativePath}`,
        type: entry.type,
        // A file has nothing further to fetch; a directory's own contents
        // need its own tracked listing first — the recursive step below
        // flips this once that listing (trackedChildrenByPath at this
        // node's own path) exists, even if it's empty.
        isFetched: entry.type !== "directory",
        isOutOfView: true,
        isDirectlyOutOfView: true,
        // Exists only in Lore's tree, never on disk — lets callers skip a
        // disk-listing request for it that readDirTree would just error on.
        isTrackedOnly: true,
        trackedNodeId: entry.nodeId,
      });
    }
  }

  // Fetches only cascade top-down (a child's nodeId comes from its parent's
  // own tracked listing), so no path missing an entry here can have one
  // deeper either — skip it rather than coercing untouched children to [].
  const result = merged.map((node) => {
    if (node.type !== "directory") return node;
    if (trackedChildrenByPath[node.relativePath] === undefined) return node;
    return {
      ...node,
      children: mergeTrackedChildren(
        node.children ?? [],
        trackedChildrenByPath,
        node.relativePath,
        repositoryPath,
        isPathOutOfView
      ),
      // A tracked-only node has no disk counterpart to wait for — its own
      // tracked listing arriving is all there is, so it's fetched once
      // that exists (even empty), same as line ~109 above. A real disk
      // node keeps whatever isFetched its own disk listing already gave
      // it: forcing it true here just because a tracked listing exists
      // for the path would hide a disk listing that hasn't landed yet (or
      // failed) behind a row FilesTree now thinks is already complete,
      // with no isFetched:false left to trigger a retry on click.
      isFetched: node.isTrackedOnly ? true : node.isFetched,
    };
  });
  // Appended entries land after whatever was already here — re-sort so a
  // sparse-excluded sibling takes its place by name instead of trailing.
  return trackedEntries?.length ? sortAndDedupeNodes(result) : result;
}

const plainEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (
    typeof a !== "object" ||
    typeof b !== "object" ||
    a === null ||
    b === null ||
    Array.isArray(a) !== Array.isArray(b)
  ) {
    return false;
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord);
  if (aKeys.length !== Object.keys(bRecord).length) return false;
  return aKeys.every(
    (key) => key in bRecord && plainEqual(aRecord[key], bRecord[key])
  );
};

const sameNodeFields = (a: FsNode, b: FsNode): boolean => {
  const aRecord = a as unknown as Record<string, unknown>;
  const bRecord = b as unknown as Record<string, unknown>;
  let aCount = 0;
  for (const key in aRecord) {
    if (key === "children") continue;
    aCount += 1;
    if (!(key in bRecord) || !plainEqual(aRecord[key], bRecord[key]))
      return false;
  }
  let bCount = 0;
  for (const key in bRecord) if (key !== "children") bCount += 1;
  return aCount === bCount;
};

// A status read hands every node fresh objects even when only a few changed.
// Reusing the previous node (and child array) where content is equal keeps
// untouched folders referentially stable, so memoised rows skip rendering.
export const reuseUnchangedNodes = (
  previous: readonly FsNode[] | undefined,
  next: FsNode[]
): FsNode[] => {
  if (!previous?.length) return next;
  const previousByPath: Record<string, FsNode> = Object.create(null);
  for (const node of previous) previousByPath[node.relativePath] = node;

  const reconciled = next.map((node) => {
    const old = previousByPath[node.relativePath];
    if (!old) return node;
    const children = node.children
      ? reuseUnchangedNodes(old.children, node.children)
      : node.children;
    if (sameNodeFields(old, node) && old.children === children) return old;
    return children === node.children ? node : { ...node, children };
  });
  return reconciled.length === previous.length &&
    reconciled.every((node, i) => node === previous[i])
    ? (previous as FsNode[])
    : reconciled;
};

let previousTrees: {
  repositoryPath: string;
  all: FsNode[];
  modified: FsNode[];
} | null = null;

// Pluck inputs (not the full repo object) so this selector doesn't recompute
// on scanState / scanScopePath flips — recomputing on large statusFiles lists
// blocks the renderer for seconds and delays the "Scanning…" paint.
export const lastLoadedRepositoryFileTreeSelector = createSelector(
  [
    lastLoadedRepositoryStatusFilesSelector,
    lastLoadedRepositoryStatusRevisionSelector,
    lastLoadedRepositoryRepositoryPathSelector,
    (state: RootState) => state.filesTree.list,
    (state: RootState) => state.filesTree.filters.onlyModifiedFiles,
    selectLastLoadedRepositoryStatusFileIndexes,
    lastLoadedRepositoryIgnoredPathsSelector,
    lastLoadedRepositoryOutOfViewPathsSelector,
    (state: RootState) => state.filesTree.trackedChildren,
    (_state: RootState, _forceOnlyModified = false) => _forceOnlyModified,
  ],
  (
    statusFiles,
    statusRevision,
    repositoryPath,
    filesList,
    onlyModifiedFiles,
    lookups,
    ignoredPaths,
    outOfViewPaths,
    trackedChildrenByHash,
    forceOnlyModified
  ) => {
    if (!statusFiles || !statusRevision || !repositoryPath || !lookups)
      return [];
    const fsNodes = filesList[statusRevision.revisionLocal] ?? [];
    // Null-prototype: a brand new revision with nothing tracked yet falls
    // back to this empty default, and a disk node named e.g. "toString"
    // must not resolve to an inherited Object.prototype member here.
    const trackedChildrenByPath: Record<string, RemoteTreeEntry[]> =
      trackedChildrenByHash[statusRevision.revisionLocal] ??
      Object.create(null);

    const isPathIgnored = createIsPathExcluded(ignoredPaths);
    const isPathOutOfView = createIsPathExcluded(outOfViewPaths);

    const { statusByPath, stagedPathsSet, unresolvedConflictPathsSet } =
      lookups;

    // Keyed by ancestor directory of every changed file, so it already answers
    // "has a descendant change" — no second O(files x depth) walk needed.
    const changedDirs = lookups.directoryStagingMap;

    const computeIsConflictUnresolved = (
      statusFile: LoreRepositoryStatusFileEventData
    ): boolean | undefined => {
      if (!statusFile.flagConflict) {
        return undefined;
      }
      return unresolvedConflictPathsSet.has(statusFile.path);
    };

    const computeIsStaged = (
      statusFile: LoreRepositoryStatusFileEventData
    ): boolean => {
      return stagedPathsSet.has(statusFile.path);
    };

    const hasDeletions = statusFiles.some(
      (s) => s.action === LoreFileAction.DELETE
    );

    // createDraft lets populateDeletedNodes mutate a copy without cloning every
    // reference by hand. Only that step mutates — decorateNodes builds new
    // objects — so the proxy is dead weight when nothing was deleted.
    const currentNodes = hasDeletions ? createDraft(fsNodes) : fsNodes;

    // Sort by directory depth (use a precomputed map for optimization).
    // Null-prototype: paths may include segments that collide with
    // Object.prototype keys (e.g. "toString" → would yield NaN in sort).
    const slashCount: Record<string, number> = Object.create(null);
    if (hasDeletions) {
      for (const statusFile of statusFiles) {
        if (statusFile.action === LoreFileAction.DELETE)
          slashCount[statusFile.path] =
            statusFile.path.match(/\//g)?.length ?? 0;
      }
    }
    // A delete sharing its path with a surviving entry is a file replaced by a
    // same-named folder (or the reverse); grafting it would displace that node.
    const isReplacedDeletion = (
      statusFile: LoreRepositoryStatusFileEventData
    ): boolean =>
      statusFile.action === LoreFileAction.DELETE &&
      statusByPath[statusFile.path]?.action !== LoreFileAction.DELETE;
    const deletedStatusFiles = hasDeletions
      ? statusFiles
          .filter(
            (s) => s.action === LoreFileAction.DELETE && !isReplacedDeletion(s)
          )
          .sort((a, b) => slashCount[a.path] - slashCount[b.path])
      : [];

    const nodesByPath: Record<string, FsNode> = Object.create(null);
    const buildNodeIndex = (nodes: FsNode[]) => {
      for (const node of nodes) {
        nodesByPath[node.relativePath] = node;
        if (node.children) {
          buildNodeIndex(node.children);
        }
      }
    };
    // nodesByPath is read only by populateDeletedNodes.
    if (hasDeletions) {
      buildNodeIndex(currentNodes as unknown as FsNode[]);
    }

    // Adds deleted nodes as FSNodes so that they can be expanded/visualized correctly
    const populateDeletedNodes = (
      statusFile: LoreRepositoryStatusFileEventData
    ) => {
      const pathParts = statusFile.path.split("/");

      if (pathParts.length === 1) {
        if (statusFile.type === LoreNodeType.DIRECTORY) {
          const newNode: FsNode = {
            name: statusFile.path,
            relativePath: statusFile.path,
            fullPath: `${repositoryPath}/${statusFile.path}`,
            type: "directory",
            isFetched: false,
            isStaged: computeIsStaged(statusFile),
            isConflict: statusFile.flagConflict,
            isConflictUnresolved: computeIsConflictUnresolved(statusFile),
            hasStatusChanges: true,
            status: statusFile,
            children: [],
          };
          currentNodes.push(newNode);
          // Index the new node so deeper deletions can find it as a parent.
          nodesByPath[statusFile.path] = newNode;
        }
      } else {
        const parentPath = pathParts.slice(0, -1).join("/");
        const parentNode = nodesByPath[parentPath];

        if (parentNode && parentNode.type === "directory") {
          parentNode.isFetched =
            parentNode.isFetched ||
            parentNode.status?.action === LoreFileAction.DELETE;
          parentNode.children ??= [];
          const newNode: FsNode = {
            name: pathParts[pathParts.length - 1],
            relativePath: statusFile.path,
            fullPath: `${repositoryPath}/${statusFile.path}`,
            type: loreNodeTypeToFsNodeTypeMap[statusFile.type],
            isFetched: false,
            isStaged: computeIsStaged(statusFile),
            isConflict: statusFile.flagConflict,
            isConflictUnresolved: computeIsConflictUnresolved(statusFile),
            hasStatusChanges: true,
            status: statusFile,
          };
          parentNode.children.push(newNode);
          // Index the new node so deeper deletions can find it as a parent.
          nodesByPath[statusFile.path] = newNode;
        }
      }
    };

    for (const statusFile of deletedStatusFiles) {
      populateDeletedNodes(statusFile);
    }

    // Populates flags if a folder contains assets with changes; sorts children
    const decorateNodes = (nodes: FsNode[]): FsNode[] => {
      const processedNodes = nodes
        .map((fsNode) => {
          // Kept in the tree (dimmed) rather than hidden, matching VS Code.
          const ignored = isPathIgnored(fsNode.relativePath);

          const matchedStatusFile = statusByPath[fsNode.relativePath];

          let children = fsNode.children
            ? decorateNodes(fsNode.children)
            : fsNode.children;

          const hasDescendantChange =
            changedDirs[fsNode.relativePath] !== undefined;

          // Tracked-children merging for this node happens once, in the
          // single recursive mergeTrackedChildren(rootMerged, ...) call
          // below — not here, where it would only ever see one level deep.

          if (children) {
            children = sortAndDedupeNodes(children);
          }

          // See FsNode.isDirectlyOutOfView's doc comment (shared/fs.ts) for
          // the mixed-directory distinction this feeds.
          const directlyOutOfView = isPathOutOfView(fsNode.relativePath);
          // outOfViewPaths can report just a file, not its folder — inherit
          // from decorated children too, not only ancestors, so the folder
          // dims like a .loreignore-excluded one.
          const outOfView =
            directlyOutOfView ||
            (fsNode.type === "directory" &&
              (children?.some((child) => child.isOutOfView) ?? false));

          if (matchedStatusFile) {
            let isStaged = computeIsStaged(matchedStatusFile);
            if (fsNode.type === "directory" && hasDescendantChange) {
              isStaged =
                lookups.directoryStagingMap[fsNode.relativePath] ?? false;
            }

            return {
              ...fsNode,
              status: matchedStatusFile,
              isStaged,
              isConflict: matchedStatusFile.flagConflict,
              isConflictUnresolved:
                computeIsConflictUnresolved(matchedStatusFile),
              isIgnored: ignored,
              isOutOfView: outOfView,
              isDirectlyOutOfView: directlyOutOfView,
              children,
            };
          }

          if (hasDescendantChange) {
            const allStaged =
              lookups.directoryStagingMap[fsNode.relativePath] ?? false;

            return {
              ...fsNode,
              hasStatusChanges: true,
              isStaged: allStaged,
              isIgnored: ignored,
              isOutOfView: outOfView,
              isDirectlyOutOfView: directlyOutOfView,
              children: children ?? [],
            } as FsNode;
          }

          if (onlyModifiedFiles || forceOnlyModified) return null;

          return {
            ...fsNode,
            isStaged: false,
            isConflict: false,
            isIgnored: ignored,
            isOutOfView: outOfView,
            isDirectlyOutOfView: directlyOutOfView,
            status: matchedStatusFile,
            children,
          };
        })
        .filter((v): v is FsNode => v !== null);

      // Filter out conflict files (~theirs, ~base, ~mine) and attach them to conflict nodes.
      // Null-prototype: base paths come from user-controlled file names.
      const theirsLookup: Record<string, FsNode> = Object.create(null);
      const baseLookup: Record<string, FsNode> = Object.create(null);
      const mineLookup: Record<string, FsNode> = Object.create(null);

      for (const node of processedNodes) {
        if (node.relativePath.endsWith(THEIRS_SUFFIX)) {
          const basePath = node.relativePath.slice(0, -THEIRS_SUFFIX.length);
          theirsLookup[basePath] = node;
        } else if (node.relativePath.endsWith(BASE_SUFFIX)) {
          const basePath = node.relativePath.slice(0, -BASE_SUFFIX.length);
          baseLookup[basePath] = node;
        } else if (node.relativePath.endsWith(MINE_SUFFIX)) {
          const basePath = node.relativePath.slice(0, -MINE_SUFFIX.length);
          mineLookup[basePath] = node;
        }
      }

      return processedNodes.reduce<FsNode[]>((acc, node) => {
        const isTheirsFile = node.relativePath.endsWith(THEIRS_SUFFIX);
        const isBaseFile = node.relativePath.endsWith(BASE_SUFFIX);
        const isMineFile = node.relativePath.endsWith(MINE_SUFFIX);
        const isConflictFile = isTheirsFile || isBaseFile || isMineFile;

        if (isConflictFile) {
          return acc;
        }

        const theirsNode = theirsLookup[node.relativePath];
        const baseNode = baseLookup[node.relativePath];
        const mineNode = mineLookup[node.relativePath];
        const hasConflictVariants = theirsNode || baseNode || mineNode;

        if (
          hasConflictVariants &&
          node.isConflict &&
          node.type !== "directory"
        ) {
          acc.push({
            ...node,
            ...(theirsNode ? { conflictingTheirs: theirsNode } : {}),
            ...(baseNode ? { conflictingBase: baseNode } : {}),
            ...(mineNode ? { conflictingMine: mineNode } : {}),
          });
        } else {
          acc.push(node);
        }

        return acc;
      }, []);
    };

    const result = decorateNodes(currentNodes as unknown as FsNode[]);

    const rootFilesDeleted = (hasDeletions ? statusFiles : [])
      .filter(
        (s) =>
          s.action === LoreFileAction.DELETE &&
          s.type !== LoreNodeType.DIRECTORY &&
          s.path.indexOf("/") === -1 &&
          !isReplacedDeletion(s)
      )
      .map<FsNode>((statusFile) => ({
        name: statusFile.path,
        relativePath: statusFile.path,
        fullPath: `${repositoryPath}/${statusFile.path}`,
        type: loreNodeTypeToFsNodeTypeMap[statusFile.type],
        status: statusFile,
        isFetched: false,
        isStaged: computeIsStaged(statusFile),
        isConflict: statusFile.flagConflict,
        isConflictUnresolved: computeIsConflictUnresolved(statusFile),
        hasStatusChanges: true,
      }));

    const combined = rootFilesDeleted.length
      ? [...result, ...rootFilesDeleted]
      : result;

    // Recurses through the whole tree, merging tracked children in at
    // every level reachable from root — the one call site this needs.
    // Skipped for the changes/conflicts variant: it has no showOutOfView
    // toggle, so a sparse-excluded node reaching it would only be hidden by
    // that component happening not to pass the toggle through.
    const rootMerged = forceOnlyModified
      ? combined
      : mergeTrackedChildren(
          combined,
          trackedChildrenByPath,
          "",
          repositoryPath,
          isPathOutOfView
        );

    // Collect all paths already in the tree (including nested children)
    const allResultPaths = new Set<string>();
    const collectPaths = (nodes: FsNode[]) => {
      for (const n of nodes) {
        allResultPaths.add(n.relativePath);
        if (n.children) collectPaths(n.children);
      }
    };
    collectPaths(rootMerged);

    // Fallback before a tracked fetch lands: synthesize a stub (type
    // assumed directory). isFetched: false, not true+[] — an open click
    // while this is still the only data available must reach
    // onDirectoryClick, or nothing replays it once the real node arrives.
    // Superseded once rootMerged has real data for the same path. Same
    // forceOnlyModified skip as rootMerged above, same reason.
    const missingOutOfViewFolders: FsNode[] = forceOnlyModified
      ? []
      : outOfViewPaths
          .filter((path) => !path.includes("/") && !allResultPaths.has(path))
          .map((path) => ({
            name: path,
            relativePath: path,
            fullPath: `${repositoryPath}/${path}`,
            type: "directory",
            isFetched: false,
            isOutOfView: true,
            isDirectlyOutOfView: true,
          }));

    // Add conflict files from statusFiles that have no FsNode in the tree
    // (e.g. auto-resolved by Lore but still requiring user decision)
    const missingConflictFiles = statusFiles.reduce<FsNode[]>(
      (acc, statusFile) => {
        if (
          statusFile.flagConflict &&
          statusFile.type !== LoreNodeType.DIRECTORY &&
          !allResultPaths.has(statusFile.path)
        ) {
          acc.push({
            name: statusFile.path.split("/").pop()!,
            relativePath: statusFile.path,
            fullPath: `${repositoryPath}/${statusFile.path}`,
            type: loreNodeTypeToFsNodeTypeMap[statusFile.type],
            status: statusFile,
            isFetched: false,
            isStaged: computeIsStaged(statusFile),
            isConflict: statusFile.flagConflict,
            isConflictUnresolved: computeIsConflictUnresolved(statusFile),
            hasStatusChanges: true,
          });
        }
        return acc;
      },
      []
    );

    const variant = forceOnlyModified ? "modified" : "all";
    if (previousTrees?.repositoryPath !== repositoryPath) {
      previousTrees = { repositoryPath, all: [], modified: [] };
    }
    const trees = previousTrees;
    const tree = reuseUnchangedNodes(
      trees[variant],
      sortAndDedupeNodes([
        ...rootMerged,
        ...missingConflictFiles,
        ...missingOutOfViewFolders,
      ])
    );
    trees[variant] = tree;
    return tree;
  }
);
