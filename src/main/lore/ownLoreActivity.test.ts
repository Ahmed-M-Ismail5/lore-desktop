// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { REPOSITORY_WATCH_DEBOUNCE_MS } from "@shared/fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetOwnLoreActivityForTests,
  beginOwnLoreActivity,
  isCausedByOwnLoreActivity,
  isOwnLoreActivity,
  isSameLoreRepository,
  noteIgnoredMetaChange,
  onMissedMetaChange,
  replayIgnoredMetaChangesOnFocus,
} from "./ownLoreActivity";

const REPO = process.platform === "win32" ? "D:\\repo" : "/repo";
const QUIET_MS = REPOSITORY_WATCH_DEBOUNCE_MS + 500;

describe("ownLoreActivity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetOwnLoreActivityForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is idle when no command has run", () => {
    expect(isOwnLoreActivity(REPO)).toBe(false);
  });

  it("counts a running command as own activity", () => {
    const end = beginOwnLoreActivity(REPO);
    vi.advanceTimersByTime(60_000);
    expect(isOwnLoreActivity(REPO)).toBe(true);
    end(true);
  });

  it("keeps counting for the quiet window after the last command ends", () => {
    const end = beginOwnLoreActivity(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS - 1);
    expect(isOwnLoreActivity(REPO)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(isOwnLoreActivity(REPO)).toBe(false);
  });

  it("stays active until every overlapping command ends", () => {
    const endFirst = beginOwnLoreActivity(REPO);
    const endSecond = beginOwnLoreActivity(REPO);
    endFirst(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(isOwnLoreActivity(REPO)).toBe(true);
    endSecond(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(isOwnLoreActivity(REPO)).toBe(false);
  });

  it("ignores a second end call for the same command", () => {
    const endFirst = beginOwnLoreActivity(REPO);
    const endSecond = beginOwnLoreActivity(REPO);
    endFirst(true);
    endFirst(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(isOwnLoreActivity(REPO)).toBe(true);
    endSecond(true);
  });

  it("does not count another repository's commands", () => {
    const other = process.platform === "win32" ? "D:\\other" : "/other";
    const end = beginOwnLoreActivity(other);
    expect(isOwnLoreActivity(REPO)).toBe(false);
    end(true);
  });

  it("ignores commands with no repository", () => {
    const end = beginOwnLoreActivity("");
    expect(isOwnLoreActivity(REPO)).toBe(false);
    end(true);
  });

  it.runIf(process.platform === "win32")(
    "matches the repository regardless of path case",
    () => {
      const end = beginOwnLoreActivity("d:\\REPO");
      expect(isOwnLoreActivity(REPO)).toBe(true);
      end(true);
    }
  );
});

describe("missed meta-change replay", () => {
  const LONG_MS = 5_000;
  let replayed: string[];

  const runCommand = (ms: number) => {
    const end = beginOwnLoreActivity(REPO);
    vi.advanceTimersByTime(ms);
    return end;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    __resetOwnLoreActivityForTests();
    replayed = [];
    onMissedMetaChange((path) => replayed.push(path));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("replays one change after a long busy period that ignored one", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS - 1);
    expect(replayed).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(replayed).toEqual([REPO]);
    vi.advanceTimersByTime(60_000);
    expect(replayed).toHaveLength(1);
  });

  it("does not replay after a short busy period", () => {
    const end = runCommand(LONG_MS - 1);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toEqual([]);
  });

  it("does not replay when nothing was ignored", () => {
    runCommand(LONG_MS)(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toEqual([]);
  });

  it("treats back-to-back commands as one busy period", () => {
    runCommand(3_000)(true);
    vi.advanceTimersByTime(QUIET_MS - 1);
    noteIgnoredMetaChange(REPO);
    runCommand(3_000)(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toEqual([REPO]);
  });

  it("waits for a command that starts during the quiet window", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS - 1);
    const endNext = runCommand(10_000);
    expect(replayed).toEqual([]);
    endNext();
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toEqual([REPO]);
  });

  it("does not let the replayed refresh trigger another replay", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    const endRefresh = runCommand(500);
    noteIgnoredMetaChange(REPO);
    endRefresh();
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toHaveLength(1);
  });

  it("still replays when the timer fires a millisecond early", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    // Node timers can run 1 ms before Date.now() says the delay has passed.
    vi.setSystemTime(Date.now() - 1);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toEqual([REPO]);
  });

  it("does not let a slow replay refresh replay itself", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toHaveLength(1);

    // Every replay starts a refresh that takes 5 s and writes .lore while it
    // runs, as on a large repository.
    let refreshes = 0;
    while (refreshes < 10 && replayed.length > refreshes) {
      refreshes++;
      const endRefresh = runCommand(LONG_MS);
      noteIgnoredMetaChange(REPO);
      endRefresh();
      vi.advanceTimersByTime(QUIET_MS);
    }
    expect(refreshes).toBe(1);
    expect(replayed).toHaveLength(1);
  });

  it("treats a refresh that starts late as the replay's own", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toHaveLength(1);

    // The replay's refresh waited in a queue before its first command.
    vi.advanceTimersByTime(5_000);
    const endRefresh = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    endRefresh();
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toHaveLength(1);
  });

  it("flags changes again in work that starts long after a replay", () => {
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);

    vi.advanceTimersByTime(60_000);
    const endLater = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    endLater();
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toHaveLength(2);
  });

  it("stops after unsubscribing", () => {
    const stop = onMissedMetaChange((path) => replayed.push(path));
    stop();
    const end = runCommand(LONG_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    expect(replayed).toEqual([]);
  });
});

