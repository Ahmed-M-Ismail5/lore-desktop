// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowUpLeftArrowDownRightCollideIcon,
  BranchIcon,
  CheckCircleIcon,
  CommitIcon,
  EDSProvider,
  ExclamationTriangleIcon,
  highDensityThemeClass,
  IconButton,
  MergeIcon,
  ProgressIndicator,
  SlidersHorizontalIcon,
  Text,
  themeVars,
  Tooltip,
  TrashIcon,
} from "@epicgames/eds-react";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { confirmAndArchiveBranch } from "@renderer/state/actions/confirmAndArchiveBranch";
import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "@renderer/state/actions/confirmationDialog";
import { loreBranchDiff } from "@renderer/state/actions/loreBranchDiff";
import { loreBranchMerge } from "@renderer/state/actions/loreBranchMerge";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import {
  endMergeFlow,
  tryBeginMergeFlow,
} from "@renderer/state/actions/mergeFlowGuard";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryHasConflictsSelector } from "@renderer/state/selectors/lastLoadedRepositoryHasConflictsSelector";
import { lastLoadedRepositorySelectedBranchSelector } from "@renderer/state/selectors/lastLoadedRepositorySelectedBranchSelector";
import {
  lastLoadedRepositoryDefaultBranchIdSelector,
  lastLoadedRepositoryDefaultBranchNameSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { setMergingBranch } from "@renderer/state/slices/branchesSlice";
import { patchConfirmationDialogState } from "@renderer/state/slices/confirmationDialogSlice";
import { selectRevisionsBranch } from "@renderer/state/slices/revisionsSlice";
import { spacing } from "@renderer/theme/spacing";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { isDefaultBranch } from "@renderer/utils/sortBranchList";
import {
  buildBranchCreateUrl,
  buildConflictsUrl,
  buildFileBrowserUrl,
  buildRevisionsUrl,
} from "@renderer/utils/urlHelpers";
import { useCallback, useRef } from "react";
import { Trans, useTranslation } from "react-i18next";
import { push } from "redux-first-history";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { ILoreBranchExtended } from "@renderer/components/BranchListItem";
import type { CssProps } from "@renderer/theme/styles";
import type React from "react";

const mergeDialogPrimaryTextStyle: CssProps = {
  marginBottom: themeVars.size.dimension[12],
};

const mergeDialogWarningTextStyle: CssProps = {
  display: "flex",
  gap: themeVars.size.dimension[8],
  alignItems: "flex-start",
  "& > svg": {
    marginTop: themeVars.size.dimension[4],
  },
};

const ctaRowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  flexWrap: "nowrap",
};

const iconButtonStyle: CssProps = {
  margin: spacing(0, 1),
  width: themeVars.size.dimension.px[24],
  height: themeVars.size.dimension.px[24],
};

export interface BranchListItemCTAProps {
  branch: LoreBranchListEntryEventData;
  branchingDisabled?: boolean;
}

