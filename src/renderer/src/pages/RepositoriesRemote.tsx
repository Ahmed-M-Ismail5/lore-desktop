// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  PlusIcon,
  ProgressIndicator,
  Text,
} from "@epicgames/eds-react";
import { RepositoriesRemoteActionsConnected } from "@renderer/components/connected/RepositoriesRemoteActionsConnected";
import { RepositoriesSidebar } from "@renderer/components/RepositoriesSidebar";
import { CenteredContentLayout } from "@renderer/layouts/CenteredContentLayout";
import { loreRepositoryList } from "@renderer/state/actions/loreRepositoryList";
import { loreResolveRemoteRepositoryCreators } from "@renderer/state/actions/loreResolveRemoteRepositoryCreators";
import { getListFailureKind } from "@renderer/state/actions/repositoryListFailure";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import { selectCurrentUserOrgName } from "@renderer/state/selectors/currentUserOrgNameSelector";
import { selectCloningRepositoryUrls } from "@renderer/state/selectors/inFlightClonesSelector";
import { selectKnownPersonalNamespaces } from "@renderer/state/selectors/personalNamespacesSelector";
import { selectRemoteServers } from "@renderer/state/selectors/remoteServersSelector";
import { cacheRepositories } from "@renderer/state/slices/serversSlice";
import {
  buildRemoteRepositoriesUrl,
  buildRemoteRepositoryUrl,
} from "@renderer/utils/urlHelpers";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOutletContext, useParams } from "react-router-dom";
import { push } from "redux-first-history";

import {
  layoutStyle,
  mainStyle,
  pageStyle,
  useRepositoriesEmptyTitle,
  useRepositoriesFilter,
  useRepositoriesSearch,
} from "./repositoriesShared";

import type { LoreRepositoryStatusRevisionEventData } from "@lore-vcs/sdk/types/events";
import type { RemoteRepositoryEntry } from "@renderer/state/actions/loreRepositoryList";
import type { RepositoryListFailureKind } from "@renderer/state/actions/repositoryListFailure";
import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

// Stub to satisfy SliceRepository's statusRevision type — only branchName is
// referenced in RepositoryRowContent (for the link path).
const emptyStatusRevision =
  {} as unknown as LoreRepositoryStatusRevisionEventData;

interface ListError {
  message?: string;
  kind?: RepositoryListFailureKind;
}

function toSliceRepo(
  entry: RemoteRepositoryEntry,
  serverUrl: string,
  cloningUrls: Record<string, true>
): SliceRepository {
  return {
    id: entry.id,
    repositoryPath: "",
    repositoryName: entry.name,
    statusRevision: emptyStatusRevision,
    statusFiles: [],
    ignoredPaths: [],
    outOfViewPaths: [],
    orgName: entry.orgName,
    serverUrl,
    repoPath: entry.repoPath,
    // Same URL the clone modal builds from this row's serverUrl and repoPath.
    isCloning:
      !!cloningUrls[buildRemoteRepositoryUrl(serverUrl, entry.repoPath)],
    isFavorite: entry.isFavorite,
    creatorUsername: entry.creatorUsername,
  };
}

