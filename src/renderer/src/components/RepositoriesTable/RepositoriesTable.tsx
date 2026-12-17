// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  ArrowDownIcon,
  ArrowUpArrowDownVerticalIcon,
  ArrowUpIcon,
  Text,
  themeVars,
} from "@epicgames/eds-react";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { selectLocalCloneCountsByRepoId } from "@renderer/state/selectors/cloneCountsSelector";
import { selectRemoteServers } from "@renderer/state/selectors/remoteServersSelector";
import {
  getRepositoryEntryKey,
  toggleLocalFavorite,
  type SliceRepository,
} from "@renderer/state/slices/repositoriesSlice";
import { toggleRemoteFavorite } from "@renderer/state/slices/serversSlice";
import { spacing } from "@renderer/theme/spacing";
import {
  repositoriesTableColumnWidths,
  tableFirstRowStyle,
  tableLastRowStyle,
  tableRowStyle,
  type CssProps,
} from "@renderer/theme/styles";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Virtualizer } from "virtua";

import { getServerLabel, RepositoryRowContent } from "./RepositoryRowContent";
import { RepositoryRowSkeleton } from "./RepositoryRowSkeleton";

type SortId = "repository" | "server" | "lastUpdated" | "clones";
type SortOrder = "ascending" | "descending";

const wrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  height: "100%",
  overflow: "hidden",
};

const rowHoverStyle: CssProps = {
  "&:hover > *:last-child, &:focus-within > *:last-child": {
    opacity: 1,
  },
};

const cloningRowStyle: CssProps = {
  opacity: 0.5,
};

const scrollContainerStyle: CssProps = {
  flex: 1,
  minHeight: 0,
  overflowX: "auto",
  overflowY: "auto",
};

const tableStyle: CssProps = {
  // Size to content with a full-width floor: when the viewport has room the
  // table fills it and the repository (1fr) column expands; when content no
  // longer fits, the table grows past the viewport so the scroll container's
  // horizontal scrollbar engages instead of the columns compressing.
  width: "max-content",
  minWidth: "100%",
};

const headerRowStyle: CssProps = {
  display: "grid",
  alignItems: "center",
};

const rowsClipStyle: CssProps = {
  overflow: "hidden",
};

const rowsContainerStyle: CssProps = {
  background: themeVars.color.background.fill.faint,
  borderRadius: spacing(3),
};

const headerCellStyle: CssProps = {
  padding: spacing(2),
  display: "flex",
  alignItems: "center",
  gap: spacing(0.5),
  cursor: "pointer",
  userSelect: "none",
  color: themeVars.color.foreground.secondary,
};

const headerCellRightStyle: CssProps = {
  ...headerCellStyle,
  justifyContent: "flex-end",
};

const emptyStyle: CssProps = {
  padding: spacing(4),
  textAlign: "center",
  color: themeVars.color.foreground.secondary,
};

export type FavoriteScope = "local" | { serverUrl: string };

interface IRepositoriesTableProps {
  repos: SliceRepository[];
  onOpen?: (repo: SliceRepository) => void;
  onClone?: (repo: SliceRepository) => void;
  onDelete?: (repo: SliceRepository) => void;
  onOpenFolder?: (repo: SliceRepository) => void;
  onLocate?: (repo: SliceRepository) => void;
  onReclone?: (repo: SliceRepository) => void;
  onRemove?: (repo: SliceRepository) => void;
  reposLoading?: boolean;
  skeletonRowCount?: number;
  emptyTitle?: string;
  showServerColumn?: boolean;
  showCloneCount?: boolean;
  favoriteScope?: FavoriteScope;
}

