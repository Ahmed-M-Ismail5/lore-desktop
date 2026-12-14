// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { FilesTreeBinaryFile } from "@renderer/components/FilesTreeBinaryFile";
import { filesTreeForceLoadFile } from "@renderer/state/actions/filesTreeForceLoadFile";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryRevisionLocalSelector } from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { getErrorMessage } from "@shared/loreErrors";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { FilesTreeFile } from "@renderer/state/selectors/lastLoadedRepositoryFileTreeSelectedFileSelector";

// Spinner only shows once a load has run this long (VFS interactive design
// §3): avoids flicker on a fast read.
const SPINNER_DELAY_MS = 1000;

// Node reports an offline read on a virtual clone as EIO (lore-fuse/README.md);
// Electron's IPC error only preserves the message string, not the original
// error's `code`, so this matches on the message text instead.
// shortcut: any other EIO (a genuinely bad local disk) gets the same
// "not downloaded yet" wording; narrow this if that turns out to confuse.
const isOfflineReadError = (message: string | undefined): boolean =>
  !!message && /\bEIO\b/.test(message);

export interface IFilesTreeBinaryFileConnectedProps {
  filePath: string;
  file: FilesTreeFile;
}

// Owns the "Load preview" / spinner / cancel / retry state machine for a
// file gated by readFileForRenderer's preview-size limit, so the pure
// FilesTreeBinaryFile only renders what it's told.
export const FilesTreeBinaryFileConnected = ({
  filePath,
  file,
}: IFilesTreeBinaryFileConnectedProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const hashId = useAppSelector(lastLoadedRepositoryRevisionLocalSelector);

  const [phase, setPhase] = useState<"idle" | "waiting" | "error">("idle");
  const [showSpinner, setShowSpinner] = useState(false);
  const [wasCancelled, setWasCancelled] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | undefined>();
  // Only the bit this component needs from the dispatched thunk promise.
  const pendingRef = useRef<{ abort: () => void } | null>(null);
  const spinnerTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined
  );
  // Identifies one load attempt, not one file: an aborted load for /A can
  // still be settling when the user leaves /A and comes back and starts a
  // second load for the same path, so matching on filePath alone isn't
  // enough to tell the two apart. Every callback below checks its own id
  // against this before touching state or the shared spinner timer.
  const latestRequestIdRef = useRef(0);

  // Resets synchronously during render (not an effect) so a newly selected
  // file never flashes the previous one's error or "Try again" label. Also
  // invalidates any load still in flight for the file just left.
  const [resetForFilePath, setResetForFilePath] = useState(filePath);
  if (filePath !== resetForFilePath) {
    setResetForFilePath(filePath);
    latestRequestIdRef.current++;
    setPhase("idle");
    setShowSpinner(false);
    setWasCancelled(false);
    setErrorMessage(undefined);
  }

  // Switching files abandons any load in flight for the old one.
  useEffect(() => {
    return () => {
      pendingRef.current?.abort();
      clearTimeout(spinnerTimerRef.current);
    };
  }, [filePath]);

  const startLoad = useCallback(() => {
    if (!hashId) return;
    const requestId = ++latestRequestIdRef.current;
    const isCurrent = () => latestRequestIdRef.current === requestId;
    setPhase("waiting");
    setShowSpinner(false);
    setErrorMessage(undefined);
    spinnerTimerRef.current = setTimeout(() => {
      if (isCurrent()) setShowSpinner(true);
    }, SPINNER_DELAY_MS);
    const dispatched = dispatch(
      filesTreeForceLoadFile({ hashId, path: filePath })
    );
    pendingRef.current = dispatched;
    dispatched
      .unwrap()
      .then(() => {
        if (!isCurrent()) return;
        setPhase("idle");
      })
      .catch((error: unknown) => {
        if (!isCurrent()) return;
        if (isCancellation(error)) {
          // Cancel: back to idle, worded as "Try again" rather than silence.
          setWasCancelled(true);
          setPhase("idle");
          return;
        }
        const message = getErrorMessage(error);
        setErrorMessage(
          isOfflineReadError(message)
            ? t("filesTree.files.downloadOfflineError")
            : t("filesTree.files.downloadError")
        );
        setPhase("error");
      })
      .finally(() => {
        // Guarded like every other branch: a newer request may already own
        // spinnerTimerRef, and clearing it here would cancel that one instead.
        if (!isCurrent()) return;
        clearTimeout(spinnerTimerRef.current);
        setShowSpinner(false);
      });
  }, [dispatch, hashId, filePath, t]);

  const handleCancel = useCallback(() => {
    pendingRef.current?.abort();
  }, []);

  return (
    <FilesTreeBinaryFile
      filePath={filePath}
      file={file}
      previewLoad={
        file.isTooLargeToPreview && !file.exceedsForceLoadLimit
          ? {
              phase,
              showSpinner,
              wasCancelled,
              errorMessage,
              onLoad: startLoad,
              onCancel: handleCancel,
            }
          : undefined
      }
    />
  );
};