export function RepositoriesRemote() {
  const { t } = useTranslation();
  const dispatch = useAppDispatch();
  const { openAddRemote } = useOutletContext<{ openAddRemote: () => void }>();
  const { remoteName } = useParams<{ remoteName?: string }>();
  const decodedRemoteName = remoteName
    ? decodeURIComponent(remoteName)
    : undefined;

  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<ListError | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const refetch = useCallback(() => setRefreshKey((k) => k + 1), []);

  const servers = useAppSelector(selectRemoteServers);
  const currentUserOrgName = useAppSelector(selectCurrentUserOrgName);
  const pluginOrganizations = useAppSelector(
    (state) => state.orgs.organizations
  );
  const personalNamespaces = useAppSelector(selectKnownPersonalNamespaces);
  const showOrgAndPersonalSections = useAppSelector(
    (state) => state.global.showOrgAndPersonalSections
  );

  const server = useMemo(
    () =>
      decodedRemoteName
        ? servers.find((s) => s.name === decodedRemoteName)
        : undefined,
    [decodedRemoteName, servers]
  );
  const serverUrl = server?.url;

  const cachedRepos = useAppSelector((state) =>
    serverUrl ? (state.servers.repositoriesCache[serverUrl] ?? null) : null
  );

  const cloningUrls = useAppSelector(selectCloningRepositoryUrls);

  const repos = useMemo(
    () =>
      server && cachedRepos
        ? cachedRepos.map((r) => toSliceRepo(r, server.url, cloningUrls))
        : [],
    [cachedRepos, server, cloningUrls]
  );

  // Resolve creator usernames so this server's personal namespaces group.
  // Re-runs on a list change so repos added by a refresh get resolved too.
  //
  // While a resolve is in flight, skip re-dispatching: the thunk dedups per
  // server and would return immediately, and storing that no-op handle would
  // make the unmount cleanup abort it instead of the live repositoryInfo
  // burst. The handle is held until it settles, then cleared so the next list
  // change can start a fresh resolve.
  const resolveRef = useRef<(Promise<unknown> & { abort: () => void }) | null>(
    null
  );
  useEffect(() => {
    if (!serverUrl || resolveRef.current) return;
    const handle = dispatch(loreResolveRemoteRepositoryCreators({ serverUrl }));
    resolveRef.current = handle;
    handle.finally(() => {
      if (resolveRef.current === handle) resolveRef.current = null;
    });
  }, [serverUrl, cachedRepos, dispatch]);

  // Abort only on unmount or server change: the repositoryInfo burst
  // (one invoke per listed repo) is worthless once the page is left.
  //
  // Deliberately NOT keyed on cachedRepos. The thunk keeps one in-flight
  // resolve per server, and React runs a cleanup before the replacement effect
  // — so aborting on a same-server list change would cancel the burst while
  // its replacement dispatch still sees the in-flight entry and returns early.
  // The entry then clears with nothing left to retry, losing every creator for
  // the visit. Same-server list changes (initial fetch landing over a
  // persisted cache, refresh, create, favourite toggle) must let the burst run.
  //
  // The ref is cleared here synchronously: the abort settles the handle only
  // on a later microtask, so leaving it set would make the resolve effect for
  // the next server see a stale in-flight handle and skip its dispatch.
  useEffect(() => {
    return () => {
      resolveRef.current?.abort();
      resolveRef.current = null;
    };
  }, [serverUrl]);

  // Personal namespaces: resolved from this server's repos + known loaded ones.
  const remotePersonalNamespaces = useMemo(() => {
    const set = new Set(personalNamespaces);
    for (const entry of cachedRepos ?? []) {
      if (entry.orgName && entry.orgName === entry.creatorUsername) {
        set.add(entry.orgName);
      }
    }
    return set;
  }, [cachedRepos, personalNamespaces]);

  const { selectedFilter, setSelectedFilter, filteredRepos } =
    useRepositoriesFilter(repos, currentUserOrgName);

  // Org/Personal filters are dead once their sections disappear — drop to
  // All, preserving Favorites, same as the local page.
  useEffect(() => {
    if (showOrgAndPersonalSections) return;
    setSelectedFilter((prev) => (prev === "favorites" ? "favorites" : "all"));
  }, [showOrgAndPersonalSections, setSelectedFilter]);

  const {
    searchValue,
    searchQuery,
    handleSearchChange,
    handleSearchClear,
    searchedRepos,
  } = useRepositoriesSearch(filteredRepos, serverUrl);

  const emptyTitle = useRepositoriesEmptyTitle(searchQuery, selectedFilter);

  useEffect(() => {
    if (!decodedRemoteName && servers.length > 0) {
      dispatch(push(buildRemoteRepositoriesUrl(servers[0].name)));
    }
  }, [decodedRemoteName, servers, dispatch]);

  useEffect(() => {
    if (!serverUrl) return;
    let cancelled = false;
    setIsLoading(true);
    setError(null);
    dispatch(loreRepositoryList({ serverUrl }))
      .unwrap()
      .then((result) => {
        dispatch(cacheRepositories({ serverUrl, repos: result }));
      })
      .catch((err: { message?: string }) => {
        if (cancelled) return;
        setError({
          message: err.message,
          kind: getListFailureKind(err),
        });
      })
      .finally(() => {
        if (!cancelled) setIsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dispatch, serverUrl, refreshKey]);

  const filterLabel = useMemo(() => {
    if (selectedFilter === "all") return t("repositories.sidebar.all");
    if (selectedFilter === "favorites")
      return t("repositories.sidebar.favorites");
    if (selectedFilter === "personal")
      return currentUserOrgName ?? t("repositories.sidebar.personal");
    return selectedFilter.orgName;
  }, [selectedFilter, t, currentUserOrgName]);

  const pageTitle = decodedRemoteName
    ? `${filterLabel} - ${decodedRemoteName}`
    : filterLabel;

  if (!decodedRemoteName) {
    return (
      <CenteredContentLayout rootCss={layoutStyle}>
        <Text variant="headingMD">
          {t("remoteRepositories.noServer.title")}
        </Text>
        <Button icon={<PlusIcon />} onClick={openAddRemote}>
          {t("remoteRepositories.noServer.button")}
        </Button>
      </CenteredContentLayout>
    );
  }

  if (decodedRemoteName && !server) {
    return (
      <CenteredContentLayout rootCss={layoutStyle}>
        <Text variant="headingMD">{t("global.error")}</Text>
      </CenteredContentLayout>
    );
  }

  // Length, not presence: a cached *empty* array would otherwise render the
  // "no repositories" empty state while a refetch is still in flight, which is
  // indistinguishable from a server that genuinely returned none. A non-empty
  // cache still renders through, so refreshes don't flicker back to a spinner.
  if (isLoading && !cachedRepos?.length) {
    return (
      <CenteredContentLayout rootCss={layoutStyle}>
        <ProgressIndicator label={t("remoteRepositories.loading")} />
      </CenteredContentLayout>
    );
  }

  if (error?.kind === "unreachable") {
    return (
      <CenteredContentLayout rootCss={layoutStyle}>
        <Text variant="headingMD">
          {t("remoteRepositories.unreachable.title", {
            name: decodedRemoteName,
          })}
        </Text>
        <Text variant="uiMD" color="secondary">
          {serverUrl}
        </Text>
        <Text variant="paragraphMD">
          {t("remoteRepositories.unreachable.hint")}
        </Text>
        <Button onClick={refetch}>{t("remoteRepositories.retry")}</Button>
      </CenteredContentLayout>
    );
  }

  // Only reached after the login the thunk opened was cancelled or failed.
  if (error?.kind === "needsLogin") {
    return (
      <CenteredContentLayout rootCss={layoutStyle}>
        <Text variant="headingMD">
          {t("remoteRepositories.signedOut.title", {
            name: decodedRemoteName,
          })}
        </Text>
        <Text variant="uiMD" color="secondary">
          {serverUrl}
        </Text>
        <Button onClick={refetch}>
          {t("remoteRepositories.signedOut.signIn")}
        </Button>
      </CenteredContentLayout>
    );
  }

  if (error) {
    return (
      <CenteredContentLayout rootCss={layoutStyle}>
        <Text variant="paragraphMD">{error.message || t("global.error")}</Text>
        <Button onClick={refetch}>{t("remoteRepositories.retry")}</Button>
      </CenteredContentLayout>
    );
  }

  return (
    <div css={pageStyle}>
      <RepositoriesSidebar
        repos={repos}
        selectedFilter={selectedFilter}
        onFilterChange={setSelectedFilter}
        currentUserOrgName={currentUserOrgName}
        personalNamespaces={remotePersonalNamespaces}
        pluginOrganizations={pluginOrganizations}
        showOrgAndPersonalSections={showOrgAndPersonalSections}
      />
      <div css={mainStyle}>
        <RepositoriesRemoteActionsConnected
          pageTitle={pageTitle}
          filteredRepos={searchedRepos}
          isLoading={isLoading}
          hasCachedRepos={!!cachedRepos?.length}
          serverUrl={serverUrl}
          onCreated={refetch}
          emptyTitle={emptyTitle}
          searchValue={searchValue}
          onSearchChange={handleSearchChange}
          onSearchClear={handleSearchClear}
        />
      </div>
    </div>
  );
}
