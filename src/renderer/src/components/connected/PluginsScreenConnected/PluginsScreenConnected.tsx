// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  AlertBanner,
  ArrowRotateRightIcon,
  Counter,
  EDSProvider,
  FunnelFilledIcon,
  FunnelIcon,
  highDensityThemeClass,
  IconButton,
  PlusIcon,
  ProgressIndicator,
  SearchInput,
  Text,
  themeVars,
  Tooltip,
  XMarkIcon,
  zIndexes,
} from "@epicgames/eds-react";
import { PluginListItem } from "@renderer/components/PluginListItem";
import { useFocusOnClear } from "@renderer/hooks/useFocusOnClear";
import {
  preloadResizableSize,
  useResizable,
} from "@renderer/hooks/useResizable";
import { useSetTimeout } from "@renderer/hooks/useSetTimeout";
import {
  disablePlugin,
  enablePlugin,
  loadPlugins,
  revealPlugin,
  uninstallPlugin,
  unlinkDevPlugin,
} from "@renderer/state/actions/pluginsManagement";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  selectHideDisabled,
  selectInstalledPluginCount,
  selectInstallRunning,
  selectPendingToggleIds,
  selectPluginsListError,
  selectPluginsListStatus,
  selectPluginsScreenOpen,
  selectSelectedPluginId,
  selectVisiblePlugins,
} from "@renderer/state/selectors/pluginsScreenSelector";
import {
  closePluginsScreen,
  dismissMutationError,
  openInstallModal,
  setSelectedPlugin,
  toggleHideDisabled,
} from "@renderer/state/slices/pluginsScreenSlice";
import { spacing } from "@renderer/theme/spacing";
import { resizeHandleStyle } from "@renderer/theme/styles";
import { filterPluginsByQuery } from "@renderer/utils/filterPluginsByQuery";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { PluginDetailPaneConnected } from "./PluginDetailPaneConnected";
import { takePluginsScreenOpener } from "./pluginsScreenOpener";

import type { CssProps } from "@renderer/theme/styles";
import type { PluginRecord } from "@shared/plugins/pluginRecord";
import type { KeyboardEvent } from "react";

// Not an EDS Modal: this is a full-window surface, and the install modal and
// confirmation dialog must portal above it at the same z-index.
const overlayStyle: CssProps = {
  position: "fixed",
  inset: 0,
  zIndex: zIndexes.modal,
  display: "flex",
  flexDirection: "column",
  background: themeVars.color.background.default,
  color: themeVars.color.foreground.primary,
  outline: "none",
};

const headerStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(1),
  padding: spacing(2, 2, 2, 4),
};

const spacerStyle: CssProps = {
  flex: 1,
};

const bodyStyle: CssProps = {
  display: "flex",
  flex: 1,
  minHeight: 0,
};

const LIST_COLUMN_MIN_WIDTH = 360;
const LIST_COLUMN_MAX_WIDTH = { windowFraction: 0.5 };

const listColumnStyle: CssProps = {
  position: "relative",
  display: "flex",
  flexDirection: "column",
  width: "382px",
  flexShrink: 0,
  padding: spacing(2),
  borderRight: `1px solid ${themeVars.color.border.subtle}`,
};

const searchStyle: CssProps = {
  margin: spacing(0, 1),
};

const installedRowStyle: CssProps = {
  display: "flex",
  alignItems: "center",
  gap: spacing(2),
  padding: spacing(1, 0, 1, 2),
};

const mutationBannerStyle: CssProps = {
  margin: spacing(0, 1, 2, 1),
};

const listStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  gap: spacing(1),
  flex: 1,
  minHeight: 0,
  overflowY: "auto",
};

const listMessageStyle: CssProps = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  gap: spacing(2),
  padding: spacing(6, 2),
  color: themeVars.color.foreground.secondary,
  textAlign: "center",
};

const errorStyle: CssProps = {
  color: themeVars.color.foreground.critical,
};

// `[tabindex]` is what picks the plugin rows up: they are focusable divs
// rather than controls.
const TABBABLE_SELECTOR =
  "a[href], button, input, select, textarea, [tabindex]";

