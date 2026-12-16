// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import path from "path";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  admitCommandLineRepository,
  createRepositoryOpenHandlers,
} from "../repositoryOpenOrigins";
import { evictVerifiedRoot } from "../utils/repositoryRoot";

const { admitRepository } = vi.hoisted(() => ({
  admitRepository: vi.fn(),
}));

vi.mock("../fs/repositoryRegistry", () => ({ admitRepository }));

const root = mkdtempSync(path.join(tmpdir(), "open-origins-"));
const repo = path.join(root, "repo");
const plainFolder = path.join(root, "plain");
mkdirSync(path.join(repo, ".lore"), { recursive: true });
mkdirSync(plainFolder);

const openRepository = vi.fn();
const isRepository = vi.fn(async (_p: string) => false);
const onNotRepository = vi.fn();
const onInconclusive = vi.fn();
const handlers = createRepositoryOpenHandlers(
  openRepository,
  isRepository,
  onNotRepository,
  onInconclusive
);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  admitRepository.mockReset();
  openRepository.mockReset();
  onNotRepository.mockReset();
  onInconclusive.mockReset();
  isRepository.mockReset();
  isRepository.mockResolvedValue(false);
  // plainFolder is shared across tests; without this, one test's SDK "yes"
  // would leave it cached as verified for the next test's SDK "no".
  evictVerifiedRoot(plainFolder);
});

describe("createRepositoryOpenHandlers", () => {
  it("opens and registers a menu Open pick that is a repository", async () => {
    await handlers.openFromMenuDialog(repo);
    expect(admitRepository).toHaveBeenCalledWith(repo, "menu-open");
    expect(openRepository).toHaveBeenCalledWith(repo);
    expect(onNotRepository).not.toHaveBeenCalled();
  });

  it("opens a menu Open pick without a marker once the SDK confirms it", async () => {
    isRepository.mockResolvedValue(true);
    await handlers.openFromMenuDialog(plainFolder);
    expect(admitRepository).toHaveBeenCalledWith(plainFolder, "menu-open");
    expect(openRepository).toHaveBeenCalledWith(plainFolder);
  });

  it("reports a menu Open pick the SDK rejects instead of opening it", async () => {
    await handlers.openFromMenuDialog(plainFolder);
    expect(onNotRepository).toHaveBeenCalledWith(plainFolder);
    expect(openRepository).not.toHaveBeenCalled();
    expect(admitRepository).not.toHaveBeenCalled();
  });

  it("reports an inconclusive check instead of opening or probing again", async () => {
    isRepository.mockRejectedValue(new Error("boom"));
    await handlers.openFromMenuDialog(plainFolder);
    expect(onInconclusive).toHaveBeenCalledWith(plainFolder);
    expect(onNotRepository).not.toHaveBeenCalled();
    expect(admitRepository).not.toHaveBeenCalled();
    expect(openRepository).not.toHaveBeenCalled();
  });

  it("keeps a later open from overtaking a pending menu Open check", async () => {
    let tail: Promise<void> = Promise.resolve();
    const serial = (task: () => Promise<void>) => {
      const run = tail.then(task);
      tail = run.catch(() => {});
      return run;
    };
    const queued = createRepositoryOpenHandlers(
      openRepository,
      isRepository,
      onNotRepository,
      onInconclusive,
      serial
    );
    let resolveCheck: (value: boolean) => void = () => {};
    isRepository.mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolveCheck = resolve;
      })
    );

    const menuOpen = queued.openFromMenuDialog(plainFolder);
    queued.openRecent(repo);
    await vi.waitFor(() => expect(isRepository).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(openRepository).not.toHaveBeenCalled();

    resolveCheck(true);
    await menuOpen;
    await vi.waitFor(() => expect(openRepository).toHaveBeenCalledTimes(2));
    expect(openRepository.mock.calls.map(([p]) => p)).toEqual([
      plainFolder,
      repo,
    ]);
  });

  it("registers a second instance's repository without delaying the open", async () => {
    handlers.openFromSecondInstance(repo);
    expect(openRepository).toHaveBeenCalledWith(repo);

    await vi.waitFor(() =>
      expect(admitRepository).toHaveBeenCalledWith(repo, "second-instance")
    );
  });

  it("does not register a second instance's path the SDK also rejects", async () => {
    handlers.openFromSecondInstance(plainFolder);
    await vi.waitFor(() => expect(isRepository).toHaveBeenCalled());
    expect(admitRepository).not.toHaveBeenCalled();
    expect(openRepository).toHaveBeenCalledWith(plainFolder);
  });

  it("opens an empty second-instance request without registering", () => {
    handlers.openFromSecondInstance("");
    expect(isRepository).not.toHaveBeenCalled();
    expect(admitRepository).not.toHaveBeenCalled();
    expect(openRepository).toHaveBeenCalledWith("");
  });

  it("opens a recent project without registering it", () => {
    handlers.openRecent(repo);
    expect(admitRepository).not.toHaveBeenCalled();
    expect(openRepository).toHaveBeenCalledWith(repo);
  });
});

describe("admitCommandLineRepository", () => {
  it("registers a repository the user launched the app with", async () => {
    admitCommandLineRepository(repo, false, isRepository);

    await vi.waitFor(() =>
      expect(admitRepository).toHaveBeenCalledWith(repo, "cli")
    );
  });

  it("registers a launch path without a marker once the SDK confirms it", async () => {
    isRepository.mockResolvedValue(true);
    admitCommandLineRepository(plainFolder, false, isRepository);

    await vi.waitFor(() =>
      expect(admitRepository).toHaveBeenCalledWith(plainFolder, "cli")
    );
  });

  it("does not register a launch path the SDK also rejects", async () => {
    admitCommandLineRepository(plainFolder, false, isRepository);
    await vi.waitFor(() => expect(isRepository).toHaveBeenCalled());
    expect(admitRepository).not.toHaveBeenCalled();
  });

  it("does not register in an instance spawned by Open Recent", () => {
    admitCommandLineRepository(repo, true, isRepository);
    expect(isRepository).not.toHaveBeenCalled();
    expect(admitRepository).not.toHaveBeenCalled();
  });

  it("ignores a launch without a path", () => {
    admitCommandLineRepository("", false, isRepository);
    expect(isRepository).not.toHaveBeenCalled();
    expect(admitRepository).not.toHaveBeenCalled();
  });
});