describe("isSameLoreRepository", () => {
  it("matches the same path and rejects another", () => {
    expect(isSameLoreRepository(REPO, REPO)).toBe(true);
    expect(
      isSameLoreRepository(
        REPO,
        process.platform === "win32" ? "D:\\other" : "/other"
      )
    ).toBe(false);
  });
});

describe("replay on window focus", () => {
  const SHORT_MS = 500;
  let replayed: string[];

  const ignoreDuringShortCommand = () => {
    const end = beginOwnLoreActivity(REPO);
    vi.advanceTimersByTime(SHORT_MS);
    noteIgnoredMetaChange(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    __resetOwnLoreActivityForTests();
    replayed = [];
    onMissedMetaChange((path) => replayed.push(path));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("sends a change ignored during a short command on the next focus", () => {
    ignoreDuringShortCommand();
    expect(replayed).toEqual([]);

    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toEqual([REPO]);

    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toHaveLength(1);
  });

  it("does nothing on focus when nothing was ignored", () => {
    const end = beginOwnLoreActivity(REPO);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toEqual([]);
  });

  it("waits for a focus while the app is not busy", () => {
    ignoreDuringShortCommand();
    const end = beginOwnLoreActivity(REPO);
    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toEqual([]);
    end(true);
    vi.advanceTimersByTime(QUIET_MS);
    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toEqual([REPO]);
  });

  it("does not let the focus replay's refresh queue another replay", () => {
    ignoreDuringShortCommand();
    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toHaveLength(1);

    ignoreDuringShortCommand();
    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toHaveLength(1);
  });

  it("drops a change ignored more than ten minutes ago", () => {
    ignoreDuringShortCommand();
    vi.advanceTimersByTime(10 * 60_000);
    replayIgnoredMetaChangesOnFocus();
    expect(replayed).toEqual([]);
  });
});

describe("isCausedByOwnLoreActivity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetOwnLoreActivityForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("is false when the app is idle", () => {
    expect(isCausedByOwnLoreActivity(REPO, Date.now())).toBe(false);
  });

  it("treats a change that began during the busy period as the app's own", () => {
    const end = beginOwnLoreActivity(REPO);
    vi.advanceTimersByTime(100);
    expect(isCausedByOwnLoreActivity(REPO, Date.now())).toBe(true);
    end(true);
  });

  it("treats a change that began before the busy period as an outside one", () => {
    const cliWriteAt = Date.now();
    vi.advanceTimersByTime(1_000);
    const end = beginOwnLoreActivity(REPO);
    vi.advanceTimersByTime(500);
    expect(isCausedByOwnLoreActivity(REPO, cliWriteAt)).toBe(false);
    end(true);
  });
});
