// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";
import type { ReactNode } from "react";

const route = vi.hoisted(() => ({ remoteName: "server-a" }));

const actionsProps = vi.hoisted(() => ({
  current: null as {
    filteredRepos: SliceRepository[];
    isLoading: boolean;
    hasCachedRepos?: boolean;
  } | null,
}));

const dispatchMock = () => ({
  unwrap: () => new Promise<never>(() => {}),
  abort: () => {},
  finally: () => {},
});

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: (s: unknown) => unknown) =>
    selector({
      servers: {
        repositoriesCache: {
          "lores://server-a": [{ id: "1", name: "acme-repo", orgName: "acme" }],
        },
      },
      repositories: { currentUserOrgName: null, list: {} },
      clone: { inFlight: {} },
      global: { showOrgAndPersonalSections: true },
      orgs: { organizations: null, currentUserOrgName: null },
    }),
}));

vi.mock("@renderer/state/actions/loreResolveRemoteRepositoryCreators", () => ({
  loreResolveRemoteRepositoryCreators: vi.fn(() => ({ type: "resolve" })),
}));
vi.mock("@renderer/state/actions/loreRepositoryList", () => ({
  loreRepositoryList: vi.fn(() => ({ type: "lore/repositoryList/mock" })),
}));
vi.mock("@renderer/state/selectors/personalNamespacesSelector", () => ({
  selectKnownPersonalNamespaces: () => [],
}));
vi.mock("@renderer/state/selectors/remoteServersSelector", () => ({
  selectRemoteServers: () => [
    { name: "server-a", url: "lores://server-a" },
    { name: "server-b", url: "lores://server-b" },
  ],
}));
vi.mock("@renderer/state/slices/serversSlice", () => ({
  cacheRepositories: vi.fn(() => ({ type: "servers/cacheRepositories" })),
}));
vi.mock("redux-first-history", () => ({
  push: vi.fn(() => ({ type: "push" })),
}));
vi.mock("react-router-dom", () => ({
  useParams: () => ({ remoteName: route.remoteName }),
  useOutletContext: () => ({}),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@epicgames/eds-react", () => ({
  Button: ({ children }: { children?: ReactNode }) => children ?? null,
  PlusIcon: () => null,
  ProgressIndicator: ({ label }: { label?: string }) => (
    <div role="progressbar">{label}</div>
  ),
  Text: ({ children }: { children?: ReactNode }) => children ?? null,
}));
vi.mock("@renderer/components/RepositoriesSidebar", () => ({
  RepositoriesSidebar: () => null,
}));
vi.mock("@renderer/layouts/CenteredContentLayout", () => ({
  CenteredContentLayout: ({ children }: { children?: ReactNode }) => (
    <>{children}</>
  ),
}));
vi.mock(
  "@renderer/components/connected/RepositoriesRemoteActionsConnected",
  () => ({
    RepositoriesRemoteActionsConnected: (props: {
      filteredRepos: SliceRepository[];
      isLoading: boolean;
      hasCachedRepos?: boolean;
    }) => {
      actionsProps.current = props;
      return null;
    },
  })
);

const { RepositoriesRemote } = await import("../RepositoriesRemote");

beforeEach(() => {
  route.remoteName = "server-a";
  actionsProps.current = null;
});

describe("RepositoriesRemote — cached rows during refetch", () => {
  it("keeps a cached server's rows in the table while its refetch runs", () => {
    render(<RepositoriesRemote />);

    expect(actionsProps.current?.isLoading).toBe(true);
    expect(actionsProps.current?.hasCachedRepos).toBe(true);
    expect(
      actionsProps.current?.filteredRepos.map((r) => r.repositoryName)
    ).toEqual(["acme-repo"]);
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("drops the previous server's rows and shows loading when switching to an uncached server", () => {
    const { rerender } = render(<RepositoriesRemote />);
    expect(actionsProps.current?.filteredRepos).toHaveLength(1);

    actionsProps.current = null;
    route.remoteName = "server-b";
    rerender(<RepositoriesRemote />);

    expect(actionsProps.current).toBeNull();
    expect(screen.getByRole("progressbar").textContent).toBe(
      "remoteRepositories.loading"
    );
    expect(screen.queryByText("acme-repo")).toBeNull();
  });
});