export const BranchListItemCTAConnected = ({
  branch,
  branchingDisabled,
}: BranchListItemCTAProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const defaultBranchId = useAppSelector(
    lastLoadedRepositoryDefaultBranchIdSelector
  );
  const defaultBranchName = useAppSelector(
    lastLoadedRepositoryDefaultBranchNameSelector
  );

  const currentBranch = useAppSelector(
    lastLoadedRepositorySelectedBranchSelector
  );
  const hasConflicts = useAppSelector(lastLoadedRepositoryHasConflictsSelector);
  const isSwitchingBranch = useAppSelector(
    (state) => state.branches.isSwitchingBranch
  );

  // Latest dialog open-state, readable inside async handlers.
  const confirmationDialogOpen = useAppSelector(
    (state) => state.confirmationDialog.open
  );
  const confirmationDialogOpenRef = useRef(confirmationDialogOpen);
  confirmationDialogOpenRef.current = confirmationDialogOpen;

  const handleBranchCreate = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.blur();
      if (repositoryId) {
        dispatch(push(buildBranchCreateUrl(repositoryId, branch.name)));
      }
    },
    [branch, dispatch, repositoryId]
  );

  const isCurrent = branch.id === currentBranch?.id;

  const handleArchive = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.blur();
      void dispatch(confirmAndArchiveBranch({ branchName: branch.name }))
        .unwrap()
        .catch((error) => {
          console.error((error as Error).message ?? String(error));
        });
    },
    [branch.name, dispatch]
  );

  const archiveButtonTooltipLabel = t(
    isDefaultBranch(branch, defaultBranchId, defaultBranchName)
      ? "branches.cta.tooltip.cannotArchiveProtected"
      : isCurrent
        ? "branches.cta.tooltip.cannotArchiveCurrent"
        : "branches.cta.tooltip.archive"
  );

  const branchRemoteRevision = (branch as ILoreBranchExtended).remoteRevision;
  const handleMerge = useCallback(
    async (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.blur();
      const dialogPrimaryText = (
        <Text variant="paragraphMD" css={mergeDialogPrimaryTextStyle}>
          <Trans
            i18nKey="branches.dialog.merge.primaryText"
            t={t}
            values={{
              selectedBranch: branch.name,
              currentBranch: currentBranch?.name,
            }}
            components={{
              strong: <strong></strong>,
            }}
          />
        </Text>
      );

      const renderResult = (
        diffResult: { conflictsCount: number } | undefined
      ) => {
        const conflictsCount = diffResult?.conflictsCount ?? 0;
        return {
          content: (
            <div>
              {dialogPrimaryText}
              {diffResult ? (
                <div css={mergeDialogWarningTextStyle}>
                  {conflictsCount ? (
                    <>
                      <ArrowUpLeftArrowDownRightCollideIcon
                        color="warning"
                        size={16}
                      />
                      <Text variant="paragraphMD">
                        <Trans
                          i18nKey="branches.dialog.merge.warningText"
                          t={t}
                          values={{
                            count: conflictsCount,
                            selectedBranch: branch.name,
                            currentBranch: currentBranch?.name,
                          }}
                          components={{
                            strong: <strong></strong>,
                          }}
                        />
                      </Text>
                    </>
                  ) : (
                    <>
                      <CheckCircleIcon color="success" size={16} />
                      <Text variant="paragraphMD">
                        {t("branches.dialog.merge.noConflicts")}
                      </Text>
                    </>
                  )}
                </div>
              ) : null}
            </div>
          ),
          confirmButtonText: conflictsCount
            ? t("branches.dialog.button.mergeAndResolve")
            : t("branches.dialog.button.merge"),
          confirmButtonVariant: conflictsCount
            ? ("critical" as const)
            : ("cta" as const),
        };
      };

      if (!repositoryId || !repositoryPath || !currentBranch) return;
      if (!tryBeginMergeFlow()) return;
      try {
        const diff = dispatch(
          loreBranchDiff({
            repositoryId,
            repositoryPath,
            source: branch.name,
            target: currentBranch.name,
            sourceTip: branch.latest
              ? `${branch.latest}|${branchRemoteRevision ?? ""}`
              : undefined,
            targetTip: currentBranch.latest,
          })
        );
        const diffOutcome = diff.unwrap().then(
          (result) => ({ result }),
          (error: unknown) => ({ error })
        );

        // Merge is enabled while the diff runs; confirming early waits for it
        // below, because the conflict count routes the merge.
        const dialog = dispatch(
          confirmationDialog({
            title: t("branches.dialog.merge.title"),
            content: (
              <div>
                {dialogPrimaryText}
                <ProgressIndicator
                  label={t("branches.dialog.merge.checkingMergeability")}
                  variant="circular"
                />
              </div>
            ),
            confirmButtonText: t("branches.dialog.button.merge"),
            isLoading: false,
          })
        );

        let dialogSettled = false;
        void dialog.then(() => {
          dialogSettled = true;
        });
        // The update keeps the dialog's own onCancel/onConfirm, which resolve it.
        void diffOutcome.then((outcome) => {
          if (dialogSettled || !confirmationDialogOpenRef.current) return;
          if ("error" in outcome) {
            if (isCancellation(outcome.error)) {
              dispatch(patchConfirmationDialogState(renderResult(undefined)));
              return;
            }
            dispatch(
              patchConfirmationDialogState({
                content: (
                  <div>
                    {dialogPrimaryText}
                    <div css={mergeDialogWarningTextStyle}>
                      <ExclamationTriangleIcon color="critical" size={16} />
                      <Text variant="paragraphMD" color="critical">
                        {(outcome.error as Error).message ??
                          String(outcome.error)}
                      </Text>
                    </div>
                  </div>
                ),
              })
            );
            return;
          }
          dispatch(patchConfirmationDialogState(renderResult(outcome.result)));
        });

        const dialogResult = await dialog.unwrap();
        if (dialogResult.response !== ConfirmationDialogResponse.CONFIRM) {
          // Abandons the check; the diff's worker is killed.
          diff.abort();
          return;
        }

        const outcome = await diffOutcome;
        // A failed check lets the merge proceed; the merge itself surfaces any
        // real problem.
        if ("error" in outcome && !isCancellation(outcome.error)) {
          console.error(
            (outcome.error as Error).message ?? String(outcome.error)
          );
        }
        const conflictsCount =
          "result" in outcome ? (outcome.result?.conflictsCount ?? 0) : 0;

        try {
          dispatch(
            setMergingBranch({
              isMerging: true,
              expectedConflictsCount: conflictsCount,
            })
          );
          if (conflictsCount > 0) {
            dispatch(push(buildConflictsUrl(repositoryId)));
          } else {
            dispatch(
              push(buildFileBrowserUrl(repositoryId, currentBranch.name, ""))
            );
          }

          await dispatch(
            loreBranchMerge({
              repositoryId,
              repositoryPath,
              branch: branch.name,
              showProgress: true,
              message: t("branches.cta.merge.defaultMessage", {
                branch: branch.name,
                currentBranch: currentBranch.name,
              }),
            })
          ).unwrap();
        } catch (error) {
          console.error((error as Error).message ?? String(error));
        }
      } finally {
        endMergeFlow();
      }
    },
    [
      branch.name,
      branch.latest,
      branchRemoteRevision,
      currentBranch,
      dispatch,
      repositoryId,
      repositoryPath,
      t,
    ]
  );

  const mergeButtonTooltipLabelKey =
    branch.name === currentBranch?.name
      ? "branches.cta.tooltip.cannotMergeIntoItself"
      : hasConflicts
        ? "branches.cta.tooltip.cannotMergeWithConflicts"
        : "branches.cta.tooltip.merge";

  const handleSwitch = useCallback(
    async (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.blur();
      if (repositoryId && repositoryPath) {
        const operation = openOperation("switchBranch", "user");
        try {
          await dispatch(
            loreBranchSwitch({
              repositoryId,
              repositoryPath,
              branch: branch.name,
              showProgress: true,
              operation: toOperationRef(operation),
            })
          ).unwrap();
          operation.settle("ok");
        } catch (error) {
          operation.settle(isCancellation(error) ? "cancelled" : "error");
          console.error((error as Error).message ?? String(error));
        }
      }
    },
    [branch.name, dispatch, repositoryId, repositoryPath]
  );

  const handleViewRevisions = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>) => {
      e.currentTarget.blur();
      if (repositoryId) {
        dispatch(selectRevisionsBranch(branch.id));
        dispatch(push(buildRevisionsUrl(repositoryId)));
      }
    },
    [branch.id, dispatch, repositoryId]
  );

  return (
    <Text variant="listMD" css={ctaRowStyle}>
      <EDSProvider themeClass={highDensityThemeClass}>
        <Tooltip label={archiveButtonTooltipLabel}>
          <IconButton
            aria-label="archive"
            variant="ghost"
            icon={<TrashIcon />}
            onClick={handleArchive}
            round
            disabled={
              isDefaultBranch(branch, defaultBranchId, defaultBranchName) ||
              isCurrent
            }
            css={iconButtonStyle}
          />
        </Tooltip>
      </EDSProvider>
      <EDSProvider themeClass={highDensityThemeClass}>
        <Tooltip label={t("branches.cta.tooltip.viewRevisions")}>
          <IconButton
            aria-label="browse-revisions"
            variant="ghost"
            icon={<CommitIcon />}
            onClick={handleViewRevisions}
            round
            css={iconButtonStyle}
          />
        </Tooltip>
      </EDSProvider>
      <EDSProvider themeClass={highDensityThemeClass}>
        <Tooltip
          label={t(
            hasConflicts || branchingDisabled
              ? "branches.cta.tooltip.stagedFiles"
              : "branches.cta.tooltip.createNew"
          )}
        >
          <IconButton
            aria-label="create-branch"
            variant="ghost"
            icon={<BranchIcon />}
            onClick={handleBranchCreate}
            disabled={hasConflicts || branchingDisabled}
            round
            css={iconButtonStyle}
          />
        </Tooltip>
      </EDSProvider>
      <EDSProvider themeClass={highDensityThemeClass}>
        <Tooltip
          label={
            <Trans
              i18nKey={mergeButtonTooltipLabelKey}
              t={t}
              values={{
                branchName: currentBranch?.name,
              }}
            />
          }
        >
          <IconButton
            aria-label="merge"
            variant="ghost"
            icon={<MergeIcon />}
            onClick={handleMerge}
            round
            disabled={branch.name === currentBranch?.name || hasConflicts}
            css={iconButtonStyle}
          />
        </Tooltip>
      </EDSProvider>
      <EDSProvider themeClass={highDensityThemeClass}>
        <Tooltip
          label={t(
            hasConflicts
              ? "branches.cta.tooltip.stagedFiles"
              : "branches.cta.tooltip.switchBranch"
          )}
        >
          <IconButton
            aria-label="switch"
            variant="ghost"
            icon={<SlidersHorizontalIcon />}
            onClick={handleSwitch}
            round
            disabled={isCurrent || hasConflicts || isSwitchingBranch}
            css={iconButtonStyle}
          />
        </Tooltip>
      </EDSProvider>
    </Text>
  );
};
