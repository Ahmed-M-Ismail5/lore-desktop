// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Accordion,
  Button,
  ChevronLeftToVerticalLineIcon,
  ChevronRightFromVerticalLineIcon,
  SquareGrid2x2Icon,
  Divider,
  StarIcon,
  Text,
  themeVars,
  Tooltip,
  UserGroupIcon,
  UserIcon,
} from "@epicgames/eds-react";
import { type SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import { spacing } from "@renderer/theme/spacing";
import { type CssProps } from "@renderer/theme/styles";
import { memo, useCallback, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

export type FilterType = "all" | "favorites" | "personal" | { orgName: string };

const MENU_ICON_SIZE = 16;
const sidebarPaddingInline = spacing(1);
const sidebarBorderWidth = "1px";
const sidebarCollapsedWidth = themeVars.size.dimension.px[56];

// One inset for both states, sized to center the icon in the collapsed rail,
// so icons stay put while the width animates and only the labels change.
const menuItemPaddingInline = `calc((${sidebarCollapsedWidth} - 2 * ${sidebarPaddingInline} - ${sidebarBorderWidth} - ${MENU_ICON_SIZE}px) / 2)`;

const sidebarStyle: CssProps = {
  width: "240px",
  minWidth: "240px",
  paddingBlock: spacing(2),
  paddingInline: sidebarPaddingInline,
  backgroundColor: themeVars.color.neutral["150"],
  borderRight: `${sidebarBorderWidth} solid ${themeVars.color.border.subdued}`,
  height: "100%",
  display: "flex",
  flexDirection: "column",
  overflow: "auto",
  position: "relative",
  transition: "width 0.2s ease-in-out, min-width 0.2s ease-in-out",
};

const sidebarCollapsedStyle: CssProps = {
  width: sidebarCollapsedWidth,
  minWidth: sidebarCollapsedWidth,
};

const sectionStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(2),
};

const accordionStyle: CssProps = {
  borderBlockEnd: "none",
  "&& button": {
    paddingBlock: 0,
    paddingInline: menuItemPaddingInline,
    minHeight: themeVars.size.dimension.px[28],
    borderRadius: themeVars.size.borderRadius[4],
  },
};

const accordionHeaderStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(2),
};

const menuItemStyle: CssProps = {
  width: "100%",
  justifyContent: "flex-start",
  paddingInline: menuItemPaddingInline,
  fontWeight: 700,
};

// EDS's icon-only button rule zeroes the inline padding and fixes the width.
const menuItemCollapsedStyle: CssProps = {
  width: "100% !important",
  paddingInline: `${menuItemPaddingInline} !important`,
  minWidth: "auto",
};

const collapseButtonStyle: CssProps = {
  justifyContent: "space-between",
};

const selectedMenuItemStyle: CssProps = {
  backgroundColor: themeVars.color.background.elevated.high,
  color: themeVars.color.foreground.primary,
  "&:hover": {
    backgroundColor: themeVars.color.background.elevated.high,
  },
};

const orgItemStyle: CssProps = {
  fontWeight: 500,
};

const personalNameItemStyle: CssProps = {
  fontWeight: 500,
  paddingLeft: spacing(6),
};

const sectionTitleStyle: CssProps = {
  fontWeight: 600,
};

interface IOrgButtonProps {
  orgName: string;
  isSelected: boolean;
  onOrgClick: (orgName: string) => void;
}

const OrgButton = memo(function OrgButton({
  orgName,
  isSelected,
  onOrgClick,
}: IOrgButtonProps) {
  const handleClick = useCallback(
    () => onOrgClick(orgName),
    [onOrgClick, orgName]
  );
  return (
    <Button
      css={[menuItemStyle, orgItemStyle, isSelected && selectedMenuItemStyle]}
      onClick={handleClick}
      variant="ghost"
    >
      {orgName}
    </Button>
  );
});

interface IPersonalNameButtonProps {
  name: string;
  isSelected: boolean;
  onPersonalClick: () => void;
}

const PersonalNameButton = memo(function PersonalNameButton({
  name,
  isSelected,
  onPersonalClick,
}: IPersonalNameButtonProps) {
  return (
    <Button
      css={[
        menuItemStyle,
        personalNameItemStyle,
        isSelected && selectedMenuItemStyle,
      ]}
      onClick={onPersonalClick}
      variant="ghost"
    >
      {name}
    </Button>
  );
});

