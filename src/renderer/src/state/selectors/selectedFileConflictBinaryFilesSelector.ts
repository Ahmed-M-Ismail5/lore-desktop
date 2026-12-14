// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createSelector } from "@reduxjs/toolkit";
import { EMPTY_BUFFER } from "@renderer/state/actions/filesTreeLoadFile";
import { isSupportedImage } from "@renderer/utils/isSupportedImage";

import { fileTreeSelectedPathSelector } from "./fileTreeSelectedPathSelector";
import { lastLoadedRepositoryRevisionSelector } from "./lastLoadedRepositoryFileTreeSelectedFileSelector";
import { THEIRS_SUFFIX } from "./lastLoadedRepositoryFileTreeSelector";

import type { FilesTreeFile } from "./lastLoadedRepositoryFileTreeSelectedFileSelector";
import type { RootState } from "../store";

export type ConflictResolvedBinaryFiles = {
  ours: FilesTreeFile;
  theirs: FilesTreeFile;
};

const emptyBinaryFile = (path: string, revision: string): FilesTreeFile => ({
  path,
  revision,
  content: EMPTY_BUFFER,
  parsedDiff: null,
  rows: [],
  rowsCount: 0,
  isBinary: true,
  byteLength: 0,
});

export const selectedFileConflictBinaryFilesSelector = createSelector(
  [
    fileTreeSelectedPathSelector,
    lastLoadedRepositoryRevisionSelector,
    (s: RootState) => s.filesTree.files,
  ],
  (path, revision, filesByRev): ConflictResolvedBinaryFiles | null => {
    if (!path || !revision) return null;

    const bucket = filesByRev[revision];
    const oursEntry = bucket?.[path];
    if (!oursEntry?.file) return null;

    const theirsPath = `${path}${THEIRS_SUFFIX}`;

    // Images are served via the lore-file:// protocol, so we don't carry
    // content here — the entry's presence alone signals the image conflict.
    if (isSupportedImage(path)) {
      return {
        ours: emptyBinaryFile(path, revision),
        theirs: emptyBinaryFile(theirsPath, revision),
      };
    }

    // Non-image binaries (uasset/umap) carry a main-parsed preview per side;
    // filesTreeMiddleware loads the `~theirs` variant for these.
    if (!oursEntry.file.isBinary) return null;

    const theirsEntry = bucket?.[theirsPath];
    if (!theirsEntry?.file) return null;

    const ours: FilesTreeFile = {
      path,
      revision,
      content: oursEntry.file.content ?? null,
      parsedDiff: null,
      rows: [],
      rowsCount: 0,
      isBinary: true,
      byteLength: oursEntry.file.size ?? oursEntry.file.byteLength ?? 0,
      uassetPreview: oursEntry.file.uassetPreview ?? null,
      isTooLargeToPreview: oursEntry.file.isTooLargeToPreview,
      exceedsForceLoadLimit: oursEntry.file.exceedsForceLoadLimit,
    };

    const theirs: FilesTreeFile = {
      path: theirsPath,
      revision,
      content: theirsEntry.file.content ?? null,
      parsedDiff: null,
      rows: [],
      rowsCount: 0,
      isBinary: true,
      byteLength: theirsEntry.file.size ?? theirsEntry.file.byteLength ?? 0,
      uassetPreview: theirsEntry.file.uassetPreview ?? null,
      isTooLargeToPreview: theirsEntry.file.isTooLargeToPreview,
      exceedsForceLoadLimit: theirsEntry.file.exceedsForceLoadLimit,
    };

    return { ours, theirs };
  }
);
