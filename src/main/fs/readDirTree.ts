// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { type Dirent, type Stats } from "fs";
import { lstat, readdir, stat } from "fs/promises";
import path from "path";

import {
  clampListingPage,
  compareEntryNames,
  REPOSITORY_METADATA_FOLDER_NAMES,
} from "@shared/fs";

import {
  hasMetadataSegment,
  isMetadataDirName,
} from "../utils/repositoryMetadataPath";
import {
  reconcileRealPaths,
  realpathRootCached,
  realpathWithVfsFallback,
} from "../utils/resolveInsideDirectory";

import type { FsListing, FsListingOptions, FsNode } from "@shared/fs";

const nameOf = (entry: Dirent | string) =>
  typeof entry === "string" ? entry : entry.name;

const unifyPath = (path: string) =>
  path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");

// A directory bounded by its own .lore/.urc is a separate repository (Core
// since 0.10.0): status, diff and stage stop at that boundary, so this tree
// does too. Two targeted stats beat a readdir for checking one name.
async function hasNestedRepositoryMarker(dirPath: string): Promise<boolean> {
  for (const marker of REPOSITORY_METADATA_FOLDER_NAMES) {
    try {
      const markerStat = await lstat(path.join(dirPath, marker));
      if (markerStat.isDirectory()) return true;
    } catch {
      // Marker absent under this name; keep checking the others.
    }
  }
  return false;
}

// Node lstats an entry of unknown type inside readdir itself and rejects the
// whole listing if that lstat fails; the names-only retry keeps such an entry
// as its own error node, so one broken entry doesn't hide the folder.
async function listEntries(root: string): Promise<(Dirent | string)[]> {
  try {
    return await readdir(root, { withFileTypes: true });
  } catch {
    return await readdir(root);
  }
}

// Only a plain file or folder is taken from the listing. A Windows reparse
// point can be reported as a symlink without being one, and FUSE can report
// no type at all, so those get a real lstat and are classified as they always
// were.
async function entryType(
  entry: Dirent | string,
  full: string,
  settledLstat?: Promise<Stats>
): Promise<FsNode["type"]> {
  if (typeof entry !== "string" && !entry.isSymbolicLink()) {
    if (entry.isDirectory()) return "directory";
    if (entry.isFile()) return "file";
  }
  const lst = await (settledLstat ?? lstat(full));
  return lst.isSymbolicLink()
    ? "symlink"
    : lst.isDirectory()
      ? "directory"
      : lst.isFile()
        ? "file"
        : "other";
}

async function resolveSymlinkNode(
  node: FsNode,
  full: string,
  maxDepth: number,
  repositoryPath: string,
  realRoot: string | null
): Promise<void> {
  try {
    // Fail closed: null root (unresolvable) counts as escaping.
    const realTarget = await realpathWithVfsFallback(full);
    // Reconciled, not the raw pair: hasMetadataSegment's relative-path
    // check needs consistent forms too, not just the escape check below
    // (see reconcileRealPaths).
    const reconciled =
      realRoot === null
        ? null
        : await reconcileRealPaths(repositoryPath, realRoot, full, realTarget);
    // A link into metadata is treated like an escape: no target, no
    // listing of its contents.
    const escapesRepo =
      !reconciled ||
      hasMetadataSegment(reconciled.realRoot, reconciled.realTarget);

    // Omit symlinkTarget for escaping links so the renderer can't map the
    // host filesystem.
    if (!escapesRepo && reconciled) {
      node.symlinkTarget = unifyPath(
        path.relative(reconciled.realRoot, reconciled.realTarget)
      );
    }

    if (escapesRepo) {
      // "other", not "directory": an escaping dir-link marked expandable
      // would offer an expand that only ever throws "Path escapes".
      node.symlinkTargetType = "other";
    } else {
      // Determine what the symlink points to
      const targetStats = await stat(full);
      node.symlinkTargetType = targetStats.isDirectory()
        ? "directory"
        : targetStats.isFile()
          ? "file"
          : "other";

      if (node.symlinkTargetType === "directory") {
        if (await hasNestedRepositoryMarker(full)) {
          // Same boundary as a physical directory: a symlink into a
          // separate repository doesn't expose its contents either.
          node.isNestedRepository = true;
        } else if (maxDepth > 0) {
          // Recurse into in-repo directory symlinks only.
          try {
            node.children = await readDirTree(
              full,
              maxDepth - 1,
              repositoryPath,
              true,
              realRoot
            );
          } catch (err) {
            node.error = (err as Error).message ?? String(err);
          }
        }
      }
    }
  } catch {
    // Dangling symlink or unresolvable target
    node.symlinkTargetType = "other";
  }
}