// A negative tabIndex is an opt-out of the tab order, and a `disabled` control
// cannot take focus at all — the close button is disabled while an install
// runs, so focusing it would leave focus on the body.
const tabbableWithin = (root: HTMLElement) =>
  Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) => element.tabIndex >= 0 && !element.hasAttribute("disabled")
  );

// Testing identity against the edges misses a focused non-tabbable descendant
// sitting beyond them — a programmatically focused `tabindex="-1"` node after
// the last tab stop would still let Tab walk out of the overlay. A target that
// contains a tabbable reports it as FOLLOWING, which is the right answer: the
// browser would tab into it.
const hasTabbableBeyond = (
  tabbable: HTMLElement[],
  target: HTMLElement,
  direction: "following" | "preceding"
) => {
  const mask =
    direction === "following"
      ? Node.DOCUMENT_POSITION_FOLLOWING
      : Node.DOCUMENT_POSITION_PRECEDING;
  return tabbable.some(
    (element) =>
      element !== target &&
      (target.compareDocumentPosition(element) & mask) !== 0
  );
};

const SEARCH_DEBOUNCE_MS = 300;

// Same shape as useRepositoriesSearch: the live value keeps the input
// responsive, the debounced trimmed query is what the list filters on.
const usePluginsSearch = (plugins: PluginRecord[]) => {
  const [searchValue, setSearchValue] = useState("");
  const [searchQuery, setSearchQuery] = useState("");

  const { startTimeout, stopTimeout } = useSetTimeout(
    setSearchQuery,
    SEARCH_DEBOUNCE_MS
  );

  const handleSearchChange = useCallback(
    (next: string) => {
      setSearchValue(next);
      startTimeout(next.trim());
    },
    [startTimeout]
  );

  // Clearing must not wait out the debounce the way typing does.
  const resetSearch = useCallback(() => {
    stopTimeout();
    setSearchValue("");
    setSearchQuery("");
  }, [stopTimeout]);

  const searchedPlugins = useMemo(
    () => filterPluginsByQuery(plugins, searchQuery),
    [plugins, searchQuery]
  );

  return {
    searchValue,
    searchQuery,
    handleSearchChange,
    resetSearch,
    searchedPlugins,
  };
};

