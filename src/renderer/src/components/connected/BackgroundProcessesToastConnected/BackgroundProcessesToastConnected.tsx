// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ExclamationCircleIcon,
  IconButton,
  ProgressIndicator,
  Text,
  Tooltip,
  XMarkIcon,
  themeVars,
} from "@epicgames/eds-react";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { LONG_RUNNING_THRESHOLD_MS } from "@renderer/state/middlewares/longRunningOperationsMiddleware";
import { visibleBackgroundProcessesSelector } from "@renderer/state/selectors/visibleBackgroundProcessesSelector";
import {
  ProcessStatus,
  setExpanded,
} from "@renderer/state/slices/backgroundProcessesSlice";
import { selectLongRunningOperationRows } from "@renderer/state/slices/longRunningOperationsSlice";
import { spacing } from "@renderer/theme/spacing";
import { formatFileSize } from "@renderer/utils/formatFileSize";
import { cancelProgressRowRequest } from "@renderer/utils/progressRowCancel";
import { memo, useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";

import { ActivityRows } from "./ActivityRows";
import { ElapsedLabel } from "./ElapsedLabel";

import type { ILongRunningOperationRow } from "@renderer/state/slices/longRunningOperationsSlice";
import type { CssProps } from "@renderer/theme/styles";
import type {
  ProgressCountKind,
  SyncPhase,
  SyncProgress,
} from "@renderer/utils/syncProgress";
import type { TFunction } from "i18next";

// Positioned by BottomOverlayDock.
export const toastContainerStyle: CssProps = {
  display: "flex",
  flexDirection: "column-reverse",
};

const processStyle: CssProps = {
  minWidth: "250px",
  maxWidth: "360px",
  padding: spacing(1, 2),
  backgroundColor: themeVars.color.background.elevated.low,
  borderTop: `1px solid ${themeVars.color.border.subtle}`,
};

const errorMessageStyle: CssProps = {
  display: "flex",
  alignContent: "center",
  gap: themeVars.size.dimension[4],
  marginTop: themeVars.size.dimension[8],
  overflow: "hidden",
};

const errorMessageTextStyle: CssProps = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const progressIndicatorErrorStyle: CssProps = {
  "& > div > div": {
    backgroundColor: themeVars.color.foreground.critical,
  },
};

const progressDetailStyle: CssProps = {
  display: "block",
  marginTop: spacing(),
};

const phaseMessageKeys: Record<SyncPhase, string> = {
  resolving: "toast.progress.resolving",
  discovering: "toast.progress.discovering",
  writing: "toast.progress.writing",
  uploading: "toast.progress.uploading",
  finishing: "toast.progress.finishing",
};

// Phases named for what the operation does, where the sync wording misleads.
const phaseMessageKeysByType: Record<
  string,
  Partial<Record<SyncPhase, string>>
> = {
  "lore/repositoryClone": {
    discovering: "clone.toast.progress.discovering",
    writing: "clone.toast.progress.downloading",
    finishing: "clone.toast.progress.opening",
  },
};

const phaseMessageKey = (baseType: string, phase: SyncPhase) =>
  (Object.hasOwn(phaseMessageKeysByType, baseType)
    ? phaseMessageKeysByType[baseType][phase]
    : undefined) ?? phaseMessageKeys[phase];

const countMessageKeys: Record<ProgressCountKind, string> = {
  staged: "toast.progress.staged",
  unstaged: "toast.progress.unstaged",
  reset: "toast.progress.reset",
  revisions: "toast.progress.revisions",
};

function progressDetail(
  progress: SyncProgress,
  baseType: string,
  t: TFunction
): string {
  const isMeasuring =
    progress.phase === "writing" || progress.phase === "uploading";
  // Bytes first: when there is a byte total the bar is measured in bytes too.
  if (isMeasuring && progress.bytesTotal) {
    return t("toast.progress.bytes", {
      done: formatFileSize(progress.bytesDone ?? 0),
      total: formatFileSize(progress.bytesTotal),
    });
  }
  if (isMeasuring && progress.filesTotal) {
    return t("toast.progress.files", {
      done: progress.filesDone ?? 0,
      total: progress.filesTotal,
    });
  }
  if (progress.processed !== undefined && progress.countKind) {
    return t(countMessageKeys[progress.countKind], {
      count: progress.processed,
    });
  }
  return t(phaseMessageKey(baseType, progress.phase));
}

// The FAILED row fills its bar to signal the end of the operation, not 100% of
// anything; suppressing the formatter keeps "100%" off it.
const hideProgressValue = () => null;

const CANCELLABLE_TYPES = new Set([
  "lore/repositoryScan",
  "lore/repositoryClone",
]);

const cancelButtonSize = themeVars.size.dimension.px[20];
// EDS high-density label row height (internal token); the app is high-density globally.
const labelRowHeight = "1rem";

const cancellableProcessStyle: CssProps = {
  position: "relative",
};

// Centres the X on the label row, right of the %, so the bar keeps full width.
const cancelButtonStyle: CssProps = {
  position: "absolute",
  top: `calc(${spacing(1)} + (${labelRowHeight} - ${cancelButtonSize}) / 2)`,
  right: spacing(2),
  height: cancelButtonSize,
  width: cancelButtonSize,
};

// Keeps the elapsed seconds off the percentage on the label row.
const progressIndicatorStyle: CssProps = {
  "& > :first-child": {
    columnGap: spacing(1),
  },
};

const progressIndicatorCancellableStyle: CssProps = {
  "& > :first-child": {
    paddingRight: `calc(${cancelButtonSize} + ${spacing(1)})`,
  },
};

const CancelProcessButton = memo(function CancelProcessButton({
  requestIds,
}: {
  requestIds: readonly string[];
}) {
  const { t } = useTranslation();
  // A collapsed row stands for several requests; stop them all.
  const handleClick = useCallback(() => {
    for (const requestId of requestIds) {
      cancelProgressRowRequest(requestId);
    }
  }, [requestIds]);
  const label = t("toast.stop");
  return (
    <Tooltip label={label}>
      <IconButton
        aria-label={label}
        css={cancelButtonStyle}
        icon={<XMarkIcon size={16} />}
        iconColor="secondary"
        variant="ghost"
        onClick={handleClick}
      />
    </Tooltip>
  );
});

// Names what the call is doing; a call missing here falls back to a generic
// label. No label offers cancel: some of these cannot be cancelled.
const longRunningLabelKeys: Record<string, string> = {
  revisionHistory: "longRunning.revisionHistory",
  branchList: "longRunning.branchList",
  repositoryStatus: "longRunning.repositoryStatus",
  branchSwitch: "longRunning.branchSwitch",
  revisionSync: "longRunning.revisionSync",
  revisionCommit: "longRunning.revisionCommit",
  branchPush: "longRunning.branchPush",
};

const longRunningLabelKey = ({ loreCall }: ILongRunningOperationRow) =>
  Object.hasOwn(longRunningLabelKeys, loreCall)
    ? longRunningLabelKeys[loreCall]
    : "longRunning.fallback";

const LongRunningOperationRow = memo(function LongRunningOperationRow({
  row,
}: {
  row: ILongRunningOperationRow;
}) {
  return (
    <div css={processStyle}>
      <ProgressIndicator
        label={
          <ElapsedLabel
            since={row.startedAt}
            messageKey={longRunningLabelKey(row)}
          />
        }
      />
    </div>
  );
});

export const BackgroundProcessesToastConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const isExpanded = useAppSelector(
    (state) => state.backgroundProcesses.isExpanded
  );
  const processes = useAppSelector(visibleBackgroundProcessesSelector);
  const longRunningRows = useAppSelector(selectLongRunningOperationRows);

  useEffect(() => {
    const unsubscribe = window.api.onSetProcessMonitorExpanded(
      (expanded: boolean) => {
        dispatch(setExpanded(expanded));
      }
    );
    return unsubscribe;
  }, [dispatch]);

  useEffect(() => {
    window.api.sendProcessesStateToConsole({ isExpanded, processes });
  }, [isExpanded, processes]);

  // Rows aren't named `process`: Emotion's array-css transform reads process.env.
  return isExpanded ? (
    <div css={toastContainerStyle}>
      {processes.map((row) => {
        const { progress } = row;
        const isFailed = row.status === ProcessStatus.FAILED;
        const isRunning = row.status === ProcessStatus.RUNNING;
        // A finishing clone is opening the repository it already wrote, which
        // a cancel would not undo.
        const isCancellable =
          isRunning &&
          CANCELLABLE_TYPES.has(row.baseType) &&
          progress?.phase !== "finishing";
        const label = row.messageKey
          ? t(row.messageKey, row.messageParams)
          : t("toast.defaultText", {
              processType: row.baseType.split("/").pop(),
            });
        return (
          <div
            key={row.id}
            css={[processStyle, isCancellable && cancellableProcessStyle]}
          >
            <ProgressIndicator
              css={[
                progressIndicatorStyle,
                isFailed && progressIndicatorErrorStyle,
                isCancellable && progressIndicatorCancellableStyle,
              ]}
              label={
                isRunning && row.startedAt !== undefined ? (
                  <ElapsedLabel
                    since={row.startedAt}
                    messageKey="toast.elapsed"
                    label={label}
                    minSeconds={LONG_RUNNING_THRESHOLD_MS / 1000}
                  />
                ) : (
                  label
                )
              }
              value={isFailed ? 100 : progress?.value}
              valueFormatter={isFailed ? hideProgressValue : undefined}
            />
            {isCancellable ? (
              <CancelProcessButton requestIds={row.requestIds} />
            ) : null}
            {progress ? (
              <Text css={progressDetailStyle} variant="uiSM" color="secondary">
                {progressDetail(progress, row.baseType, t)}
              </Text>
            ) : null}
            {isFailed ? (
              <div css={errorMessageStyle}>
                <ExclamationCircleIcon size={14} color="critical" />
                <Text
                  css={errorMessageTextStyle}
                  variant="uiSM"
                  color="critical"
                >
                  {row.errorMessage ?? t("toast.error")}
                </Text>
              </div>
            ) : null}
          </div>
        );
      })}
      {longRunningRows.map((row) => (
        <LongRunningOperationRow key={row.id} row={row} />
      ))}
      <ActivityRows />
    </div>
  ) : null;
};
