// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ScanRepositoryBannerConnected } from "../ScanRepositoryBannerConnected";

// Selector values are driven per-test; the component only reads them.
const selectorValues: Record<string, unknown> = {};

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: (selector: { _key?: string }) =>
    selectorValues[selector._key ?? ""],
}));

// Each selector is replaced by a tagged stub so useAppSelector can look up the
// value this test wants without building a real store.
vi.mock("@renderer/state/selectors/lastLoadedRepositorySelector", () => {
  const tag = (key: string) => Object.assign(() => undefined, { _key: key });
  return {
    currentRepositoryFileCountSelector: tag("fileCount"),
    currentRepositoryFilesTreeNodesSelector: tag("filesTreeNodes"),
    currentRepositoryIsBigRepoSelector: tag("isBigRepo"),
    currentRepositoryLastScannedAtSelector: tag("lastScannedAt"),
    currentRepositoryRemainingScanPathsSelector: tag("remainingScanPaths"),
    currentRepositoryScanCommandIdSelector: tag("scanCommandId"),
    currentRepositoryScanEstimatedDurationMsSelector: tag(
      "scanEstimatedDurationMs"
    ),
    currentRepositoryScanScopePathSelector: tag("scanScopePath"),
    currentRepositoryScanStartedAtSelector: tag("scanStartedAt"),
    currentRepositoryScanStateSelector: tag("scanState"),
    currentRepositoryUnscannedChangesSelector: tag("unscannedChanges"),
    lastLoadedRepositoryActiveViewRulesSelector: tag("activeViewRules"),
    lastLoadedRepositoryIdSelector: tag("repositoryId"),
    lastLoadedRepositoryOutOfViewPathsSelector: tag("outOfViewPaths"),
    lastLoadedRepositoryRepositoryPathSelector: tag("repositoryPath"),
    lastLoadedRepositoryRevisionLocalSelector: tag("revisionLocal"),
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock("@renderer/state/actions/loreRepositoryScan", () => ({
  loreRepositoryScan: (arg: unknown) => ({ type: "lore/repositoryScan", arg }),
}));

const dispatchMock = vi.fn();
let loreCancelMock: ReturnType<typeof vi.fn>;

function setState(over: Record<string, unknown>) {
  Object.keys(selectorValues).forEach((k) => delete selectorValues[k]);
  Object.assign(
    selectorValues,
    {
      repositoryPath: "/repo",
      repositoryId: "repo-1",
      isBigRepo: true,
      fileCount: 2_000_000,
      filesTreeNodes: [
        {
          name: "Content",
          relativePath: "Content",
          fullPath: "/repo/Content",
          type: "directory",
          children: [],
        },
      ],
      scanState: "scanning",
      scanCommandId: "cmd-1",
      scanStartedAt: undefined,
      scanEstimatedDurationMs: undefined,
      lastScannedAt: undefined,
      scanScopePath: undefined,
    },
    over
  );
}

beforeEach(() => {
  dispatchMock.mockReset();
  loreCancelMock = vi.fn();
  (window as unknown as { api: { loreCancel: unknown } }).api = {
    loreCancel: loreCancelMock,
  };
});

describe("ScanRepositoryBannerConnected — Stop", () => {
  // The whole point of holding the id in the store: Stop works on any mount of
  // the banner, including one that never dispatched the scan itself.
  it("cancels the scan by the commandId held in the store", () => {
    setState({ scanState: "scanning", scanCommandId: "cmd-42" });
    render(<ScanRepositoryBannerConnected />);

    fireEvent.click(screen.getByText("filesTree.scanBanner.stop"));

    expect(loreCancelMock).toHaveBeenCalledWith("cmd-42");
    // Cancelling must not dispatch a fresh scan.
    expect(dispatchMock).not.toHaveBeenCalled();
  });

  // A restored "scanning" whose command died with the last session: the button
  // must grey out rather than silently no-op.
  it("disables Stop when there is no commandId to cancel", () => {
    setState({ scanState: "scanning", scanCommandId: undefined });
    render(<ScanRepositoryBannerConnected />);

    const stop = screen
      .getByText("filesTree.scanBanner.stop")
      .closest("button") as HTMLButtonElement;
    expect(stop.disabled).toBe(true);

    fireEvent.click(stop);
    expect(loreCancelMock).not.toHaveBeenCalled();
  });

  it("starts a scan and cancels nothing when not scanning", async () => {
    setState({ scanState: "unscanned", scanCommandId: undefined });
    render(<ScanRepositoryBannerConnected />);

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    await waitFor(() => expect(dispatchMock).toHaveBeenCalledTimes(1));
    expect(loreCancelMock).not.toHaveBeenCalled();
  });
});

describe("ScanRepositoryBannerConnected — unscanned watcher changes", () => {
  it("shows the changes on a scanned repository and scans their folder", () => {
    setState({
      scanState: "scanned",
      scanCommandId: undefined,
      lastScannedAt: Date.now(),
      unscannedChanges: {
        folderPath: "/repo/Content",
        folderRelativePath: "Content",
      },
    });
    render(<ScanRepositoryBannerConnected />);

    expect(
      screen.getByText(
        'filesTree.scanBanner.changesDetectedInFolder:{"folder":"Content"}'
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    expect(dispatchMock).toHaveBeenCalledWith({
      type: "lore/repositoryScan",
      arg: {
        reason: "user-folder",
        repositoryPath: "/repo",
        repositoryId: "repo-1",
        folderPath: "/repo/Content",
        folderRelativePath: "Content",
        showProgress: true,
      },
    });
  });

  it("scopes root-level overflow Scan now on a large repo instead of scanning the full repo", async () => {
    setState({
      scanState: "scanned",
      scanCommandId: undefined,
      lastScannedAt: Date.now(),
      isBigRepo: true,
      fileCount: 2_000_000,
      filesTreeNodes: [
        {
          name: "Content",
          relativePath: "Content",
          fullPath: "/repo/Content",
          type: "directory",
          children: [],
        },
        {
          name: "Source",
          relativePath: "Source",
          fullPath: "/repo/Source",
          type: "directory",
          children: [],
        },
      ],
      unscannedChanges: {
        folderPath: "/repo",
        folderRelativePath: "",
      },
    });
    render(<ScanRepositoryBannerConnected />);

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith({
        type: "lore/repositoryScan",
        arg: {
          reason: "user-folder",
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          folderPaths: ["/repo/Content", "/repo/Source"],
          folderRelativePaths: ["Content", "Source"],
          remainingFolderRelativePaths: [],
          showProgress: true,
        },
      })
    );
  });
});

describe("ScanRepositoryBannerConnected — large-repo scoping, progress/ETA, and folder cancel", () => {
  it("scopes Scan now to loaded folders on large repos and never starts an unscoped scan", async () => {
    setState({
      scanState: "unscanned",
      scanCommandId: undefined,
      isBigRepo: true,
      fileCount: 2_000_000,
      filesTreeNodes: [
        {
          name: "Engine",
          relativePath: "Engine",
          fullPath: "/repo/Engine",
          type: "directory",
          children: [],
        },
      ],
    });
    render(<ScanRepositoryBannerConnected />);

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    await waitFor(() =>
      expect(dispatchMock).toHaveBeenCalledWith({
        type: "lore/repositoryScan",
        arg: {
          reason: "user",
          repositoryPath: "/repo",
          repositoryId: "repo-1",
          folderPath: "/repo/Engine",
          folderRelativePath: "Engine",
          remainingFolderRelativePaths: [],
          showProgress: true,
        },
      })
    );
  });

  it("shows guidance banner instead of running an unscoped scan when no folders are loaded on an uncounted repo", () => {
    setState({
      scanState: "unscanned",
      scanCommandId: undefined,
      isBigRepo: false,
      fileCount: undefined,
      filesTreeNodes: [],
    });
    render(<ScanRepositoryBannerConnected />);

    fireEvent.click(screen.getByText("filesTree.scanBanner.scanNow"));

    expect(dispatchMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls[0]?.[0]?.type).not.toBe(
      "lore/repositoryScan"
    );
  });

  it("renders Stop and elapsed + ETA during a folder-scoped scan and cancels by commandId", () => {
    const NOW = 1_700_000_010_000;
    const dateSpy = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      setState({
        scanState: "scanning-folder",
        scanScopePath: "Content/Maps",
        scanCommandId: "cmd-folder-9",
        scanStartedAt: NOW - 10_000,
        scanEstimatedDurationMs: 40_000,
      });
      render(<ScanRepositoryBannerConnected />);

      expect(
        screen.getByText(
          'filesTree.scanBanner.progressWithEta:{"elapsed":"10s","remaining":"30s"}'
        )
      ).toBeTruthy();

      fireEvent.click(screen.getByText("filesTree.scanBanner.stop"));
      expect(loreCancelMock).toHaveBeenCalledWith("cmd-folder-9");
    } finally {
      dateSpy.mockRestore();
    }
  });
});