const PluginsScreen = () => {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const { targetRef: listColumnRef, handleProps: listResizeHandleProps } =
    useResizable({
      axis: "horizontal",
      edge: "end",
      min: LIST_COLUMN_MIN_WIDTH,
      max: LIST_COLUMN_MAX_WIDTH,
      settingKey: "pluginsScreenSidebarWidth",
    });

  const visible = useAppSelector(selectVisiblePlugins);
  const selectedId = useAppSelector(selectSelectedPluginId);
  const hideDisabled = useAppSelector(selectHideDisabled);
  const listStatus = useAppSelector(selectPluginsListStatus);
  const listError = useAppSelector(selectPluginsListError);
  const count = useAppSelector(selectInstalledPluginCount);
  const installRunning = useAppSelector(selectInstallRunning);
  const pendingToggleIds = useAppSelector(selectPendingToggleIds);
  const mutationError = useAppSelector(
    (state) => state.pluginsScreen.mutationError
  );

  const {
    searchValue,
    searchQuery,
    handleSearchChange,
    resetSearch,
    searchedPlugins,
  } = usePluginsSearch(visible);
  const { inputProps: searchInputProps, handleClear: handleSearchClear } =
    useFocusOnClear(resetSearch);

  // Return focus to whatever opened the screen once it unmounts; the
  // activeElement snapshot is the fallback for openers that did not register.
  useEffect(() => {
    const opener = takePluginsScreenOpener() ?? document.activeElement;
    closeRef.current?.focus();
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected) {
        opener.focus();
      }
    };
  }, []);

  const handleClose = useCallback(() => {
    dispatch(closePluginsScreen());
  }, [dispatch]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        dispatch(closePluginsScreen());
        return;
      }
      if (event.key !== "Tab") return;

      const root = dialogRef.current;
      if (!root) return;

      // A row's Menu portals out of this root yet still bubbles its keydowns
      // here through the React tree; react-aria contains focus inside the
      // overlay already, so an overlay's own edges are not ours to wrap.
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (!root.contains(target)) return;

      // `inert` on the app shell only takes the background controls out of the
      // tab order; the browser still lets Tab walk off the last control into
      // the window chrome, so the two edges are wrapped by hand.
      const tabbable = tabbableWithin(root);
      if (tabbable.length === 0) return;
      const first = tabbable[0];
      const last = tabbable[tabbable.length - 1];

      if (event.shiftKey) {
        if (
          target === root ||
          !hasTabbableBeyond(tabbable, target, "preceding")
        ) {
          event.preventDefault();
          last.focus();
        }
        return;
      }

      // Every tabbable follows the root, so forward Tab from the root itself
      // needs saying explicitly.
      if (
        target === root ||
        !hasTabbableBeyond(tabbable, target, "following")
      ) {
        event.preventDefault();
        first.focus();
      }
    },
    [dispatch]
  );

  // The banner's own close button is the focused element when it is pressed,
  // so dismissing it would drop focus to the body, outside the screen. Focus
  // moves before the dispatch unmounts the banner.
  const handleDismissMutationError = useCallback(() => {
    closeRef.current?.focus();
    dispatch(dismissMutationError());
  }, [dispatch]);

  const handleToggleHideDisabled = useCallback(() => {
    dispatch(toggleHideDisabled());
  }, [dispatch]);

  const handleRefresh = useCallback(() => {
    dispatch(loadPlugins());
  }, [dispatch]);

  const handleAdd = useCallback(() => {
    dispatch(openInstallModal());
  }, [dispatch]);

  const handleSelect = useCallback(
    (id: string) => {
      dispatch(setSelectedPlugin(id));
    },
    [dispatch]
  );

  const handleEnable = useCallback(
    (id: string) => {
      dispatch(enablePlugin(id));
    },
    [dispatch]
  );

  const handleDisable = useCallback(
    (id: string) => {
      dispatch(disablePlugin(id));
    },
    [dispatch]
  );

  const handleUninstall = useCallback(
    (id: string) => {
      dispatch(uninstallPlugin(id));
    },
    [dispatch]
  );

  const handleUnlink = useCallback(
    (id: string) => {
      dispatch(unlinkDevPlugin(id));
    },
    [dispatch]
  );

  const handleReveal = useCallback(
    (id: string) => {
      dispatch(revealPlugin(id));
    },
    [dispatch]
  );

  let listContent;
  if (listStatus === "loading" && count === 0) {
    listContent = (
      <div css={listMessageStyle}>
        <ProgressIndicator
          variant="circular"
          aria-label={t("plugins.aria.loading")}
        />
        <Text variant="paragraphSM">{t("plugins.loading")}</Text>
      </div>
    );
  } else if (listStatus === "error") {
    listContent = (
      <div css={listMessageStyle}>
        <Text variant="paragraphSM">{t("plugins.loadError")}</Text>
        {listError && (
          <Text variant="paragraphXS" css={errorStyle}>
            {listError}
          </Text>
        )}
      </div>
    );
  } else if (searchedPlugins.length === 0) {
    let emptyCopy;
    if (searchQuery) {
      emptyCopy = t("plugins.search.noResults", { query: searchQuery });
    } else if (hideDisabled) {
      emptyCopy = t("plugins.empty.filtered");
    } else {
      emptyCopy = t("plugins.empty");
    }
    listContent = (
      <div css={listMessageStyle}>
        <Text variant="paragraphSM">{emptyCopy}</Text>
      </div>
    );
  } else {
    listContent = searchedPlugins.map((plugin) => (
      <PluginListItem
        key={plugin.id}
        plugin={plugin}
        isSelected={plugin.id === selectedId}
        togglePending={pendingToggleIds.includes(plugin.id)}
        onSelect={handleSelect}
        onEnable={handleEnable}
        onDisable={handleDisable}
        onUninstall={handleUninstall}
        onUnlink={handleUnlink}
        onReveal={handleReveal}
      />
    ));
  }

  // noI18nProvider keeps EDSProvider from suspending on its lazy react-aria
  // provider: the close button must exist when the focus effect runs, and
  // nothing in these providers needs the locale.
  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={t("plugins.aria.screen")}
      tabIndex={-1}
      css={overlayStyle}
      onKeyDown={handleKeyDown}
    >
      <EDSProvider themeClass={highDensityThemeClass} noI18nProvider>
        <header css={headerStyle}>
          <Text variant="headingMD">{t("plugins.title")}</Text>
          <div css={spacerStyle} />
          <Tooltip label={t("plugins.add")}>
            <IconButton
              variant="ghost"
              size="md"
              icon={<PlusIcon />}
              aria-label={t("plugins.add")}
              data-testid="plugins-add-button"
              onClick={handleAdd}
            />
          </Tooltip>
          <Tooltip label={t("plugins.refresh")}>
            <IconButton
              variant="ghost"
              size="md"
              icon={<ArrowRotateRightIcon />}
              aria-label={t("plugins.refresh")}
              onClick={handleRefresh}
            />
          </Tooltip>
          <Tooltip label={t("plugins.close")}>
            <IconButton
              ref={closeRef}
              variant="ghost"
              size="md"
              icon={<XMarkIcon />}
              aria-label={t("plugins.close")}
              data-testid="plugins-close-button"
              disabled={installRunning}
              onClick={handleClose}
            />
          </Tooltip>
        </header>
      </EDSProvider>
      <div css={bodyStyle}>
        <div ref={listColumnRef} css={listColumnStyle}>
          {count > 0 && (
            <SearchInput
              variant="lowEmphasis"
              size="sm"
              label={t("plugins.search.placeholder")}
              clearLabel={t("plugins.search.clear")}
              value={searchValue}
              onChange={handleSearchChange}
              onClear={handleSearchClear}
              inputProps={searchInputProps}
              css={searchStyle}
            />
          )}
          <div css={installedRowStyle}>
            <Text variant="headingSM">{t("plugins.installed")}</Text>
            <Counter
              value={count}
              variant="primary"
              size="sm"
              aria-label={t("plugins.aria.installedCount")}
              data-testid="plugins-installed-count"
            />
            <div css={spacerStyle} />
            <EDSProvider themeClass={highDensityThemeClass} noI18nProvider>
              <Tooltip label={t("plugins.hideDisabled")}>
                <IconButton
                  variant={hideDisabled ? "solid" : "ghost"}
                  size="md"
                  icon={hideDisabled ? <FunnelFilledIcon /> : <FunnelIcon />}
                  aria-label={t("plugins.hideDisabled")}
                  aria-pressed={hideDisabled}
                  onClick={handleToggleHideDisabled}
                />
              </Tooltip>
            </EDSProvider>
          </div>
          {mutationError && (
            <AlertBanner
              css={mutationBannerStyle}
              status="critical"
              message={t("plugins.mutationError", {
                id: mutationError.pluginId,
                message: mutationError.message,
              })}
              isDismissable
              closeLabel={t("plugins.aria.dismissError")}
              onClose={handleDismissMutationError}
              data-testid="plugins-mutation-error"
            />
          )}
          <div role="list" aria-label={t("plugins.aria.list")} css={listStyle}>
            {listContent}
          </div>
          <div
            {...listResizeHandleProps}
            css={resizeHandleStyle}
            aria-label={t("plugins.aria.resizeList")}
          />
        </div>
        <PluginDetailPaneConnected />
      </div>
    </div>
  );
};

export const PluginsScreenConnected = () => {
  const open = useAppSelector(selectPluginsScreenOpen);
  useEffect(() => preloadResizableSize("pluginsScreenSidebarWidth"), []);
  // Mounting fresh on every open is what makes the focus effect run each time.
  return open ? <PluginsScreen /> : null;
};
