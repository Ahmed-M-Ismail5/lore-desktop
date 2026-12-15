// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { SearchInput, Tag, Text, themeVars } from "@epicgames/eds-react";
import { BranchesListConnected } from "@renderer/components/connected/BranchesListConnected";
import { BranchFilterChipsConnected } from "@renderer/components/connected/BranchFilterChipsConnected";
import { NewBranchButtonConnected } from "@renderer/components/connected/NewBranchButtonConnected";
import { ReloadBranchesButtonConnected } from "@renderer/components/connected/ReloadBranchesButtonConnected";
import { useDebouncedSearch } from "@renderer/hooks/useDebouncedSearch";
import { useFocusOnClear } from "@renderer/hooks/useFocusOnClear";
import { repositoryContentStyle } from "@renderer/layouts/RepositoryRouteLayout";
import { searchInputStyle } from "@renderer/pages/repositoriesShared";
import { useAppSelector } from "@renderer/state/hooks";
import { lastLoadedRepositoryFilteredBranchesSelector } from "@renderer/state/selectors/lastLoadedRepositoryCombinedBranches";
import { lastLoadedRepositorySelectedBranchSelector } from "@renderer/state/selectors/lastLoadedRepositorySelectedBranchSelector";
import {
  lastLoadedRepositoryIdSelector,
  lastLoadedRepositoryRepositoryPathSelector,
} from "@renderer/state/selectors/lastLoadedRepositorySelector";
import { spacing } from "@renderer/theme/spacing";
import {
  alignedItemsWithSpacingStyle,
  layoutColumnStyle,
} from "@renderer/theme/styles";
import { filterBranchesByName } from "@renderer/utils/filterBranchesByName";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Outlet } from "react-router-dom";

import type { CssProps } from "@renderer/theme/styles";

const branchesHeaderWrapperStyle: CssProps = {
  margin: spacing(3, 2, 0),
  display: "flex",
  justifyContent: "space-between",
  alignItems: "center",
  flexGrow: 0,
};
const BRANCH_SEARCH_DEBOUNCE_MS = 250;

const FILTER_LOCATIONS = ["local", "remote", "archived"] as const;

const branchesFilterWrapperStyle: CssProps = {
  padding: spacing(2, 2, 0),
  display: "flex",
  alignItems: "center",
  gap: spacing(2),
  flexWrap: "wrap",
  // Fixed height so the status row appearing never shifts the list offset.
  minHeight: themeVars.size.dimension.px[32],
};
const branchesListWrapperStyle: CssProps = {
  flexGrow: 1,
};

export const RepositoryBranchesPage = () => {
  const { t } = useTranslation();
  const headerRef = useRef<HTMLDivElement>(null);
  const [scrollElement, setScrollElement] = useState<HTMLDivElement | null>(
    null
  );
  const currentBranch = useAppSelector(
    lastLoadedRepositorySelectedBranchSelector
  );
  const repositoryId = useAppSelector(lastLoadedRepositoryIdSelector);
  const repositoryPath = useAppSelector(
    lastLoadedRepositoryRepositoryPathSelector
  );
  const repositoryKey =
    repositoryId && repositoryPath
      ? `${repositoryId}\n${repositoryPath}`
      : (repositoryPath ?? repositoryId ?? undefined);
  const filteredBranches = useAppSelector(
    lastLoadedRepositoryFilteredBranchesSelector
  );
  const { searchValue, searchQuery, handleSearchChange, handleSearchClear } =
    useDebouncedSearch(BRANCH_SEARCH_DEBOUNCE_MS, repositoryKey);
  const { inputProps: searchInputProps, handleClear: handleFocusClear } =
    useFocusOnClear(handleSearchClear);
  // Follows the Repositories pages: the badge counts what the filters and the
  // search leave visible.
  const searchedBranches = useMemo(
    () => filterBranchesByName(filteredBranches, searchQuery),
    [filteredBranches, searchQuery]
  );
  const liveCount = useMemo(
    () => searchedBranches.filter((branch) => !branch.isArchived).length,
    [searchedBranches]
  );

  const contentStyle = useMemo(
    () => [repositoryContentStyle, layoutColumnStyle],
    []
  );

  return (
    <div ref={setScrollElement} css={contentStyle}>
      <div ref={headerRef}>
        <header css={branchesHeaderWrapperStyle}>
          <div css={alignedItemsWithSpacingStyle}>
            <Text variant="headingMD">{t("branches")}</Text>
            {!!liveCount && <Tag label={String(liveCount)} />}
            <ReloadBranchesButtonConnected />
          </div>
          <NewBranchButtonConnected />
        </header>
        <div css={branchesFilterWrapperStyle}>
          <BranchFilterChipsConnected locations={FILTER_LOCATIONS} />
          <SearchInput
            variant="lowEmphasis"
            size="sm"
            label={t("branches.search.placeholder")}
            clearLabel={t("branches.search.clear")}
            value={searchValue}
            onChange={handleSearchChange}
            onClear={handleFocusClear}
            inputProps={searchInputProps}
            css={searchInputStyle}
          />
        </div>
      </div>
      <div css={branchesListWrapperStyle}>
        <BranchesListConnected
          marginRef={headerRef}
          scrollElement={scrollElement}
          currentBranch={currentBranch}
          searchQuery={searchQuery}
          searchedBranches={searchedBranches}
        />
      </div>
      <Outlet />
    </div>
  );
};
