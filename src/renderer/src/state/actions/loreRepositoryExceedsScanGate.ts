// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createAsyncThunk } from "@reduxjs/toolkit";
import { SCAN_CHECK_THRESHOLD } from "@shared/scan";
// Not electron-log/renderer: importing it hangs vitest workers that load this.
import log from "electron-log";

import { loreRepositoryCount } from "./loreRepositoryCount";

import type { RootState } from "../store";

// True when a scan of `paths` (the whole repository when omitted) would walk
// more tracked files than a user-started check allows. Counts every
// time rather than reading the count stored on first load, which goes stale
// once the view changes. Lore's count reads the tracked tree, not the disk,
// and has no limit argument, so it cannot stop at the threshold.
export const loreRepositoryExceedsScanGate = createAsyncThunk<
  boolean,
  { repositoryPath: string; repositoryId: string; paths?: string[] },
  { state: RootState }
>(
  "lore/repositoryExceedsScanGate",
  async ({ repositoryPath, repositoryId, paths }, { dispatch }) => {
    try {
      const { files } = await dispatch(
        loreRepositoryCount({ repositoryPath, repositoryId, paths })
      ).unwrap();
      return files > SCAN_CHECK_THRESHOLD;
    } catch (err) {
      // The scan reports its own failure; a failed count must not hide it.
      log.warn("Tracked file count failed before a repository scan", {
        repositoryPath,
        err,
      });
      return false;
    }
  }
);
