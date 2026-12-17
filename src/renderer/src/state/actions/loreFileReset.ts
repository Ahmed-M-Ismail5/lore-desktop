// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreFileAction } from "@lore-vcs/sdk/types/enums";
import { createAsyncThunk } from "@reduxjs/toolkit";
import { awaitLoreInvoke } from "@renderer/utils/awaitLoreInvoke";
import { hashRepositoryPath } from "@renderer/utils/hashRepositoryPath";
import { nextResetProgress } from "@renderer/utils/operationProgress";
import { removeTempFiles } from "@renderer/utils/removeTempFiles";
import { beginRepositoryWrite } from "@renderer/utils/repositoryWrites";
import { toForwardSlashes } from "@renderer/utils/toForwardSlashes";
import { toRepositoryRelativePath } from "@renderer/utils/toRepositoryRelativePaths";
import { ulid } from "ulid";

import { loreFileUnstage } from "./loreFileUnstage";
import { createRowProgressReporter, progressRowIdFor } from "./progressRow";

import type { RootState } from "../store";
import type { LoreFileResetArgs } from "@lore-vcs/sdk/types/args";

export interface FileResetMetadata {
  repositoryId: string;
}

type LoreFileResetRequest = LoreFileResetArgs & {
  repositoryPath: string;
  paths: string[];
  showProgress?: boolean;
};

export const loreFileReset = createAsyncThunk<
  void,
  LoreFileResetRequest & FileResetMetadata
>(
  "lore/fileReset",
  async (
    { repositoryPath, paths, repositoryId, showProgress },
    { getState, dispatch, requestId }
  ) => {
    // Spans unstage and reset, so a deferred unload cannot land between them.
    const write = beginRepositoryWrite({ untimed: true });
    try {
      const state = getState() as RootState;
      const repository =
        state.repositories.list[hashRepositoryPath(repositoryPath)];

      // Trailing slash trimmed: this is joined with a "/" below to rebuild
      // absolute paths, and a repositoryPath ending in "/" would produce "//".
      const normalizedRepositoryPath = toForwardSlashes(repositoryPath).replace(
        /\/+$/,
        ""
      );

      // Determine which paths are staged
      const stagedPaths: string[] = [];
      if (repository) {
        const stagedPathsSet = new Set<string>();
        for (const file of repository.statusFiles) {
          if (file.flagStaged) {
            stagedPathsSet.add(`${normalizedRepositoryPath}/${file.path}`);
          }
        }

        for (const path of paths) {
          const normalizedPath = toForwardSlashes(path);
          if (stagedPathsSet.has(normalizedPath)) {
            stagedPaths.push(path);
          }
          // Always collect staged descendants - directory may be staged itself
          // while also having individually-staged files beneath it
          const dirPrefix = normalizedPath + "/";
          for (const stagedPath of stagedPathsSet) {
            if (stagedPath.startsWith(dirPrefix)) {
              stagedPaths.push(stagedPath);
            }
          }
        }
      }

      // Unstage files first if needed
      if (stagedPaths.length > 0) {
        await dispatch(
          loreFileUnstage({
            repositoryPath,
            repositoryId,
            paths: stagedPaths,
            showProgress,
          })
        ).unwrap();
      }

      // Purge is required to remove newly added (untracked) files on reset
      const purge =
        repository?.statusFiles.some((file) => {
          if (file.action !== LoreFileAction.ADD) return false;
          const absPath = `${normalizedRepositoryPath}/${file.path}`;
          return paths.some((p) => {
            const np = toForwardSlashes(p);
            return absPath === np || absPath.startsWith(np + "/");
          });
        }) ?? false;

      // Then reset
      await awaitLoreInvoke<LoreFileResetArgs>({
        onEvent: createRowProgressReporter(
          dispatch,
          progressRowIdFor({ showProgress }, requestId),
          nextResetProgress
        ),
        args: {
          commandId: ulid(),
          loreLibCall: "fileReset",
          repositoryPath: repositoryPath,
          loreLibArgs: {
            paths,
            purge,
          },
          metadata: {},
        },
        errorFallback: "Error during file reset",
      });

      // Clean up temp files for reset conflict files
      const originalContents =
        state.submitFlow.conflictOriginalContents[repositoryId] ?? {};
      const tempPaths = paths
        .map((fullPath) => toRepositoryRelativePath(repositoryPath, fullPath))
        .filter((relativePath) => originalContents[relativePath] !== undefined);
      await removeTempFiles(tempPaths);
    } finally {
      write.end();
    }
    return;
  }
);
