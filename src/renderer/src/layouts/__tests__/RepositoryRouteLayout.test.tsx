// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Closing the repository must cancel its in-flight reads. Repo *switch* is
// handled in loreLoadRepository and keeps this layout mounted, so unmount is the
// only signal for "the repository was closed".
//
// @vitest-environment jsdom

import { cancelReads } from "@renderer/utils/loreReadCancellation";
import { render } from "@testing-library/react";
import { useEffect } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { repositoryRouteExited } from "../../state/actions/repositoryRouteExited";
import { RepositoryRouteLayout } from "../RepositoryRouteLayout";

import type { ReactNode } from "react";

const store = vi.hoisted(() => ({
  scanCommandId: undefined as string | undefined,
  repositoryPath: undefined as string | undefined,
  writeInFlight: false,
}));
const viewPillMount = vi.hoisted(() => vi.fn());
const dispatch = vi.hoisted(() => vi.fn());
const mockStore = vi.hoisted(() => ({
  getState: () => ({}),
  subscribe: () => () => undefined,
}));

vi.mock("@renderer/state/selectors/repositoryWriteInFlightSelector", () => ({
  repositoryWriteInFlightSelector: () => store.writeInFlight,
}));
vi.mock("@renderer/utils/loreReadCancellation", () => ({
  cancelReads: vi.fn(),
}));
vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatch,
  useAppStore: () => mockStore,
  useAppSelector: (selector: { _key?: string }) =>
    store[selector._key as keyof typeof store],
}));
vi.mock("@renderer/state/selectors/lastLoadedRepositorySelector", () => {
  const tag = (key: string) => Object.assign(() => undefined, { _key: key });
  return {
    currentRepositoryScanCommandIdSelector: tag("scanCommandId"),
    lastLoadedRepositoryHasActiveViewSelector: tag(""),
    lastLoadedRepositoryRepositoryPathSelector: tag("repositoryPath"),
    lastLoadedRepositorySelector: tag(""),
    lastLoadedRepositoryRevisionLocalSelector: tag(""),
    lastLoadedRepositoryStatusFilesSelector: tag(""),
    lastLoadedRepositoryDefaultBranchIdSelector: tag(""),
    lastLoadedRepositoryDefaultBranchNameSelector: tag("main"),
    hasLastLoadedRepositorySelector: () => false,
    lastLoadedRepositoryBranchNameSelector: () => undefined,
    lastLoadedRepositoryBranchListSelector: () => undefined,
    lastLoadedRepositoryLocalBranchesSelector: () => undefined,
    lastLoadedRepositoryRemoteBranchesSelector: () => undefined,
    lastLoadedRepositoryBranchListLoadingGateSelector: () => false,
    lastLoadedRepositoryUsersSelector: () => undefined,
  };
});

