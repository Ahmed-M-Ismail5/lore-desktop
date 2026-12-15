// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreNodeType } from "@lore-vcs/sdk/types/enums";

import type { LoreRepositoryStatusFileEventData } from "@lore-vcs/sdk/types/events";

export type FsNodeType = "file" | "directory" | "symlink" | "other";

export type FsNode = {
  name: string;
  relativePath: string;
  fullPath: string;
  type: FsNodeType;
  children?: FsNode[];
  error?: string;
  status?: LoreRepositoryStatusFileEventData;
  isFetched?: boolean;
  isStaged?: boolean;
  isConflict?: boolean;
  isConflictUnresolved?: boolean;
  hasStatusChanges?: boolean;
  // Set by lastLoadedRepositoryFileTreeSelector from repositories.ignoredPaths
  isIgnored?: boolean;
  // Set by lastLoadedRepositoryFileTreeSelector from repositories.outOfViewPaths.
  // True for a directly-excluded node AND for a "mixed" directory that
  // merely contains an excluded descendant (ref 25524) — dimming-only; see
  // isDirectlyOutOfView for the narrower hide decision (ref 25652).
  isOutOfView?: boolean;
  // True when this node's own path (or an ancestor's) matches
  // outOfViewPaths, or it's a tracked-only node mergeTrackedChildren
  // synthesized (exists in Lore's tree, not on disk, so excluded by
  // definition) — never true for a mixed directory whose exclusion comes
  // only from a descendant. The toggle's hide/show decision must use this,
  // not isOutOfView: hiding a mixed directory would also hide its
  // still-in-view children.
  isDirectlyOutOfView?: boolean;
  // Lore's tracked-tree node id, learned once the parent level has been
  // fetched. Lets expanding this node fetch its own children directly,
  // without re-walking from the tree root.
  trackedNodeId?: number;
  // True for a node mergeTrackedChildren synthesized: it exists in Lore's
  // tracked tree but was never on disk. A disk-listing request for it would
  // just error, so callers should skip that and rely on trackedNodeId.
  isTrackedOnly?: boolean;
  conflictingTheirs?: FsNode;
  conflictingBase?: FsNode;
  conflictingMine?: FsNode;
  symlinkTarget?: string;
  symlinkTargetType?: "file" | "directory" | "other";
  isInsideSymlink?: boolean;
  // Set by readDirTree when this directory itself contains a `.lore`/`.urc`
  // metadata folder: it's a separate repository, not part of this one's tree.
  // Always paired with an omitted `children` - never recursed into.
  isNestedRepository?: boolean;
  // Set by readDirTree for an entry it ranked after files (type unknown before
  // paging, or neither file nor directory), so later pages only append.
  sortsAfterFiles?: boolean;
};

// Shared by readDirTree's page order and the tree's display order: any
// difference reshuffles loaded rows when a later page arrives. Fixed locale
// so main and renderer agree regardless of process default.
const entryNameCollator = new Intl.Collator("en", {
  sensitivity: "base",
  numeric: true,
});

