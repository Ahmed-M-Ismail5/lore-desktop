// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { RepositoriesRemoteActionsConnected } from "./RepositoriesRemoteActionsConnected";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

const tableProps = vi.hoisted(() => ({
  current: null as {
    repos: SliceRepository[];
    reposLoading: boolean;
    emptyTitle: string;
  } | null,
}));

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => vi.fn(),
}));
vi.mock("redux-first-history", () => ({ push: vi.fn() }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@epicgames/eds-react", () => ({
  SearchInput: () => null,
}));
vi.mock("@renderer/hooks/useFocusOnClear", () => ({
  useFocusOnClear: (onClear: () => void) => ({
    inputProps: {},
    handleClear: onClear,
  }),
}));
vi.mock("@renderer/components/LoadingProgressBar", () => ({
  LoadingProgressBar: () => <div data-testid="progress-bar" />,
}));
vi.mock("@renderer/components/RepositoriesTable", () => ({
  RepositoriesTable: (props: NonNullable<typeof tableProps.current>) => {
    tableProps.current = props;
    return null;
  },
}));
vi.mock("@renderer/components/connected/CloneRepositoryModalConnected", () => ({
  CloneRepositoryModalConnected: () => null,
}));
vi.mock("@renderer/components/connected/CreateRepositoryFormConnected", () => ({
  CreateRepositoryFormConnected: () => null,
}));
vi.mock(
  "@renderer/components/connected/NewRepositoryDropdownConnected",
  () => ({
    NewRepositoryDropdownConnected: () => null,
  })
);
vi.mock(
  "@renderer/components/connected/RepositoriesRemoteHeaderConnected",
  () => ({
    RepositoriesRemoteHeaderConnected: () => null,
  })
);

const repo = { id: "1", name: "alpha" } as unknown as SliceRepository;

function renderActions(
  props: Partial<Parameters<typeof RepositoriesRemoteActionsConnected>[0]>
) {
  return render(
    <RepositoriesRemoteActionsConnected
      pageTitle="server-a"
      filteredRepos={[repo]}
      isLoading
      serverUrl="lores://server-a"
      onCreated={vi.fn()}
      searchValue=""
      onSearchChange={vi.fn()}
      onSearchClear={vi.fn()}
      {...props}
    />
  );
}

describe("RepositoriesRemoteActionsConnected loading", () => {
  beforeEach(() => {
    tableProps.current = null;
  });

  it("keeps cached rows and shows the progress bar during a refetch", () => {
    renderActions({ hasCachedRepos: true });
    expect(tableProps.current?.reposLoading).toBe(false);
    expect(tableProps.current?.repos).toEqual([repo]);
    expect(screen.getByTestId("progress-bar")).toBeTruthy();
  });

  it("shows the table loading state when nothing is cached", () => {
    renderActions({ hasCachedRepos: false, filteredRepos: [] });
    expect(tableProps.current?.reposLoading).toBe(true);
  });

  it("shows the no-results state when search matches nothing over a cache", () => {
    renderActions({
      hasCachedRepos: true,
      filteredRepos: [],
      searchValue: "zzz",
      emptyTitle: "no matches",
    });
    expect(tableProps.current?.reposLoading).toBe(false);
    expect(tableProps.current?.repos).toEqual([]);
    expect(tableProps.current?.emptyTitle).toBe("no matches");
  });
});