export const RepositoriesTable = memo(function RepositoriesTable({
  repos,
  onOpen,
  onClone,
  onDelete,
  onOpenFolder,
  onLocate,
  onReclone,
  onRemove,
  reposLoading = false,
  skeletonRowCount = 5,
  emptyTitle,
  showServerColumn = true,
  showCloneCount = false,
  favoriteScope,
}: IRepositoriesTableProps) {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const servers = useAppSelector(selectRemoteServers);
  const cloneCounts = useAppSelector(selectLocalCloneCountsByRepoId);
  const repoLastUpdated = useAppSelector(
    (state) => state.repositories.repoLastUpdated
  );

  const handleToggleFavorite = useCallback(
    (repo: SliceRepository) => {
      if (!favoriteScope) return;
      if (favoriteScope === "local") {
        dispatch(toggleLocalFavorite(getRepositoryEntryKey(repo)));
      } else {
        dispatch(
          toggleRemoteFavorite({
            serverUrl: favoriteScope.serverUrl,
            repoId: repo.id,
          })
        );
      }
    },
    [dispatch, favoriteScope]
  );
  const containerRef = useRef<HTMLDivElement>(null);
  const [sortId, setSortId] = useState<SortId>("lastUpdated");
  const [sortOrder, setSortOrder] = useState<SortOrder>("descending");
  const hasHoverActions =
    !!favoriteScope || !!onDelete || !!onOpenFolder || !!onLocate;

  const gridColumnsStyle = useMemo(() => {
    const w = repositoriesTableColumnWidths;
    const cols = [w.repository];
    if (showServerColumn) cols.push(w.server);
    if (onClone) cols.push(w.actions);
    cols.push(w.lastUpdated);
    if (hasHoverActions) cols.push(w.hoverActions);
    return { gridTemplateColumns: cols.join(" ") };
  }, [showServerColumn, onClone, hasHoverActions]);

  const handleSort = useCallback(
    (id: SortId) => {
      if (sortId === id) {
        setSortOrder((prev) =>
          prev === "ascending" ? "descending" : "ascending"
        );
      } else {
        setSortId(id);
        setSortOrder("descending");
      }
    },
    [sortId]
  );

  const sortedRepos = useMemo(() => {
    return [...repos].sort((a, b) => {
      // In-flight clones stay on top regardless of sort, where they're seen.
      if (!!a.isCloning !== !!b.isCloning) return a.isCloning ? -1 : 1;
      if (sortId === "repository") {
        const nameA = a.repositoryName.toLowerCase();
        const nameB = b.repositoryName.toLowerCase();
        return sortOrder === "ascending"
          ? nameA.localeCompare(nameB)
          : nameB.localeCompare(nameA);
      }
      if (sortId === "server") {
        const sA = getServerLabel(
          a.serverUrl,
          servers,
          a.isLocalOnly
        ).toLowerCase();
        const sB = getServerLabel(
          b.serverUrl,
          servers,
          b.isLocalOnly
        ).toLowerCase();
        return sortOrder === "ascending"
          ? sA.localeCompare(sB)
          : sB.localeCompare(sA);
      }
      if (sortId === "clones") {
        const cA = cloneCounts[a.id] ?? 0;
        const cB = cloneCounts[b.id] ?? 0;
        return sortOrder === "ascending" ? cA - cB : cB - cA;
      }
      // lastUpdated — rows with no timestamp stay at the bottom in both
      // directions, so each row moves at most once as its value lands.
      const tA = repoLastUpdated[getRepositoryEntryKey(a)]?.timestamp ?? null;
      const tB = repoLastUpdated[getRepositoryEntryKey(b)]?.timestamp ?? null;
      if (tA == null || tB == null) {
        if (tA != null) return -1;
        if (tB != null) return 1;
      } else if (tA !== tB) {
        return sortOrder === "ascending" ? tA - tB : tB - tA;
      }
      // Tie-break by name so the order is stable.
      const nameA = a.repositoryName.toLowerCase();
      const nameB = b.repositoryName.toLowerCase();
      return sortOrder === "ascending"
        ? nameA.localeCompare(nameB)
        : nameB.localeCompare(nameA);
    });
  }, [repos, servers, sortId, sortOrder, cloneCounts, repoLastUpdated]);

  const getSortIcon = (id: SortId) => {
    if (sortId !== id) return <ArrowUpArrowDownVerticalIcon size={20} />;
    return sortOrder === "ascending" ? (
      <ArrowUpIcon size={20} />
    ) : (
      <ArrowDownIcon size={20} />
    );
  };

  return (
    <div css={wrapperStyle}>
      <div ref={containerRef} css={scrollContainerStyle}>
        <div css={tableStyle}>
          <div css={[headerRowStyle, gridColumnsStyle]}>
            <div css={headerCellStyle} onClick={() => handleSort("repository")}>
              <Text variant="listMD" color="secondary">
                {t("repositories.table.repository")}
              </Text>
              {getSortIcon("repository")}
            </div>
            {showServerColumn && (
              <div
                css={headerCellRightStyle}
                onClick={() => handleSort("server")}
              >
                <Text variant="listMD" color="secondary">
                  {t("repositories.table.server")}
                </Text>
                {getSortIcon("server")}
              </div>
            )}
            {onClone &&
              (showCloneCount ? (
                <div css={headerCellStyle} onClick={() => handleSort("clones")}>
                  <Text variant="listMD" color="secondary">
                    {t("repositories.table.clones")}
                  </Text>
                  {getSortIcon("clones")}
                </div>
              ) : (
                <div />
              ))}
            <div
              css={headerCellRightStyle}
              onClick={() => handleSort("lastUpdated")}
            >
              <Text variant="listMD" color="secondary">
                {t("repositories.table.lastUpdated")}
              </Text>
              {getSortIcon("lastUpdated")}
            </div>
            {hasHoverActions && <div />}
          </div>
          {reposLoading ? (
            <div css={rowsClipStyle}>
              <div css={rowsContainerStyle}>
                {Array.from({ length: skeletonRowCount }).map((_, i) => (
                  <RepositoryRowSkeleton
                    key={`skeleton-${i}`}
                    isFirst={i === 0}
                    isLast={i === skeletonRowCount - 1}
                    showServerColumn={showServerColumn}
                    hasCloneColumn={!!onClone}
                    hasCloneCountColumn={showCloneCount}
                    hasHoverActionsColumn={hasHoverActions}
                    rowCss={[tableRowStyle, gridColumnsStyle]}
                  />
                ))}
              </div>
            </div>
          ) : sortedRepos.length === 0 ? (
            <div css={emptyStyle}>
              <Text variant="inherit">
                {emptyTitle ?? t("repositories.local.empty")}
              </Text>
            </div>
          ) : (
            <div css={rowsClipStyle}>
              <div css={rowsContainerStyle}>
                <Virtualizer scrollRef={containerRef}>
                  {sortedRepos.map((repo, index) => (
                    <div
                      key={getRepositoryEntryKey(repo)}
                      css={[
                        tableRowStyle,
                        gridColumnsStyle,
                        hasHoverActions && rowHoverStyle,
                        repo.isCloning && cloningRowStyle,
                        index === 0 && tableFirstRowStyle,
                        index === sortedRepos.length - 1 && tableLastRowStyle,
                      ]}
                    >
                      <RepositoryRowContent
                        repo={repo}
                        servers={servers}
                        isFavorite={!!repo.isFavorite}
                        cloneCount={
                          showCloneCount
                            ? (cloneCounts[repo.id] ?? 0)
                            : undefined
                        }
                        lastUpdated={
                          repoLastUpdated[getRepositoryEntryKey(repo)]
                            ?.timestamp
                        }
                        onToggleFavorite={
                          favoriteScope ? handleToggleFavorite : undefined
                        }
                        onOpen={onOpen}
                        onClone={onClone}
                        onDelete={onDelete}
                        onOpenFolder={onOpenFolder}
                        onLocate={onLocate}
                        onReclone={onReclone}
                        onRemove={onRemove}
                        showServerColumn={showServerColumn}
                      />
                    </div>
                  ))}
                </Virtualizer>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