export function compareEntryNames(a: string, b: string): number {
  return entryNameCollator.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export type FsListingOptions = { offset?: number; limit?: number };

// One page of a directory's entries; totalCount covers every listed entry,
// not just this page.
export type FsListing = { entries: FsNode[]; totalCount: number };

export const DEFAULT_LISTING_PAGE_SIZE = 1000;
// Caps caller-supplied limits so one reply stays bounded.
export const MAX_LISTING_PAGE_SIZE = 5000;

export function clampListingPage(options?: FsListingOptions): {
  offset: number;
  limit: number;
} {
  const finite = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : fallback;
  return {
    offset: Math.max(0, finite(options?.offset, 0)),
    limit: Math.min(
      MAX_LISTING_PAGE_SIZE,
      Math.max(1, finite(options?.limit, DEFAULT_LISTING_PAGE_SIZE))
    ),
  };
}

export type UassetMetadataTag = {
  key: string;
  value: string;
};

export type UassetThumbnail = {
  mime: "image/png" | "image/jpeg";
  // ArrayBuffer rather than a typed array: Redux's dev immutableCheck walks
  // every index of a typed array on each dispatch, but an ArrayBuffer has none.
  data: ArrayBuffer;
};

export type UassetPreview = {
  metadata: UassetMetadataTag[];
  thumbnail: UassetThumbnail | null;
};

export type FsFile = {
  content: ArrayBuffer;
  byteLength: number;
  size?: number;
  isBinary: boolean;
  uassetPreview?: UassetPreview | null;
  // Over TEXT_PREVIEW_MAX_BYTES: sent by size alone and shown like a binary.
  isTooLargeToPreview?: boolean;
  // Over MAX_FORCE_LOAD_BYTES: even "Load preview" refuses it, so the UI shows
  // a terminal message instead of the button.
  exceedsForceLoadLimit?: boolean;
};

// Above this size a file preview is not read: the renderer would decode and
// split every line, long past the point where highlighting stops.
export const TEXT_PREVIEW_MAX_BYTES = 32 * 1024 * 1024;

// Hard cap on the explicit "Load preview" read: the whole file is read into
// memory and structured-cloned over IPC, which freezes the app well before V8's
// buffer limit.
export const MAX_FORCE_LOAD_BYTES = 64 * 1024 * 1024;

// Main parses these into FsFile.uassetPreview instead of sending content; the
// renderer shows that preview. Any other binary is served and shown by size alone.
export const PREVIEWABLE_BINARY_EXTENSIONS = new Set(["uasset", "umap"]);

export const isExpandableNode = (node: FsNode) =>
  !node.isNestedRepository &&
  (node.type === "directory" ||
    (node.type === "symlink" && node.symlinkTargetType === "directory"));

export type FsChangeSet = {
  added: string[];
  modified: string[];
  deleted: string[];
};

// How long the repository watcher coalesces changes before reporting them.
// Shared because consumers must reason about how stale a change signal is: it
// describes the repository as of up to this long before it arrived.
export const REPOSITORY_WATCH_DEBOUNCE_MS = 1500;

// A burst above this many paths is reported as one folder to rescan, so the
// stat, index and IPC work per flush stay bounded however large it grows. The
// renderer caps the paths it buffers during an operation at the same limit.
export const MAX_PENDING_PATHS = 10_000;

// Repo-root metadata folders (current and legacy). The SDK never reports them
// in status or ignoredPaths, so ignore rules targeting them have no effect.
export const REPOSITORY_METADATA_FOLDER_NAMES: readonly string[] = [
  ".urc",
  ".lore",
];

// Only the kind crosses IPC: the entry's name and path stay in main, because
// the payload feeds observability records that must not carry paths.
export type MetaChangeKind = "config" | "identity" | "lock" | "other" | "view";

export type RepositoryMetaChange = { kinds: MetaChangeKind[] };

// Expects a forward-slash, repo-relative path; matches the folder itself and
// anything inside it, but not a same-named folder deeper in the tree.
export const isRepositoryMetadataPath = (relativePath: string): boolean =>
  REPOSITORY_METADATA_FOLDER_NAMES.includes(relativePath.split("/", 1)[0]);

export const loreNodeTypeToFsNodeTypeMap: Record<LoreNodeType, FsNodeType> = {
  [LoreNodeType.DIRECTORY]: "directory",
  [LoreNodeType.FILE]: "file",
  [LoreNodeType.LINK]: "symlink",
};

// What main's folder dialog is opened for. Main titles the dialog and decides
// what the pick grants from this alone.
export type DirectoryPickPurpose =
  | "existing-repository"
  | "new-repository-location";

export type OpenDirectoryResult = {
  canceled: boolean;
  path: string | null;
};

// Outcome of an action main resolves by repository key (Open folder, Delete)
// or of asking it to register one. "not-registered": main holds no entry for
// the key; "declined": the user cancelled main's confirmation; "refused": the
// path failed main's admission checks. Delete only: "busy": a delete of this
// repository is already waiting on the user; "changed": the path no longer
// names the folder that was added, or it changed while the user was asked;
// "trash-failed": the OS could not move it to the Trash (nothing was deleted).
export type RepositoryActionRefusal =
  | "not-registered"
  | "not-a-repository"
  | "declined"
  | "refused"
  | "busy"
  | "changed"
  | "trash-failed";

export type RepositoryActionResult =
  | { ok: true }
  | { ok: false; reason: RepositoryActionRefusal };

export type OpenFileFilter = {
  name: string;
  extensions: string[];
};

export type OpenFileOptions = {
  defaultPath?: string;
  filters?: OpenFileFilter[];
};

export type OpenFileResult = {
  canceled: boolean;
  path: string | null;
};

// absent: there is no view file, so the whole repository is in view.
// unreadable: there may be one, but it was refused or failed to read — no
// evidence either way about the view.
export type ActiveViewFile =
  | { status: "absent" }
  | { status: "read"; rules: string[] }
  | { status: "unreadable" };

// repositoryPath is the root main read from, so a caller can reject rules
// belonging to a repository other than the one it asked about.
export type ActiveViewRulesResult = { repositoryPath: string } & ActiveViewFile;

// No `path`: the renderer gets raw content (switch dialog's preview) and,
// on success, the same content pre-split into rules (clone dialog's "Load file...").
export type OpenViewFileResult = {
  canceled: boolean;
  content: string | null;
  viewRules?: string[];
  error?: string;
};
