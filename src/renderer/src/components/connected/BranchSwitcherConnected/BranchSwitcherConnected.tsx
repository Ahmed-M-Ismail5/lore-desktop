// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  BranchIcon,
  Button,
  ChevronDownIcon,
  Counter,
  Text,
  themeVars,
  Tooltip,
} from "@epicgames/eds-react";
import { BranchPickerConnected } from "@renderer/components/connected/BranchPickerConnected";
import { Popover } from "@renderer/components/Popover";
import { openOperation } from "@renderer/observability/operation";
import { toOperationRef } from "@renderer/observability/operationRefs";
import { loreBranchSwitch } from "@renderer/state/actions/loreBranchSwitch";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  dispatchBranchListRefresh,
  branchListRefreshRule,
} from "@renderer/state/middlewares/branchListRefreshRules";
import { effectiveBranchFilterSelector } from "@renderer/state/selectors/branchFilterSelector";
import {
  lastLoadedRepositoryBranchesSelector,
  lastLoadedRepositoryBranchListNeedsRefetchSelector,
  lastLoadedRepositoryHasNoCompletedBranchListSelector,
  lastLoadedRepositoryIsListingBranchesSelector,
  noBranches,
} from "@renderer/state/selectors/lastLoadedRepositoryBranchesSelectedFileSelector";
import { lastLoadedRepositoryCurrentBranchHasStagedFilesSelector } from "@renderer/state/selectors/lastLoadedRepositoryCurrentBranchHasStagedFilesSelector";
import { lastLoadedRepositorySelectedBranchSelector } from "@renderer/state/selectors/lastLoadedRepositorySelectedBranchSelector";
import {
  lastLoadedRepositoryBranchListSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import { isCancellation } from "@renderer/utils/awaitLoreInvoke";
import { useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { CssProps } from "@renderer/theme/styles";

const buttonStyle: CssProps = {
  display: "flex",
  alignItems: "center",
};

const buttonPressedStyle: CssProps = {
  backgroundColor: themeVars.color.background.fill.subtle.press,
};

const buttonContentStyle: CssProps = { display: "flex", alignItems: "center" };

const textStyle: CssProps = {
  color: themeVars.color.foreground.accent,
};

const dotStyle: CssProps = {
  height: themeVars.size.dimension.px[4],
  width: themeVars.size.dimension.px[4],
  padding: 0,
  marginLeft: spacing(0.5),
};

const branchIconStyle: CssProps = {
  margin: spacing(0, 1.5),
  color: themeVars.color.foreground.accent,
};

const chevronIconStyle: CssProps = {
  margin: spacing(0, 1.5),
};

const popoverWrapperCss: CssProps = { width: "max-content" };

const popoverCss: CssProps = {
  width: "260px",
  padding: themeVars.size.dimension[4],
  border: `${themeVars.size.borderWidth[1]} solid ${themeVars.color.border.subdued}`,
};

export const BranchSwitcherConnected = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
  const currentBranch = useAppSelector(
    lastLoadedRepositorySelectedBranchSelector
  );
  const currentBranchHasStagedFiles = useAppSelector(
    lastLoadedRepositoryCurrentBranchHasStagedFilesSelector
  );

  const isSwitchingBranch = useAppSelector(
    (state) => state.branches.isSwitchingBranch
  );
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const hasNoCompletedList = useAppSelector(
    lastLoadedRepositoryHasNoCompletedBranchListSelector
  );
  const isListingBranches = useAppSelector(
    lastLoadedRepositoryIsListingBranchesSelector
  );
  const isColdListing = hasNoCompletedList && isListingBranches;
  // `listing` is also set for cache-served calls; only a running stream is loading.
  const isListingRemote = useAppSelector(
    (state) =>
      !!lastLoadedRepositoryBranchListSelector(state)
        ?.activeBranchListCommandIds?.remote
  );
  const branches = useAppSelector((state) =>
    isPopoverOpen && !hasNoCompletedList
      ? lastLoadedRepositoryBranchesSelector(state, false, true)
      : noBranches
  );
  const branchListNeedsRefetch = useAppSelector(
    lastLoadedRepositoryBranchListNeedsRefetchSelector
  );
  const pickerFilter = useAppSelector(effectiveBranchFilterSelector);

  const pickerBranches = useMemo(
    () => ({
      local: pickerFilter.local ? branches.local : noBranches.local,
      remote: branches.remote,
    }),
    [branches, pickerFilter.local]
  );

  const handlePopoverToggle = useCallback(
    (internalOpen: boolean) => {
      setIsPopoverOpen(internalOpen);
      if (!internalOpen) {
        return;
      }
      if (!branchListNeedsRefetch || !repositoryId || !repositoryPath) return;

      // Opening is this dropdown's only refetch trigger: a first fetch that
      // failed or was cancelled would otherwise strand the list. Non-forced,
      // so loreQueue joins an in-flight read or serves its cached result.
      //
      // showProgress also buys the middleware's FAILED toast and banner — a
      // silent failure here reads as a bug with no explanation.
      dispatchBranchListRefresh(
        dispatch,
        { id: repositoryId, repositoryPath },
        branchListRefreshRule("view"),
        { showProgress: true }
      );
    },
    [branchListNeedsRefetch, dispatch, repositoryId, repositoryPath]
  );

  const triggerRef = useRef<HTMLButtonElement>(null);

  // The search input unmounts on close and Popover does not restore focus.
  const closePopover = useCallback(() => {
    handlePopoverToggle(false);
    triggerRef.current?.focus();
  }, [handlePopoverToggle]);

  const onBranchClick = useCallback(
    async (branch: LoreBranchListEntryEventData) => {
      if (repositoryId && repositoryPath) {
        const operation = openOperation("switchBranch", "user");
        try {
          handlePopoverToggle(false);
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
    [dispatch, handlePopoverToggle, repositoryId, repositoryPath]
  );

  const currentBranchId = currentBranch?.id;

  return (
    <Popover
      open={isPopoverOpen}
      verticalOffset={4}
      onOpenChange={(internalOpen) => {
        handlePopoverToggle(internalOpen);
      }}
      wrapperCss={popoverWrapperCss}
      rootCss={popoverCss}
      trigger={
        <Tooltip
          label={t("branches.cta.tooltip.stagedFiles")}
          disabled={!currentBranchHasStagedFiles}
        >
          <Button
            ref={triggerRef}
            css={[buttonStyle, isPopoverOpen && buttonPressedStyle]}
            variant="ghost"
            icon={<BranchIcon size={16} css={branchIconStyle} />}
            disabled={!!currentBranchHasStagedFiles || isSwitchingBranch}
            size="sm"
          >
            <div css={buttonContentStyle}>
              <Text variant="uiSM" css={textStyle}>
                {currentBranch?.name}
              </Text>
              {currentBranchHasStagedFiles && (
                <Counter
                  dot
                  value=""
                  dotLabel="branch-has-staged-changes"
                  css={dotStyle}
                />
              )}
              <ChevronDownIcon css={chevronIconStyle} size={12} />
            </div>
          </Button>
        </Tooltip>
      }
    >
      {isPopoverOpen ? (
        <BranchPickerConnected
          branches={pickerBranches}
          currentBranchId={currentBranchId}
          isLoading={isColdListing}
          isListingRemote={isListingRemote}
          showFilterChips
          onSelect={onBranchClick}
          onEscape={closePopover}
        />
      ) : null}
    </Popover>
  );
};