interface IRepositoriesSidebarProps {
  repos: SliceRepository[];
  selectedFilter: FilterType;
  onFilterChange: (filter: FilterType) => void;
  currentUserOrgName?: string | null;
  personalNamespaces?: ReadonlySet<string>;
  // The org plugin's authoritative list (orgsSlice.organizations) — unlike
  // repo-derived entries, not limited to orgs with a cached repo. Null/absent
  // when no plugin is installed.
  pluginOrganizations?: readonly string[] | null;
  // Org/Personal are auth-only concepts; hidden by default so the public build
  // shows a flat All + Favorites sidebar. An internal plugin flips this on to
  // restore them for authed remotes.
  showOrgAndPersonalSections?: boolean;
}

const EMPTY_NAMESPACES: ReadonlySet<string> = new Set();

export const RepositoriesSidebar = memo(function RepositoriesSidebar({
  repos,
  selectedFilter,
  onFilterChange,
  currentUserOrgName,
  personalNamespaces = EMPTY_NAMESPACES,
  pluginOrganizations,
  showOrgAndPersonalSections = false,
}: IRepositoriesSidebarProps) {
  const { t } = useTranslation();
  const [isCollapsed, setIsCollapsed] = useState(false);

  // Other users' personal namespaces present in this list, excluding the
  // current user's own (shown via the Personal aggregate button below).
  const personalOrgNames = useMemo(() => {
    const seen: Record<string, true> = {};
    for (const repo of repos) {
      if (
        repo.orgName &&
        repo.orgName !== currentUserOrgName &&
        personalNamespaces.has(repo.orgName)
      ) {
        seen[repo.orgName] = true;
      }
    }
    return Object.keys(seen).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" })
    );
  }, [repos, currentUserOrgName, personalNamespaces]);

  // Org namespaces (excluding personal and the current user's own), unioned
  // with the plugin's list so an org with no cached repo still gets an entry.
  const sortedOrgs = useMemo(() => {
    const seen: Record<string, true> = {};
    for (const repo of repos) {
      if (
        repo.orgName &&
        repo.orgName !== currentUserOrgName &&
        !personalNamespaces.has(repo.orgName)
      ) {
        seen[repo.orgName] = true;
      }
    }
    for (const orgName of pluginOrganizations ?? []) {
      if (orgName !== currentUserOrgName && !personalNamespaces.has(orgName)) {
        seen[orgName] = true;
      }
    }
    return Object.keys(seen).sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: "base" })
    );
  }, [repos, currentUserOrgName, personalNamespaces, pluginOrganizations]);

  const isFilterSelected = useCallback(
    (filter: FilterType): boolean => {
      if (typeof filter === "string" && typeof selectedFilter === "string") {
        return filter === selectedFilter;
      }
      if (typeof filter === "object" && typeof selectedFilter === "object") {
        return (
          filter.orgName === (selectedFilter as { orgName: string }).orgName
        );
      }
      return false;
    },
    [selectedFilter]
  );

  const handleCollapse = useCallback(() => setIsCollapsed(true), []);
  const handleExpand = useCallback(() => setIsCollapsed(false), []);

  const handleFilterAll = useCallback(
    () => onFilterChange("all"),
    [onFilterChange]
  );

  const handleFilterFavorites = useCallback(
    () => onFilterChange("favorites"),
    [onFilterChange]
  );

  const handleFilterPersonal = useCallback(
    () => onFilterChange("personal"),
    [onFilterChange]
  );

  const handleOrgClick = useCallback(
    (orgName: string) => onFilterChange({ orgName }),
    [onFilterChange]
  );

  return (
    <div css={[sidebarStyle, isCollapsed && sidebarCollapsedStyle]}>
      <div css={sectionStyle}>
        {!isCollapsed ? (
          <Button
            variant="ghost"
            onClick={handleCollapse}
            css={[menuItemStyle, collapseButtonStyle]}
            icon={<ChevronLeftToVerticalLineIcon size={MENU_ICON_SIZE} />}
            iconPosition="end"
          >
            {t("repositories.sidebar.title")}
          </Button>
        ) : (
          <Tooltip label={t("repositories.sidebar.expand")}>
            <Button
              variant="ghost"
              icon={<ChevronRightFromVerticalLineIcon size={MENU_ICON_SIZE} />}
              onClick={handleExpand}
              css={[menuItemStyle, menuItemCollapsedStyle]}
              aria-label={t("repositories.sidebar.title")}
            />
          </Tooltip>
        )}

        <Tooltip label={t("repositories.sidebar.all")} disabled={!isCollapsed}>
          <Button
            variant="ghost"
            icon={<SquareGrid2x2Icon size={MENU_ICON_SIZE} />}
            onClick={handleFilterAll}
            css={[
              menuItemStyle,
              isCollapsed && menuItemCollapsedStyle,
              isFilterSelected("all") && selectedMenuItemStyle,
            ]}
            aria-label={isCollapsed ? t("repositories.sidebar.all") : undefined}
          >
            {!isCollapsed && t("repositories.sidebar.all")}
          </Button>
        </Tooltip>

        <Tooltip
          label={t("repositories.sidebar.favorites")}
          disabled={!isCollapsed}
        >
          <Button
            variant="ghost"
            icon={<StarIcon size={MENU_ICON_SIZE} />}
            onClick={handleFilterFavorites}
            css={[
              menuItemStyle,
              isCollapsed && menuItemCollapsedStyle,
              isFilterSelected("favorites") && selectedMenuItemStyle,
            ]}
            aria-label={
              isCollapsed ? t("repositories.sidebar.favorites") : undefined
            }
          >
            {!isCollapsed && t("repositories.sidebar.favorites")}
          </Button>
        </Tooltip>

        {showOrgAndPersonalSections && (
          <>
            <Divider variant="lowEmphasis" />

            {!isCollapsed ? (
              <>
                <Accordion
                  defaultExpanded
                  variant="ghost"
                  css={accordionStyle}
                  headerTitle={
                    <div css={accordionHeaderStyle}>
                      <UserGroupIcon size={MENU_ICON_SIZE} />
                      <Text variant="uiMD" css={sectionTitleStyle}>
                        {t("repositories.sidebar.organizations")}
                      </Text>
                    </div>
                  }
                >
                  <div>
                    {sortedOrgs.map((orgName) => (
                      <OrgButton
                        key={orgName}
                        orgName={orgName}
                        isSelected={isFilterSelected({ orgName })}
                        onOrgClick={handleOrgClick}
                      />
                    ))}
                  </div>
                </Accordion>

                <Accordion
                  defaultExpanded
                  variant="ghost"
                  css={accordionStyle}
                  headerTitle={
                    <div css={accordionHeaderStyle}>
                      <UserIcon size={MENU_ICON_SIZE} />
                      <Text variant="uiMD" css={sectionTitleStyle}>
                        {t("repositories.sidebar.personal")}
                      </Text>
                    </div>
                  }
                >
                  <div>
                    {currentUserOrgName && (
                      <PersonalNameButton
                        name={currentUserOrgName}
                        isSelected={isFilterSelected("personal")}
                        onPersonalClick={handleFilterPersonal}
                      />
                    )}
                    {personalOrgNames.map((orgName) => (
                      <OrgButton
                        key={orgName}
                        orgName={orgName}
                        isSelected={isFilterSelected({ orgName })}
                        onOrgClick={handleOrgClick}
                      />
                    ))}
                  </div>
                </Accordion>
              </>
            ) : (
              <>
                <Tooltip label={t("repositories.sidebar.organizations")}>
                  <Button
                    variant="ghost"
                    icon={<UserGroupIcon size={MENU_ICON_SIZE} />}
                    onClick={handleExpand}
                    css={[menuItemStyle, menuItemCollapsedStyle]}
                    aria-label={t("repositories.sidebar.organizations")}
                  />
                </Tooltip>
                <Tooltip label={t("repositories.sidebar.personal")}>
                  <Button
                    variant="ghost"
                    icon={<UserIcon size={MENU_ICON_SIZE} />}
                    onClick={handleExpand}
                    css={[menuItemStyle, menuItemCollapsedStyle]}
                    aria-label={t("repositories.sidebar.personal")}
                  />
                </Tooltip>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
});
