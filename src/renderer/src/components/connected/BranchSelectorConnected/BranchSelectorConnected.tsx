// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  buttonClasses,
  ChevronDownIcon,
  Text,
  Toggle,
  themeVars,
} from "@epicgames/eds-react";
import { BranchPickerConnected } from "@renderer/components/connected/BranchPickerConnected";
import { Popover } from "@renderer/components/Popover";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  dispatchBranchListRefresh,
  branchListRefreshRule,
} from "@renderer/state/middlewares/branchListRefreshRules";
import { branchFilterSelector } from "@renderer/state/selectors/branchFilterSelector";
import {
  lastLoadedRepositoryBranchesSelector,
  lastLoadedRepositoryHasNoCompletedBranchListSelector,
  lastLoadedRepositoryIsListingBranchesSelector,
  noBranches,
} from "@renderer/state/selectors/lastLoadedRepositoryBranchesSelectedFileSelector";
import {
  lastLoadedRepositoryBranchListSelector,
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryIsLocalOnlySelector,
  lastLoadedRepositoryLocalBranchesSelector,
  lastLoadedRepositoryRemoteBranchesSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { setBranchFilter } from "@renderer/state/slices/globalSlice";
import { spacing } from "@renderer/theme/spacing";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";
import type { CssProps } from "@renderer/theme/styles";

const selectorRowStyle: CssProps = {
  display: "flex",
  alignItems: "flex-end",
  gap: spacing(2),
};

const fieldStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(1),
};

const labelStyle: CssProps = {
  color: themeVars.color.foreground.secondary,
};

const TRIGGER_WIDTH = "450px";

// EDS centres the label span; let it fill the trigger so the name sits left
// and the end icon stays pinned right, and ellipsize long branch names.
const buttonStyle: CssProps = {
  width: TRIGGER_WIDTH,
  [`& .${buttonClasses.label}`]: {
    flex: 1,
    minWidth: 0,
    textAlign: "start",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
};

const buttonOpenStyle: CssProps = {
  backgroundColor: themeVars.color.background.fill.subtle.press,
};

const popoverWrapperCss: CssProps = { width: "max-content" };

const popoverCss: CssProps = {
  width: TRIGGER_WIDTH,
  padding: themeVars.size.dimension[4],
  border: `${themeVars.size.borderWidth[1]} solid ${themeVars.color.border.subdued}`,
};

// The row aligns to the field's bottom; this centres the shorter toggle on the button.
const remoteToggleStyle: CssProps = { marginBottom: spacing(0.5) };

interface IBranchesSelectorConnectedProps {
  selectedBranchId?: string | null;
  onBranchChange?: (branchId: string) => void;
}

export const BranchSelectorConnected = ({
  selectedBranchId,
  onBranchChange,
}: IBranchesSelectorConnectedProps) => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const [isPopoverOpen, setIsPopoverOpen] = useState(false);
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
  // `listing` is also set for cache-served calls; only a running stream is loading.
  const isListingRemote = useAppSelector(
    (state) =>
      !!lastLoadedRepositoryBranchListSelector(state)
        ?.activeBranchListCommandIds?.remote
  );
  const branches = useAppSelector((state) =>
    hasNoCompletedList || !isPopoverOpen
      ? noBranches
      : lastLoadedRepositoryBranchesSelector(state, false, true)
  );
  const isRemoteOn = useAppSelector(
    (state) => branchFilterSelector(state).remote
  );
  const isLocalOnly = useAppSelector(lastLoadedRepositoryIsLocalOnlySelector);
  const offersRemote = !!repositoryId && !isLocalOnly;
  const onToggleRemote = useCallback(
    (remote: boolean) => {
      dispatch(setBranchFilter({ remote }));
    },
    [dispatch]
  );
  // Resolve the trigger label from unfiltered branch maps so turning Remote off
  // does not blank out a still-selected remote branch.
  const selectedBranchName = useAppSelector((state) => {
    if (!selectedBranchId || hasNoCompletedList) {
      return null;
    }
    const branch =
      lastLoadedRepositoryLocalBranchesSelector(state)?.[selectedBranchId] ??
      lastLoadedRepositoryRemoteBranchesSelector(state)?.[selectedBranchId];
    return branch && branch.category !== "personal" ? branch.name : null;
  });

  useEffect(() => {
    if (repositoryId && repositoryPath) {
      dispatchBranchListRefresh(
        dispatch,
        { id: repositoryId, repositoryPath },
        branchListRefreshRule("view")
      );
    }
  }, [dispatch, repositoryId, repositoryPath]);

  const onSelect = useCallback(
    (branch: LoreBranchListEntryEventData) => {
      setIsPopoverOpen(false);
      onBranchChange?.(branch.id);
    },
    [onBranchChange]
  );

  return (
    <div css={selectorRowStyle}>
      <div css={fieldStyle}>
        <Text variant="uiSM" css={labelStyle}>
          {t("branch")}
        </Text>
        <Popover
          open={isPopoverOpen}
          verticalOffset={4}
          onOpenChange={setIsPopoverOpen}
          wrapperCss={popoverWrapperCss}
          rootCss={popoverCss}
          trigger={
            <Button
              variant="solid"
              size="md"
              css={[buttonStyle, isPopoverOpen && buttonOpenStyle]}
              icon={<ChevronDownIcon />}
              iconPosition="end"
              aria-haspopup="listbox"
              aria-expanded={isPopoverOpen}
            >
              {selectedBranchName ?? "-"}
            </Button>
          }
        >
          {isPopoverOpen ? (
            <BranchPickerConnected
              branches={branches}
              currentBranchId={selectedBranchId}
              isLoading={hasNoCompletedList && isListingBranches}
              isListingRemote={isListingRemote}
              onSelect={onSelect}
            />
          ) : null}
        </Popover>
      </div>
      {offersRemote && (
        <Toggle
          size="sm"
          css={remoteToggleStyle}
          label={t("branches.remote")}
          selected={isRemoteOn}
          onChange={onToggleRemote}
        />
      )}
    </div>
  );
};
