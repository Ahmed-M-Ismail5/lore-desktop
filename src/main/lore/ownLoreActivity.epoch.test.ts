// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

import { ipcEvent } from "@shared/ipcEvents";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  __resetOwnLoreActivityForTests,
  beginOwnLoreActivity,
  onMissedMetaChange,
  reconcileRepositoryEpoch,
  trackRepositoryEpoch,
} from "./ownLoreActivity";
import { metaChangeSignal } from "../fs/metaChangeSignal";

vi.mock("electron-log", () => ({ default: { info: vi.fn() } }));

const STORE_ID = "0102030405060708";

let repo: string;
let counter: bigint;
let missed: ReturnType<typeof vi.fn>;

const epochFile = () => join(repo, ".lore", "mutable", "epoch");

const writeEpoch = (value: bigint, id = STORE_ID) => {
  const buffer = Buffer.alloc(16);
  Buffer.from(id, "hex").copy(buffer, 0);
  buffer.writeBigUInt64LE(value, 8);
  writeFileSync(epochFile(), buffer);
};

const claimWrite = () => {
  counter += 1n;
  writeEpoch(counter);
};

const runRead = (during?: () => void) => {
  const end = beginOwnLoreActivity(repo, false);
  during?.();
  end(true);
};

const runWrite = (advances: boolean, during?: () => void, succeeded = true) => {
  const end = beginOwnLoreActivity(repo, true);
  if (advances) claimWrite();
  during?.();
  end(succeeded);
};

describe("ownLoreActivity epoch", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    __resetOwnLoreActivityForTests();
    repo = mkdtempSync(join(tmpdir(), "lore-epoch-"));
    mkdirSync(join(repo, ".lore", "mutable"), { recursive: true });
    counter = 155n;
    writeEpoch(counter);
    missed = vi.fn();
    onMissedMetaChange(missed);
    trackRepositoryEpoch(repo);
  });

  afterEach(() => {
    __resetOwnLoreActivityForTests();
    vi.useRealTimers();
    rmSync(repo, { recursive: true, force: true });
  });

  it("treats an own write with the matching epoch as seen", () => {
    runWrite(true);

    expect(missed).not.toHaveBeenCalled();
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  it("treats overlapping own writes as seen once both settle", () => {
    const endFirst = beginOwnLoreActivity(repo, true);
    const endSecond = beginOwnLoreActivity(repo, true);
    claimWrite();
    claimWrite();
    endFirst(true);
    expect(reconcileRepositoryEpoch(repo)).toBe("pending");
    endSecond(true);

    expect(missed).not.toHaveBeenCalled();
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  it("causes no signal for reads", () => {
    runRead();
    runRead();

    expect(missed).not.toHaveBeenCalled();
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  it("reports an outside write while idle exactly once", () => {
    claimWrite();

    expect(reconcileRepositoryEpoch(repo)).toBe("outside");
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
    runRead();
    expect(missed).not.toHaveBeenCalled();
  });

  it("reports an outside write during an own read when the read settles", () => {
    runRead(claimWrite);

    expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  it("holds an outside write during an own write, then reports it", () => {
    const end = beginOwnLoreActivity(repo, true);
    claimWrite();
    claimWrite();
    expect(reconcileRepositoryEpoch(repo)).toBe("pending");
    end(true);

    expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  it("reports an outside write during an own command that failed without writing", () => {
    runWrite(false, claimWrite, false);

    expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  it("reports an outside write held while an own command ran, once that command fails", () => {
    const end = beginOwnLoreActivity(repo, true);
    claimWrite();
    expect(reconcileRepositoryEpoch(repo)).toBe("pending");
    end(false);

    expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
  });

  it("refreshes when a failed own command did write", () => {
    runWrite(true, undefined, false);

    expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
  });

  it("counts only the successful own writes among overlapping ones", () => {
    const endFailed = beginOwnLoreActivity(repo, true);
    const endSucceeded = beginOwnLoreActivity(repo, true);
    claimWrite();
    claimWrite();
    endFailed(false);
    endSucceeded(true);

    expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
  });

  it("does not credit an own write that ended before the outside one", () => {
    runWrite(false);
    claimWrite();

    expect(reconcileRepositoryEpoch(repo)).toBe("outside");
  });

  it("reports a replaced store id as an outside write", () => {
    writeEpoch(counter, "1112131415161718");
    expect(reconcileRepositoryEpoch(repo)).toBe("outside");
  });

  it("converges: one outside write gives one refresh, and its reads and a checkDirty pass give none", () => {
    claimWrite();
    expect(reconcileRepositoryEpoch(repo)).toBe("outside");

    runRead();
    runWrite(true);
    runWrite(false);
    runRead();

    expect(missed).not.toHaveBeenCalled();
    expect(reconcileRepositoryEpoch(repo)).toBe("seen");
  });

  describe("unreadable or unexpected epoch", () => {
    it.each([
      ["missing", () => rmSync(epochFile())],
      ["short", () => writeFileSync(epochFile(), Buffer.alloc(15))],
      ["long", () => writeFileSync(epochFile(), Buffer.alloc(17))],
      [
        "a folder",
        () => {
          rmSync(epochFile());
          mkdirSync(epochFile());
        },
      ],
    ])("is unavailable when the file is %s", (_name, corrupt) => {
      corrupt();
      expect(reconcileRepositoryEpoch(repo)).toBe("unavailable");
    });

    it("falls back to the own-write window", () => {
      writeFileSync(epochFile(), "not an epoch");
      const end = beginOwnLoreActivity(repo, false);

      expect(metaChangeSignal(repo, Date.now())).toBeNull();
      end(true);
      vi.advanceTimersByTime(60_000);
      expect(metaChangeSignal(repo, Date.now())).toBe(
        ipcEvent.REPOSITORY_META_CHANGE
      );
      expect(missed).not.toHaveBeenCalled();
    });

    it("signals the first readable epoch after an unreadable one", () => {
      rmSync(epochFile());
      expect(reconcileRepositoryEpoch(repo)).toBe("unavailable");
      writeEpoch(counter);

      expect(reconcileRepositoryEpoch(repo)).toBe("outside");
    });

    it("refreshes when an own write makes the epoch readable again", () => {
      rmSync(epochFile());
      expect(reconcileRepositoryEpoch(repo)).toBe("unavailable");
      runWrite(false, () => writeEpoch(counter));

      expect(missed).toHaveBeenCalledExactlyOnceWith(repo, "outsideWrite");
    });
  });

  it("decides by the epoch, not the window, while own commands run", () => {
    const end = beginOwnLoreActivity(repo, false);
    expect(metaChangeSignal(repo, Date.now())).toBeNull();
    claimWrite();
    expect(metaChangeSignal(repo, Date.now())).toBe(
      ipcEvent.REPOSITORY_META_CHANGE
    );
    end(true);
    expect(missed).not.toHaveBeenCalled();
  });
});
