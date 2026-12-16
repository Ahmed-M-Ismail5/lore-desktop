// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The only lore SDK commands a LORE_INVOKE may run, checked in main by both
// the in-process handler (lore.ts) and the worker (loreWorker.ts). The renderer
// and plugins share window.api, so `loreLibCall` is untrusted: unchecked,
// `lore[loreLibCall]` reaches every member of the SDK export — storage* (raw
// file read/write), logConfigure, shutdown, `constructor`, `__proto__`.
// Hand-maintained (the SDK exposes no catalogue); tests pin it to the real
// export and to every renderer call site. Do not add a command the app does
// not call, nor one whose path arguments main cannot confine.
// TODO: Trim to the renderer's call sites; many listed commands are unused (ref 25592)

export const LORE_COMMAND_NAMES = [
  "authClear",
  "authList",
  "authLocalUserInfo",
  "authLoginInteractive",
  "authLoginWithToken",
  "authLogout",
  "authUserInfo",
  "branchArchive",
  "branchCreate",
  "branchDiff",
  "branchInfo",
  "branchList",
  "branchMergeAbort",
  "branchMergeInto",
  "branchMergeResolve",
  "branchMergeResolveMine",
  "branchMergeResolveTheirs",
  "branchMergeRestart",
  "branchMergeStart",
  "branchMergeUnresolve",
  "branchMetadataClear",
  "branchMetadataGet",
  "branchMetadataSet",
  "branchProtect",
  "branchPush",
  "branchReset",
  "branchSwitch",
  "branchUnprotect",
  "fileDependencyAdd",
  "fileDependencyList",
  "fileDependencyRemove",
  "fileDiff",
  "fileDirty",
  "fileDump",
  "fileHash",
  "fileHistory",
  "fileInfo",
  "fileMetadataClear",
  "fileMetadataGet",
  "fileMetadataList",
  "fileMetadataSet",
  "fileObliterate",
  "fileReset",
  "fileResetToLastMerged",
  "fileStage",
  "fileStageMerge",
  "fileStageMove",
  "fileUnstage",
  "fileWrite",
  "layerList",
  "linkList",
  "linkRemove",
  "linkUpdate",
  "lockFileAcquire",
  "lockFileQuery",
  "lockFileRelease",
  "lockFileStatus",
  "notificationSubscribe",
  "notificationUnsubscribe",
  "repositoryClone",
  "repositoryConfigGet",
  "repositoryCreate",
  "repositoryDump",
  "repositoryFlush",
  "repositoryGc",
  "repositoryInfo",
  "repositoryInstanceDelete",
  "repositoryInstanceList",
  "repositoryInstanceMove",
  "repositoryInstancePrune",
  "repositoryList",
  "repositoryMetadataClear",
  "repositoryMetadataGet",
  "repositoryMetadataSet",
  "repositoryRelease",
  "repositoryStatus",
  "repositoryStoreImmutableQuery",
  "repositoryUpdatePath",
  "repositoryVerifyState",
  "revisionAmend",
  "revisionCommit",
  "revisionDiff",
  "revisionFind",
  "revisionHistory",
  "revisionInfo",
  "revisionMetadataClear",
  "revisionMetadataGet",
  "revisionMetadataList",
  "revisionMetadataSet",
  "revisionRestore",
  "revisionRevert",
  "revisionRevertAbort",
  "revisionRevertResolve",
  "revisionRevertResolveMine",
  "revisionRevertResolveTheirs",
  "revisionRevertRestart",
  "revisionRevertUnresolve",
  "revisionSync",
  "revisionTreeClose",
  "revisionTreeListChildren",
  "revisionTreeLoad",
  "revisionTreeNodeInfo",
  "revisionTreeResolvePath",
  "serviceStart",
  "serviceStop",
  "storageClose",
  "storageGet",
  "storageOpen",
] as const satisfies readonly string[];

export type LoreCommandName = (typeof LORE_COMMAND_NAMES)[number];

const LORE_COMMAND_LOOKUP: Record<string, true> = Object.create(null);
for (const name of LORE_COMMAND_NAMES) {
  LORE_COMMAND_LOOKUP[name] = true;
}

export function isLoreCommandName(name: unknown): name is LoreCommandName {
  return typeof name === "string" && Object.hasOwn(LORE_COMMAND_LOOKUP, name);
}

// A refused name is attacker-chosen and unbounded, so cap it before it reaches
// the log file; no real command is anywhere near this long.
const MAX_LOGGED_NAME_LENGTH = 64;
const TRUNCATION_MARKER = "…";

// For logging a refused name: JSON-quoted so a crafted name cannot forge log
// lines; non-strings log only their type.
export function describeLoreCall(name: unknown): string {
  if (typeof name !== "string") return `<${typeof name}>`;
  const capped =
    name.length > MAX_LOGGED_NAME_LENGTH
      ? `${name.slice(0, MAX_LOGGED_NAME_LENGTH)}${TRUNCATION_MARKER}`
      : name;
  return JSON.stringify(capped);
}
