// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  InfoCircleFilledIcon,
  ProgressIndicator,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { filesTreeListTrackedChildren } from "@renderer/state/actions/filesTreeListTrackedChildren";
import { loreRepositoryScan } from "@renderer/state/actions/loreRepositoryScan";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  currentRepositoryFileCountSelector,
  currentRepositoryFilesTreeNodesSelector,
  currentRepositoryIsBigRepoSelector,
  currentRepositoryLastScannedAtSelector,
  currentRepositoryRemainingScanPathsSelector,
  currentRepositoryScanCommandIdSelector,
  currentRepositoryScanEstimatedDurationMsSelector,
  currentRepositoryScanScopePathSelector,
  currentRepositoryScanStartedAtSelector,
  currentRepositoryScanStateSelector,
  currentRepositoryUnscannedChangesSelector,
  lastLoadedRepositoryActiveViewRulesSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryOutOfViewPathsSelector,
  lastLoadedRepositoryRepositoryPathSelector,
  lastLoadedRepositoryRevisionLocalSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { addAlertBanner } from "@renderer/state/slices/alertBannersSlice";
import { spacing } from "@renderer/theme/spacing";
import { getFormattedDate } from "@renderer/utils/getFormattedDate";
import {
  collectMissingTrackedTopLevelPaths,
  collectRemainingScanPaths,
  collectScanScopePaths,
  createIsTopLevelPathInView,
  formatScanDuration,
} from "@renderer/utils/scanScope";
import { toRepositoryFullPath } from "@renderer/utils/toRepositoryRelativePaths";
import { SCAN_STALE_THRESHOLD_MS } from "@shared/scan";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { CssProps } from "@renderer/theme/styles";

const containerStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  alignItems: "center",
  justifyContent: "space-between",
  gap: spacing(2),
  // contentHeader slot: natural height, no shrink.
  flexShrink: 0,
  padding: spacing(2, 3),
  background: themeVars.color.background.elevated.medium,
};

const messageStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  alignItems: "center",
  gap: spacing(2),
  minWidth: 0,
};

// The "i" cutout in the filled badge is transparent, so colour matches the
// surrounding text and the badge centre shows the banner background.
const iconStyle: CssProps = {
  flexShrink: 0,
  color: themeVars.color.foreground.primary,
};

// ProgressIndicator has no size prop; size is controlled via css.
const spinnerStyle: CssProps = {
  flexShrink: 0,
  width: "20px",
  height: "20px",
};

// Inline <span>, not a nested <Text>, to keep valid <p>-in-<p> nesting.
const lastScanTextStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const ZERO_HASH =
  "0000000000000000000000000000000000000000000000000000000000000000";

const actionsStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  alignItems: "center",
  gap: spacing(2),
  flexShrink: 0,
};

// Leaf folder name from a repo-relative path (avoids leaking full path).
const folderLeaf = (path: string | undefined): string => {
  if (!path) return "";
  const trimmed = path.replace(/\/+$/, "");
  const idx = trimmed.lastIndexOf("/");
  return idx === -1 ? trimmed : trimmed.slice(idx + 1);
};

// Ticks once per second while a scan is active so elapsed time and ETA stay
// current without pushing timestamps through Redux.
const useScanElapsedMs = (startedAt: number | undefined): number => {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  if (startedAt === undefined) return 0;
  return Math.max(0, now - startedAt);
};

