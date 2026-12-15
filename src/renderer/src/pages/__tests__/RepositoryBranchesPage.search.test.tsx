// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { loreBranchListArchived } from "@renderer/state/actions/loreBranchListArchived";
import { loreLoadRepository } from "@renderer/state/actions/loreLoadRepository";
import { setBranchFilter } from "@renderer/state/slices/globalSlice";
import { act, fireEvent, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  renderWithBranchStore,
  testBranch,
} from "../../components/connected/BranchFilterChipsConnected/__tests__/renderWithBranchStore";
import { RepositoryBranchesPage } from "../RepositoryBranchesPage";

import type { SliceRepository } from "@renderer/state/slices/repositoriesSlice";

vi.mock("virtua", () => ({
  Virtualizer: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("@renderer/components/BranchListItem", () => ({
  BranchListItem: ({ branch }: { branch: { name: string } }) => (
    <div data-testid="branch-row">{branch.name}</div>
  ),
}));
vi.mock("@renderer/components/connected/NewBranchButtonConnected", () => ({
  NewBranchButtonConnected: () => null,
}));
vi.mock("@renderer/components/connected/ReloadBranchesButtonConnected", () => ({
  ReloadBranchesButtonConnected: () => null,
}));
vi.mock("@renderer/state/middlewares/branchListRefreshRules", () => ({
  branchListRefreshOutcome: () => "ok",
  branchListRefreshRule: () => ({}),
  dispatchBranchListRefresh: () => Promise.resolve([]),
}));

const local = {
  a: testBranch("a", "Feature/Login"),
  b: testBranch("b", "feature/logout"),
  c: testBranch("c", "main"),
};
const remote = {
  d: testBranch("d", "release/LOGIN-fix", LoreBranchLocation.REMOTE),
  e: testBranch("e", "hotfix", LoreBranchLocation.REMOTE),
};

const renderPage = (filter = { local: true, remote: false, archived: false }) =>
  renderWithBranchStore(
    <MemoryRouter>
      <RepositoryBranchesPage />
    </MemoryRouter>,
    { filter, local, remote }
  );

const rows = () =>
  screen.queryAllByTestId("branch-row").map((row) => row.textContent);
const input = () => screen.getByPlaceholderText("Search branches by name");
const type = (value: string) =>
  fireEvent.change(input(), { target: { value } });
const advance = (ms: number) =>
  act(() => {
    vi.advanceTimersByTime(ms);
  });

describe("RepositoryBranchesPage search", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows typing immediately and filters after the 250 ms debounce", () => {
    renderPage();
    expect(rows()).toHaveLength(3);

    type("LOGIN");
    expect((input() as HTMLInputElement).value).toBe("LOGIN");
    expect(rows()).toHaveLength(3);

    advance(249);
    expect(rows()).toHaveLength(3);
    advance(1);
    expect(rows()).toEqual(["Feature/Login"]);
  });

  it("matches case-insensitively on substrings", () => {
    renderPage();
    type("LOG");
    advance(250);
    expect(rows()).toEqual(["Feature/Login", "feature/logout"]);
  });

  it("restores every branch at once when cleared", () => {
    renderPage();
    type("main");
    advance(250);
    expect(rows()).toEqual(["main"]);

    fireEvent.click(screen.getByLabelText("Clear search"));
    expect(rows()).toHaveLength(3);
    expect((input() as HTMLInputElement).value).toBe("");
    expect(document.activeElement).toBe(input());
  });

  it("keeps a cleared search cleared when the pending debounce would have fired", () => {
    renderPage();
    type("main");
    advance(100);
    fireEvent.click(screen.getByLabelText("Clear search"));
    advance(500);
    expect((input() as HTMLInputElement).value).toBe("");
    expect(rows()).toHaveLength(3);
  });

  it("composes with the location chips", () => {
    renderPage({ local: true, remote: true, archived: false });
    type("login");
    advance(250);
    expect(rows().sort()).toEqual(["Feature/Login", "release/LOGIN-fix"]);

    fireEvent.click(screen.getByRole("button", { name: /remote/i }));
    expect(rows()).toEqual(["Feature/Login"]);
  });

  it("searches archived branches only while the archived chip is on", () => {
    const { store, repositoryId } = renderPage({
      local: true,
      remote: false,
      archived: true,
    });
    act(() => {
      store.dispatch(
        loreBranchListArchived.fulfilled(
          [testBranch("z", "old/Retired")],
          "req-archived",
          { repositoryId, path: "/x" }
        )
      );
    });
    expect(rows()).toContain("old/Retired");

    type("RETIRED");
    advance(250);
    expect(rows()).toEqual(["old/Retired"]);

    type("nomatch");
    advance(250);
    expect(rows()).toHaveLength(0);

    type("retired");
    advance(250);
    act(() => {
      store.dispatch(
        setBranchFilter({ local: true, remote: false, archived: false })
      );
    });
    expect(rows()).toHaveLength(0);
  });

  it("keeps the count tag in step with the visible branches", () => {
    renderPage();
    expect(screen.getByText("3")).toBeTruthy();
    type("log");
    advance(250);
    expect(screen.getByText("2")).toBeTruthy();
  });

  it("shows an empty state when nothing matches", async () => {
    renderPage();
    await act(async () => {});
    type("zzz");
    advance(250);
    expect(rows()).toHaveLength(0);
    expect(screen.getByText('No branches match "zzz"')).toBeTruthy();
  });

  it("drops the search when the repository changes", () => {
    const { store } = renderPage();
    type("main");
    advance(250);
    expect(rows()).toEqual(["main"]);

    act(() => {
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            id: "other-repo",
            repositoryPath: "/repos/other",
            repositoryName: "other",
            isLocalOnly: false,
            statusRevision: {
              repository: "other-repo",
              branch: "branch-main",
              branchName: "main",
            },
            statusFiles: [],
            ignoredPaths: [],
          } as unknown as SliceRepository,
          "req",
          { path: "/repos/other" }
        )
      );
    });
    expect((input() as HTMLInputElement).value).toBe("");
  });

  it("drops the search and pending debounce when switching to another working copy of the same repository", () => {
    const { store } = renderPage();
    const currentRepo =
      store.getState().repositories.list[
        store.getState().repositories.lastLoadedRepositoryHash
      ];
    type("login");
    advance(100);
    expect((input() as HTMLInputElement).value).toBe("login");

    act(() => {
      store.dispatch(
        loreLoadRepository.fulfilled(
          {
            id: currentRepo.id,
            repositoryPath: "/repos/second-working-copy",
            repositoryName: "second-copy",
            isLocalOnly: false,
            statusRevision: {
              repository: currentRepo.id,
              branch: "branch-main",
              branchName: "main",
            },
            statusFiles: [],
            ignoredPaths: [],
          } as unknown as SliceRepository,
          "req-2",
          { path: "/repos/second-working-copy" }
        )
      );
    });

    expect((input() as HTMLInputElement).value).toBe("");
    advance(250);
    expect(rows()).toHaveLength(3);
  });
});
