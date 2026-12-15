// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

const NON_ADVANCING_CALLS: Readonly<Record<string, true>> = Object.assign(
  Object.create(null),
  {
    authList: true,
    authLocalUserInfo: true,
    authUserInfo: true,
    branchDiff: true,
    branchInfo: true,
    branchList: true,
    branchMetadataGet: true,
    fileDependencyList: true,
    fileDiff: true,
    fileDump: true,
    fileHash: true,
    fileHistory: true,
    fileInfo: true,
    fileMetadataGet: true,
    fileMetadataList: true,
    layerList: true,
    linkList: true,
    lockFileQuery: true,
    lockFileStatus: true,
    notificationSubscribe: true,
    notificationUnsubscribe: true,
    repositoryConfigGet: true,
    repositoryDump: true,
    repositoryInfo: true,
    repositoryInstanceList: true,
    repositoryList: true,
    repositoryMetadataGet: true,
    repositoryRelease: true,
    repositoryStoreImmutableQuery: true,
    revisionDiff: true,
    revisionFind: true,
    revisionHistory: true,
    revisionInfo: true,
    revisionMetadataGet: true,
    revisionMetadataList: true,
    revisionTreeClose: true,
    revisionTreeListChildren: true,
    revisionTreeLoad: true,
    revisionTreeNodeInfo: true,
    revisionTreeResolvePath: true,
    serviceStart: true,
    serviceStop: true,
    storageClose: true,
    storageGet: true,
    storageOpen: true,
  }
);

const STATUS_WRITE_FLAGS = ["checkDirty", "scan", "reset"] as const;

export function mayAdvanceEpoch(
  loreLibCall: string,
  loreLibArgs: unknown
): boolean {
  if (loreLibCall === "repositoryStatus") {
    if (!loreLibArgs || typeof loreLibArgs !== "object") return false;
    const args = loreLibArgs as Record<string, unknown>;
    return STATUS_WRITE_FLAGS.some((flag) => !!args[flag]);
  }
  return !NON_ADVANCING_CALLS[loreLibCall];
}