export const ScanRepositoryBannerConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();

  const isBigRepo = useAppSelector(currentRepositoryIsBigRepoSelector);
  const fileCount = useAppSelector(currentRepositoryFileCountSelector);
  const filesTreeNodes = useAppSelector(
    currentRepositoryFilesTreeNodesSelector
  );

  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const scanState = useAppSelector(currentRepositoryScanStateSelector);
  const lastScannedAt = useAppSelector(currentRepositoryLastScannedAtSelector);
  const scanScopePath = useAppSelector(currentRepositoryScanScopePathSelector);
  const scanCommandId = useAppSelector(currentRepositoryScanCommandIdSelector);
  const scanStartedAt = useAppSelector(currentRepositoryScanStartedAtSelector);
  const scanEstimatedDurationMs = useAppSelector(
    currentRepositoryScanEstimatedDurationMsSelector
  );
  const unscannedChanges = useAppSelector(
    currentRepositoryUnscannedChangesSelector
  );
  const revisionLocal = useAppSelector(
    lastLoadedRepositoryRevisionLocalSelector
  );
  const activeViewRules = useAppSelector(
    lastLoadedRepositoryActiveViewRulesSelector
  );
  const outOfViewPaths = useAppSelector(
    lastLoadedRepositoryOutOfViewPathsSelector
  );
  const trackedTopLevelEntries = useAppSelector((state) =>
    revisionLocal
      ? state.filesTree.trackedChildren[revisionLocal]?.[""]
      : undefined
  );
  const isResolvingCoverageRef = useRef(false);
  const remainingScanPaths = useAppSelector(
    currentRepositoryRemainingScanPathsSelector
  );

  // An unknown fileCount (still counting or count failed) is treated as large
  // so the UI never kicks off an unscoped walk by accident.
  const requiresScopedScan = fileCount === undefined || isBigRepo;

  const isAnyScanning =
    scanState === "scanning" || scanState === "scanning-folder";
  const elapsedMs = useScanElapsedMs(isAnyScanning ? scanStartedAt : undefined);

  const formatProgressSuffix = (): string => {
    if (scanStartedAt === undefined) return "";
    const elapsed = formatScanDuration(elapsedMs);
    if (
      typeof scanEstimatedDurationMs === "number" &&
      scanEstimatedDurationMs >= 1000
    ) {
      const remainingMs = scanEstimatedDurationMs - elapsedMs;
      if (remainingMs > 0) {
        return t("filesTree.scanBanner.progressWithEta", {
          elapsed,
          remaining: formatScanDuration(remainingMs),
        });
      }
    }
    return t("filesTree.scanBanner.progressElapsed", { elapsed });
  };

  const resolveMissingTrackedTopLevelPaths = useCallback(async (): Promise<
    string[]
  > => {
    const isInView = createIsTopLevelPathInView(
      activeViewRules,
      outOfViewPaths
    );
    if (!isInView || !repositoryPath || !repositoryId) return [];
    if (!revisionLocal || revisionLocal === ZERO_HASH) return [];
    let entries = trackedTopLevelEntries;
    if (!entries) {
      const action = await dispatch(
        filesTreeListTrackedChildren({
          hashId: revisionLocal,
          repositoryPath,
          repository: repositoryId,
          revision: revisionLocal,
          path: "",
          parentNodeId: 0,
        })
      );
      if (!filesTreeListTrackedChildren.fulfilled.match(action)) return [];
      entries = action.payload;
    }
    return collectMissingTrackedTopLevelPaths(
      filesTreeNodes ?? [],
      entries.map((entry) => entry.name),
      isInView
    );
  }, [
    activeViewRules,
    dispatch,
    filesTreeNodes,
    outOfViewPaths,
    repositoryId,
    repositoryPath,
    revisionLocal,
    trackedTopLevelEntries,
  ]);

  const collectRemaining = useCallback(
    async (coveredPaths: string[]): Promise<string[] | undefined> => {
      if (isResolvingCoverageRef.current) return undefined;
      isResolvingCoverageRef.current = true;
      try {
        return collectRemainingScanPaths(
          filesTreeNodes ?? [],
          coveredPaths,
          await resolveMissingTrackedTopLevelPaths()
        );
      } finally {
        isResolvingCoverageRef.current = false;
      }
    },
    [filesTreeNodes, resolveMissingTrackedTopLevelPaths]
  );

  const dispatchScopedScan = useCallback(
    (
      reason: "user" | "user-folder",
      relativePaths: string[],
      remainingFolderRelativePaths?: string[]
    ) => {
      if (!repositoryPath || !repositoryId) return;
      if (relativePaths.length === 0) {
        dispatch(
          addAlertBanner({
            id: `scan-scope-empty:${repositoryPath}`,
            status: "warning",
            message: t("filesTree.scanBanner.openFolderToScan"),
          })
        );
        return;
      }
      const remainingProp =
        remainingFolderRelativePaths !== undefined
          ? { remainingFolderRelativePaths }
          : {};
      if (relativePaths.length === 1) {
        const [only] = relativePaths;
        void dispatch(
          loreRepositoryScan({
            reason,
            repositoryPath,
            repositoryId,
            folderPath: toRepositoryFullPath(repositoryPath, only),
            folderRelativePath: only,
            ...remainingProp,
            showProgress: true,
          })
        );
        return;
      }
      void dispatch(
        loreRepositoryScan({
          reason,
          repositoryPath,
          repositoryId,
          folderPaths: relativePaths.map((p) =>
            toRepositoryFullPath(repositoryPath, p)
          ),
          folderRelativePaths: relativePaths,
          ...remainingProp,
          showProgress: true,
        })
      );
    },
    [dispatch, repositoryId, repositoryPath, t]
  );

  const dispatchScopedScanFromTree = useCallback(
    async (reason: "user" | "user-folder") => {
      const relativePaths = collectScanScopePaths(filesTreeNodes ?? []);
      if (relativePaths.length === 0) {
        dispatchScopedScan(reason, relativePaths);
        return;
      }
      const remaining = await collectRemaining(relativePaths);
      if (remaining === undefined) return;
      dispatchScopedScan(reason, relativePaths, remaining);
    },
    [collectRemaining, dispatchScopedScan, filesTreeNodes]
  );

  const handleScan = useCallback(async () => {
    if (!repositoryPath || !repositoryId) {
      return;
    }
    if (requiresScopedScan) {
      if (unscannedChanges?.folderRelativePath) {
        const { folderPath, folderRelativePath } = unscannedChanges;
        const remaining = await collectRemaining([folderRelativePath]);
        if (remaining === undefined) return;
        void dispatch(
          loreRepositoryScan({
            reason: "user",
            repositoryPath,
            repositoryId,
            folderPath,
            folderRelativePath,
            remainingFolderRelativePaths: remaining,
            showProgress: true,
          })
        );
        return;
      }
      await dispatchScopedScanFromTree("user");
      return;
    }
    void dispatch(
      loreRepositoryScan({
        reason: "user",
        repositoryPath,
        repositoryId,
        showProgress: true,
      })
    );
  }, [
    collectRemaining,
    dispatch,
    dispatchScopedScanFromTree,
    repositoryId,
    repositoryPath,
    requiresScopedScan,
    unscannedChanges,
  ]);

  const handleScanChanges = useCallback(async () => {
    if (!repositoryPath || !repositoryId || !unscannedChanges) return;
    const { folderPath, folderRelativePath } = unscannedChanges;
    if (folderRelativePath) {
      let remainingProp = {};
      if (lastScannedAt === undefined) {
        const remaining = await collectRemaining([folderRelativePath]);
        if (remaining === undefined) return;
        remainingProp = { remainingFolderRelativePaths: remaining };
      }
      void dispatch(
        loreRepositoryScan({
          reason: "user-folder",
          repositoryPath,
          repositoryId,
          folderPath,
          folderRelativePath,
          ...remainingProp,
          showProgress: true,
        })
      );
      return;
    }
    if (remainingScanPaths?.length) {
      dispatchScopedScan("user-folder", remainingScanPaths, []);
      return;
    }
    // Overflow widened to the repo root: on a large repo, scope to loaded
    // folders in the tree instead of walking the entire repository.
    if (requiresScopedScan) {
      await dispatchScopedScanFromTree("user-folder");
      return;
    }
    void dispatch(
      loreRepositoryScan({
        reason: "user",
        repositoryPath,
        repositoryId,
        showProgress: true,
      })
    );
  }, [
    collectRemaining,
    dispatch,
    dispatchScopedScan,
    dispatchScopedScanFromTree,
    lastScannedAt,
    remainingScanPaths,
    repositoryId,
    repositoryPath,
    requiresScopedScan,
    unscannedChanges,
  ]);

  // Cancel by store commandId, not a local thunk handle: the banner unmounts on
  // navigation and scans start elsewhere too. Killing the worker fails the
  // invoke, which rejects the thunk and settles scanState.
  const handleStop = useCallback(() => {
    if (!scanCommandId) return;
    window.api.loreCancel(scanCommandId);
  }, [scanCommandId]);

  // Known small repo (count resolved, at/under threshold). These auto-scan on
  // load, so the scan/up-to-date banner is meaningless for them — suppressed in
  // the scanning and scanned branches below. The counting phase still renders
  // for everyone (it runs before fileCount is known), so the user always sees
  // the repo being sized on first open.
  const isKnownSmallRepo = fileCount !== undefined && !isBigRepo;

  // Size unknown: "checking size" + spinner, no button. Always shown while a
  // count is in flight, regardless of any previously-persisted fileCount.
  if (scanState === "counting") {
    return (
      <div css={containerStyle}>
        <div css={messageStyle}>
          <div css={iconStyle}>
            <InfoCircleFilledIcon />
          </div>
          <Text variant="paragraphSM" color="primary">
            {t("filesTree.scanBanner.checkingSize")}
          </Text>
        </div>
        <ProgressIndicator
          variant="circular"
          aria-label={t("filesTree.scanBanner.checkingSize")}
          css={spinnerStyle}
        />
      </div>
    );
  }

  // Folder-scoped scan in flight: elapsed/ETA + spinner + Stop button.
  if (scanState === "scanning-folder") {
    const folderName = folderLeaf(scanScopePath);
    const folderMessage = folderName
      ? t("filesTree.scanBanner.scanningFolder", { folder: folderName })
      : t("filesTree.scanBanner.scanningFolderUnknown");
    const progressSuffix = formatProgressSuffix();
    return (
      <div css={containerStyle}>
        <div css={messageStyle}>
          <div css={iconStyle}>
            <InfoCircleFilledIcon />
          </div>
          <Text variant="paragraphSM" color="primary">
            {folderMessage}
            {progressSuffix ? (
              <>
                {" "}
                <span css={lastScanTextStyle}>{progressSuffix}</span>
              </>
            ) : null}
          </Text>
        </div>
        <div css={actionsStyle}>
          <ProgressIndicator
            variant="circular"
            aria-label={folderMessage}
            css={spinnerStyle}
          />
          <Button
            variant="outline"
            size="md"
            disabled={!scanCommandId}
            onClick={handleStop}
          >
            {t("filesTree.scanBanner.stop")}
          </Button>
        </div>
      </div>
    );
  }

  if (unscannedChanges && scanState !== "scanning") {
    const folderName = folderLeaf(unscannedChanges.folderRelativePath);
    const hasRemaining = Boolean(unscannedChanges.remainingPaths?.length);
    return (
      <div css={containerStyle}>
        <div css={messageStyle}>
          <div css={iconStyle}>
            <InfoCircleFilledIcon />
          </div>
          <Text variant="paragraphSM" color="primary">
            {folderName
              ? t("filesTree.scanBanner.changesDetectedInFolder", {
                  folder: folderName,
                })
              : hasRemaining
                ? t("filesTree.scanBanner.remainingChangesDetected")
                : t("filesTree.scanBanner.changesDetected")}
          </Text>
        </div>
        <Button variant="solid" size="md" onClick={handleScanChanges}>
          {hasRemaining
            ? t("filesTree.scanBanner.scanRemaining")
            : t("filesTree.scanBanner.scanNow")}
        </Button>
      </div>
    );
  }

  // Post-scan: "up to date" while fresh, "may be out of date" past the
  // staleness threshold. Small repos auto-scan on every load, so this settled
  // prompt is meaningless for them — hide it entirely.
  if (scanState === "scanned" && isKnownSmallRepo) {
    return null;
  }
  if (scanState === "scanned" && typeof lastScannedAt === "number") {
    const isStale = Date.now() - lastScannedAt >= SCAN_STALE_THRESHOLD_MS;
    const message = isStale
      ? t("filesTree.scanBanner.mayBeOutOfDate")
      : t("filesTree.scanBanner.upToDate");
    const relative = getFormattedDate(lastScannedAt);
    return (
      <div css={containerStyle}>
        <div css={messageStyle}>
          <div css={iconStyle}>
            <InfoCircleFilledIcon />
          </div>
          <Text variant="paragraphSM" color="primary">
            {message}{" "}
            <span css={lastScanTextStyle}>
              {t("filesTree.scanBanner.lastScan", { when: relative })}
            </span>
          </Text>
        </div>
        <Button
          variant={isStale ? "solid" : "outline"}
          size="md"
          onClick={handleScan}
        >
          {t("filesTree.scanBanner.scanNow")}
        </Button>
      </div>
    );
  }

  // Unscanned / full scan in flight: prompt + button. This is the big-repo
  // opt-in path; small repos auto-scan silently, so suppress their in-flight
  // scan banner too (they only ever showed the counting phase above).
  if (scanState !== "unscanned" && scanState !== "scanning") {
    return null;
  }
  if (isKnownSmallRepo) {
    return null;
  }

  const isScanning = scanState === "scanning";
  const progressSuffix = isScanning ? formatProgressSuffix() : "";

  return (
    <div css={containerStyle}>
      <div css={messageStyle}>
        <div css={iconStyle}>
          <InfoCircleFilledIcon />
        </div>
        <Text variant="paragraphSM" color="primary">
          {isScanning
            ? t("filesTree.scanBanner.scanningMessage")
            : t("filesTree.scanBanner.message")}
          {progressSuffix ? (
            <>
              {" "}
              <span css={lastScanTextStyle}>{progressSuffix}</span>
            </>
          ) : null}
        </Text>
      </div>
      <div css={actionsStyle}>
        {isScanning ? (
          <ProgressIndicator
            variant="circular"
            aria-label={t("filesTree.scanBanner.scanningMessage")}
            css={spinnerStyle}
          />
        ) : null}
        <Button
          variant={isScanning ? "outline" : "solid"}
          size="md"
          // Nothing to cancel without an id (a restored "scanning" state whose
          // command died with the last session). Grey out rather than no-op.
          disabled={isScanning && !scanCommandId}
          onClick={isScanning ? handleStop : handleScan}
        >
          {isScanning
            ? t("filesTree.scanBanner.stop")
            : t("filesTree.scanBanner.scanNow")}
        </Button>
      </div>
    </div>
  );
};