export async function readDirTree(
  root: string,
  depth: number,
  repositoryPath: string,
  insideSymlink = false,
  realRoot?: string | null,
  page?: FsListingOptions
): Promise<FsNode[]> {
  return (
    await readDirPage(
      root,
      depth,
      repositoryPath,
      insideSymlink,
      realRoot,
      page
    )
  ).entries;
}

const RANK_PROBE_LIMIT = 512;
const RANK_PROBE_CONCURRENCY = 32;
const RANK_AFTER_FILES = 2;

// Orders entries before slicing so pages stay consistent. Plain files and
// folders rank from Dirent without any filesystem call; symlinks and untyped
// entries are only probed when there are at most RANK_PROBE_LIMIT of them
// (with bounded concurrency) so a large symlink-heavy or fallback directory
// never issues unbounded stats before slicing.
type Ranked = {
  entry: Dirent | string;
  name: string;
  rank: number;
  // Settled lstat for a symlink or untyped entry, reused by entryType so each
  // such entry is still lstatted exactly once.
  lstat?: Promise<Stats>;
};

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const run = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, run)
  );
  return results;
}

// Same escape rule as resolveSymlinkNode, so a link that is not listed as a
// folder does not sort with folders.
async function linkEscapesRepo(
  full: string,
  repositoryPath: string,
  realRoot: string | null
): Promise<boolean> {
  try {
    if (realRoot === null) return true;
    const realTarget = await realpathWithVfsFallback(full);
    const reconciled = await reconcileRealPaths(
      repositoryPath,
      realRoot,
      full,
      realTarget
    );
    return (
      !reconciled ||
      hasMetadataSegment(reconciled.realRoot, reconciled.realTarget)
    );
  } catch {
    return true;
  }
}

function quickRank(entry: Dirent | string): number | null {
  if (typeof entry !== "string" && !entry.isSymbolicLink()) {
    if (entry.isDirectory()) return 0;
    if (entry.isFile()) return 1;
  }
  return null;
}

async function rankEntryByStat(
  entry: Dirent | string,
  full: string,
  repositoryPath: string,
  realRoot: string | null
): Promise<Ranked> {
  const name = nameOf(entry);
  const lst = lstat(full);
  lst.catch(() => undefined);
  try {
    const stats = await lst;
    if (stats.isSymbolicLink()) {
      const target = await stat(full);
      return {
        entry,
        name,
        lstat: lst,
        rank: target.isDirectory()
          ? (await linkEscapesRepo(full, repositoryPath, realRoot))
            ? RANK_AFTER_FILES
            : 0
          : target.isFile()
            ? 1
            : RANK_AFTER_FILES,
      };
    }
    return {
      entry,
      name,
      lstat: lst,
      rank: stats.isDirectory() ? 0 : stats.isFile() ? 1 : RANK_AFTER_FILES,
    };
  } catch {
    return { entry, name, lstat: lst, rank: RANK_AFTER_FILES };
  }
}