vi.mock("@renderer/components/connected/ValidatedRepoRouteConnected", () => ({
  ValidatedRepoRouteConnected: ({ children }: { children: ReactNode }) =>
    children,
}));
vi.mock("@renderer/components/plugins/PluginPageHost", () => ({
  PluginPageHost: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("react-router-dom", () => ({ Outlet: () => null }));
vi.mock("@renderer/components/connected/BranchSwitcherConnected", () => ({
  BranchSwitcherConnected: () => null,
}));
vi.mock("@renderer/components/connected/NavigationTabsConnected", () => ({
  NavigationTabsConnected: () => null,
}));
vi.mock("@renderer/components/connected/PushButtonConnected", () => ({
  PushButtonConnected: () => null,
}));
vi.mock("@renderer/components/connected/RepositoryBreadcrumbConnected", () => ({
  RepositoryBreadcrumbConnected: () => null,
}));
vi.mock("@renderer/components/connected/RepositoryNameConnected", () => ({
  RepositoryNameConnected: () => null,
}));
vi.mock("@renderer/components/connected/SyncButtonConnected", () => ({
  SyncButtonConnected: () => null,
}));
vi.mock("@renderer/components/connected/SettingsMenuConnected", () => ({
  SettingsMenuConnected: () => null,
}));
vi.mock("@renderer/components/connected/ViewPillConnected", () => ({
  ViewPillConnected: () => {
    useEffect(() => {
      viewPillMount();
    }, []);
    return null;
  },
}));

const unloadRepository = vi.fn(() => Promise.resolve());
const loreCancel = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  store.scanCommandId = undefined;
  store.repositoryPath = "/repo-1";
  store.writeInFlight = false;
  (
    window as unknown as {
      api: {
        unloadRepository: () => Promise<void>;
        loreCancel: (commandId: string) => void;
      };
    }
  ).api = { unloadRepository, loreCancel };
});

describe("RepositoryRouteLayout", () => {
  it("cancels the repository's in-flight reads on close", () => {
    const { unmount } = render(<RepositoryRouteLayout />);

    expect(cancelReads).not.toHaveBeenCalled();

    unmount();

    expect(vi.mocked(cancelReads).mock.calls.map(([domain]) => domain)).toEqual(
      ["branchList", "revisionHistory"]
    );
  });

  it("dispatches repositoryRouteExited on close", () => {
    const { unmount } = render(<RepositoryRouteLayout />);
    expect(dispatch).not.toHaveBeenCalledWith(repositoryRouteExited());

    unmount();

    expect(dispatch).toHaveBeenCalledWith(repositoryRouteExited());
  });

  it("defers the unload while a write is in flight", () => {
    store.writeInFlight = true;
    const { unmount } = render(<RepositoryRouteLayout />);
    unmount();

    expect(dispatch).toHaveBeenCalledWith(repositoryRouteExited());
    expect(unloadRepository).not.toHaveBeenCalled();
  });

  it("still unloads the repository on close", () => {
    const { unmount } = render(<RepositoryRouteLayout />);
    unmount();

    expect(unloadRepository).toHaveBeenCalledTimes(1);
  });

  // A scan runs for minutes on a large repo and holds the status queue key the
  // whole time, so the next repository would queue behind the one being left.
  it("cancels an in-flight scan on close", () => {
    store.scanCommandId = "scan-1";
    const { unmount } = render(<RepositoryRouteLayout />);

    expect(loreCancel).not.toHaveBeenCalled();

    unmount();

    expect(loreCancel).toHaveBeenCalledExactlyOnceWith("scan-1");
  });

  it("cancels nothing when no scan is in flight", () => {
    const { unmount } = render(<RepositoryRouteLayout />);
    unmount();

    expect(loreCancel).not.toHaveBeenCalled();
  });

  // The id is read through a ref: a scan that started after mount must still be
  // cancellable, and one that settled before unmount must not be re-cancelled.
  it("cancels the scan in flight at unmount, not at mount", () => {
    store.scanCommandId = undefined;
    const { unmount, rerender } = render(<RepositoryRouteLayout />);

    store.scanCommandId = "scan-2";
    rerender(<RepositoryRouteLayout />);
    unmount();

    expect(loreCancel).toHaveBeenCalledExactlyOnceWith("scan-2");
  });

  // Proves the fix for the same-id, different-path clone-switch case the
  // key above exists for.
  it("remounts the view pill when the active repository's path changes", () => {
    const { rerender } = render(<RepositoryRouteLayout />);
    expect(viewPillMount).toHaveBeenCalledTimes(1);

    store.repositoryPath = "/repo-1-second-clone";
    rerender(<RepositoryRouteLayout />);

    expect(viewPillMount).toHaveBeenCalledTimes(2);
  });

  it("does not remount the view pill on an unrelated re-render", () => {
    const { rerender } = render(<RepositoryRouteLayout />);
    expect(viewPillMount).toHaveBeenCalledTimes(1);

    store.scanCommandId = "scan-3";
    rerender(<RepositoryRouteLayout />);

    expect(viewPillMount).toHaveBeenCalledTimes(1);
  });
});
