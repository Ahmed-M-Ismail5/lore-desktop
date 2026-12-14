// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowUpLeftArrowDownRightCollideIcon,
  CheckCircleIcon,
  InfoCircleIcon,
  ProgressIndicator,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { createAsyncThunk } from "@reduxjs/toolkit";
import i18n from "@renderer/utils/i18n";
import { buildConflictsUrl } from "@renderer/utils/urlHelpers";
import { Trans } from "react-i18next";
import { push } from "redux-first-history";

import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "./confirmationDialog";
import { loreBranchDiff } from "./loreBranchDiff";
import { loreBranchMerge } from "./loreBranchMerge";
import { endMergeFlow, tryBeginMergeFlow } from "./mergeFlowGuard";
import { lastLoadedRepositoryBaseBranchesSelector } from "../selectors/lastLoadedRepositoryCombinedBranches";
import { lastLoadedRepositorySelectedBranchSelector } from "../selectors/lastLoadedRepositorySelectedBranchSelector";
import { lastLoadedRepositorySelector } from "../selectors/lastLoadedRepositorySelector";
import { setMergingBranch } from "../slices/branchesSlice";
import { patchConfirmationDialogState } from "../slices/confirmationDialogSlice";

import type { RootState } from "../store";
import type { ILoreBranchExtended } from "@renderer/components/BranchListItem";
import type { CssProps } from "@renderer/theme/styles";

// Shared by the branch-list CTA and the branch-explorer bridge. Lore merges
// into the synced branch, so the target is the selected branch, not a caller arg.
export interface ConfirmAndMergeBranchArgs {
  branchName: string;
}

const primaryTextStyle: CssProps = {
  marginBottom: themeVars.size.dimension[12],
};

const statusTextStyle: CssProps = {
  display: "flex",
  gap: themeVars.size.dimension[8],
  alignItems: "flex-start",
  "& > svg": {
    marginTop: themeVars.size.dimension[4],
  },
};

export const confirmAndMergeBranch = createAsyncThunk<
  void,
  ConfirmAndMergeBranchArgs,
  { state: RootState }
>(
  "lore/confirmAndMergeBranch",
  async ({ branchName }, { dispatch, getState }) => {
    const t = i18n.t;
    const currentBranch =
      lastLoadedRepositorySelectedBranchSelector(getState());
    const repository = lastLoadedRepositorySelector(getState());
    if (!currentBranch || !repository) return;
    if (!tryBeginMergeFlow()) return;
    try {
      const primaryText = (
        <Text variant="paragraphMD" css={primaryTextStyle}>
          <Trans
            i18nKey="branches.dialog.merge.primaryText"
            t={t}
            values={{
              selectedBranch: branchName,
              currentBranch: currentBranch.name,
            }}
            components={{ strong: <strong></strong> }}
          />
        </Text>
      );

      const renderResult = (
        diffResult: { conflictsCount: number; changesCount: number } | undefined
      ) => {
        const conflictsCount = diffResult?.conflictsCount ?? 0;
        const hasConflicts = conflictsCount > 0;
        // Nothing to merge when the source brings no changes and no conflicts (a
        // conflict counts as a conflict, not a change). Merge still runs on
        // confirm and lore records an empty commit, so the prompt says as much.
        const nothingToMerge =
          diffResult?.changesCount === 0 && conflictsCount === 0;

        const statusLine = nothingToMerge ? (
          <>
            <InfoCircleIcon color="secondary" size={16} />
            <Text variant="paragraphMD">
              {t("branches.dialog.merge.nothingToMerge")}
            </Text>
          </>
        ) : hasConflicts ? (
          <>
            <ArrowUpLeftArrowDownRightCollideIcon color="warning" size={16} />
            <Text variant="paragraphMD">
              <Trans
                i18nKey="branches.dialog.merge.warningText"
                t={t}
                values={{
                  count: conflictsCount,
                  selectedBranch: branchName,
                  currentBranch: currentBranch.name,
                }}
                components={{ strong: <strong></strong> }}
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
        );

        // Nothing-to-merge: lore lands an empty commit on the current branch, so
        // the prompt describes that rather than claiming a merge.
        const promptText = nothingToMerge ? (
          <Text variant="paragraphMD" css={primaryTextStyle}>
            <Trans
              i18nKey="branches.dialog.merge.emptyCommitText"
              t={t}
              values={{ currentBranch: currentBranch.name }}
              components={{ strong: <strong></strong> }}
            />
          </Text>
        ) : (
          primaryText
        );

        return {
          content: (
            <div>
              {promptText}
              {diffResult ? (
                <div css={statusTextStyle}>{statusLine}</div>
              ) : null}
            </div>
          ),
          confirmButtonText: hasConflicts
            ? t("branches.dialog.button.mergeAndResolve")
            : t("branches.dialog.button.merge"),
          confirmButtonVariant: hasConflicts
            ? ("critical" as const)
            : ("cta" as const),
        };
      };

      const sourceBranch = lastLoadedRepositoryBaseBranchesSelector(
        getState()
      ).find((b) => b.name === branchName);
      const sourceTip = sourceBranch?.latest
        ? `${sourceBranch.latest}|${(sourceBranch as ILoreBranchExtended).remoteRevision ?? ""}`
        : undefined;
      const diff = dispatch(
        loreBranchDiff({
          repositoryId: repository.id,
          repositoryPath: repository.repositoryPath,
          source: branchName,
          target: currentBranch.name,
          sourceTip,
          targetTip: currentBranch.latest,
        })
      );
      // A failed check lets the user proceed; the merge itself surfaces any real problem.
      const diffOutcome = diff.unwrap().catch(() => undefined);

      // Merge is enabled while lore computes the diff: confirming early waits for
      // the result below, because the conflict count routes the merge.
      const dialog = dispatch(
        confirmationDialog({
          title: t("branches.dialog.merge.title"),
          content: (
            <div>
              {primaryText}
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
      void diffOutcome.then((result) => {
        if (dialogSettled || !getState().confirmationDialog.open) return;
        dispatch(patchConfirmationDialogState(renderResult(result)));
      });

      const dialogResult = await dialog.unwrap();
      if (dialogResult.response !== ConfirmationDialogResponse.CONFIRM) {
        // Abandons the check; the diff's worker is killed.
        diff.abort();
        return;
      }

      const diffResult = await diffOutcome;
      const conflictsCount = diffResult?.conflictsCount ?? 0;
      const hasConflicts = conflictsCount > 0;

      // Conflicts route to the resolver (branch-list flow); a clean merge stays
      // in the explorer and the graph redraws reactively.
      if (hasConflicts) {
        dispatch(
          setMergingBranch({
            isMerging: true,
            expectedConflictsCount: conflictsCount,
          })
        );
        dispatch(push(buildConflictsUrl(repository.id)));
      }

      await dispatch(
        loreBranchMerge({
          repositoryId: repository.id,
          repositoryPath: repository.repositoryPath,
          branch: branchName,
          showProgress: true,
          message: t("branches.cta.merge.defaultMessage", {
            branch: branchName,
            currentBranch: currentBranch.name,
          }),
        })
      ).unwrap();
    } finally {
      endMergeFlow();
    }
  }
);