export async function readDirPage(
  root: string,
  depth: number,
  repositoryPath: string,
  insideSymlink = false,
  // Repo root's realpath, resolved once at the top level and threaded through
  // the recursion (it's constant for the whole traversal). null (root
  // unresolvable) means "every symlink escapes" downstream — fail closed.
  realRoot?: string | null,
  pageOptions?: FsListingOptions
): Promise<FsListing> {
  if (realRoot === undefined) {
    try {
      realRoot = await realpathRootCached(repositoryPath);
    } catch {
      realRoot = null;
    }
  }

  const maxDepth = Math.max(0, depth ?? 0);

  let entries: (Dirent | string)[];
  try {
    entries = await listEntries(root);
  } catch (err) {
    return {
      entries: [
        {
          name: path.basename(root),
          fullPath: root,
          relativePath: unifyPath(path.relative(repositoryPath, root)),
          type: "other",
          error: (err as Error).message ?? String(err),
        },
      ],
      totalCount: 1,
    };
  }

  // Metadata (.lore, .urc, .git) at any depth is refused by the file
  // handlers, so it is never listed either. A nested repository is still
  // detected by its marker, not by listing it.
  const visible = entries.filter((entry) => !isMetadataDirName(nameOf(entry)));
  const ranked: Ranked[] = [];
  const needProbe: (Dirent | string)[] = [];
  for (const entry of visible) {
    const rank = quickRank(entry);
    if (rank !== null) {
      ranked.push({ entry, name: nameOf(entry), rank });
    } else {
      needProbe.push(entry);
    }
  }
  if (needProbe.length <= RANK_PROBE_LIMIT) {
    const probed = await mapWithConcurrency(
      needProbe,
      RANK_PROBE_CONCURRENCY,
      (entry) =>
        rankEntryByStat(
          entry,
          path.join(root, nameOf(entry)),
          repositoryPath,
          realRoot
        )
    );
    ranked.push(...probed);
  } else {
    // Above the probe cap, skip pre-slice stats so a large symlink-heavy or
    // names-only fallback directory stays bounded to the requested page.
    for (const entry of needProbe) {
      ranked.push({ entry, name: nameOf(entry), rank: RANK_AFTER_FILES });
    }
  }
  ranked.sort((a, b) => a.rank - b.rank || compareEntryNames(a.name, b.name));

  const { offset, limit } = clampListingPage(pageOptions);
  const results: FsNode[] = [];

  for (const { entry, lstat: ranking, rank } of ranked.slice(
    offset,
    offset + limit
  )) {
    const name = typeof entry === "string" ? entry : entry.name;
    const full = path.join(root, name);
    const relative = unifyPath(path.relative(repositoryPath, full));

    const typeFromListing =
      typeof entry !== "string" &&
      !entry.isSymbolicLink() &&
      entry.isDirectory();
    let type: FsNode["type"];
    try {
      type = await entryType(entry, full, ranking);
    } catch (err) {
      results.push({
        name,
        fullPath: full,
        relativePath: relative,
        type: "other",
        error: (err as Error).message ?? String(err),
        ...(rank === RANK_AFTER_FILES && { sortsAfterFiles: true }),
      });
      continue;
    }

    const node: FsNode = {
      name,
      fullPath: full,
      relativePath: relative,
      type,
    };

    if (insideSymlink) {
      node.isInsideSymlink = true;
    }

    if (rank === RANK_AFTER_FILES) {
      node.sortsAfterFiles = true;
    }

    // Re-check before recursing so a directory swapped for a symlink between
    // readdir and traversal goes through symlink validation. Node's fs API has
    // no portable openat-style directory-handle walk, so a same-user swap
    // between lstat and readdir remains an accepted narrow race.
    if (node.type === "directory" && typeFromListing) {
      try {
        const lst = await lstat(full);
        if (lst.isSymbolicLink()) node.type = "symlink";
        else if (!lst.isDirectory())
          node.type = lst.isFile() ? "file" : "other";
      } catch (err) {
        node.type = "other";
        node.error = (err as Error).message ?? String(err);
      }
    }

    if (node.type === "symlink") {
      await resolveSymlinkNode(node, full, maxDepth, repositoryPath, realRoot);
    }

    // Recurse into directories, unless this one is its own repository.
    if (node.type === "directory") {
      if (await hasNestedRepositoryMarker(full)) {
        // A directory the parent's revision still tracks keeps this flag
        // too — the badge means "separate repository", not "untracked
        // here"; reconciling the two is a follow-up.
        node.isNestedRepository = true;
      } else if (maxDepth > 0) {
        try {
          node.children = await readDirTree(
            full,
            maxDepth - 1,
            repositoryPath,
            insideSymlink,
            realRoot
          );
        } catch (err) {
          node.error = (err as Error).message ?? String(err);
        }
      }
    }

    results.push(node);
  }

  return { entries: results, totalCount: ranked.length };
}
