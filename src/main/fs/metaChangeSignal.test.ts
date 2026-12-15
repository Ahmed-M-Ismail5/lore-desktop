// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { metaChangeSignal, replayMissedMetaChanges } from "./metaChangeSignal";
import {
  isCausedByOwnLoreActivity,
  noteIgnoredMetaChange,
  onMissedMetaChange,
  reconcileRepositoryEpoch,
} from "../lore/ownLoreActivity";
import { hasRepositoryMarker } from "../utils/repositoryMarker";

vi.mock("electron-log", () => ({ default: { info: vi.fn() } }));
vi.mock("../lore/ownLoreActivity", () => ({
  isCausedByOwnLoreActivity: vi.fn(),
  isSameLoreRepository: (a: string, b: string) => a === b,
  noteIgnoredMetaChange: vi.fn(),
  onMissedMetaChange: vi.fn(),
  reconcileRepositoryEpoch: vi.fn(),
}));
vi.mock("../utils/repositoryMarker", () => ({ hasRepositoryMarker: vi.fn() }));

describe("metaChangeSignal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(hasRepositoryMarker).mockReturnValue(true);
    vi.mocked(isCausedByOwnLoreActivity).mockReturnValue(false);
    vi.mocked(reconcileRepositoryEpoch).mockReturnValue("unavailable");
  });

  it("reports an outside write the epoch shows, even during own activity", () => {
    vi.mocked(reconcileRepositoryEpoch).mockReturnValue("outside");
    vi.mocked(isCausedByOwnLoreActivity).mockReturnValue(true);
    expect(metaChangeSignal("/repo", 1_000)).toBe(
      ipcEvent.REPOSITORY_META_CHANGE
    );
    expect(noteIgnoredMetaChange).not.toHaveBeenCalled();
  });

  it.each(["seen", "pending"] as const)(
    "stays quiet without the time window when the epoch is %s",
    (verdict) => {
      vi.mocked(reconcileRepositoryEpoch).mockReturnValue(verdict);
      expect(metaChangeSignal("/repo", 1_000)).toBeNull();
      expect(isCausedByOwnLoreActivity).not.toHaveBeenCalled();
      expect(noteIgnoredMetaChange).not.toHaveBeenCalled();
    }
  );

  it("falls back to the time window: reports an outside change", () => {
    expect(metaChangeSignal("/repo", 1_000)).toBe(
      ipcEvent.REPOSITORY_META_CHANGE
    );
  });

  it("stays quiet while Desktop's own Lore commands may be behind it", () => {
    vi.mocked(isCausedByOwnLoreActivity).mockReturnValue(true);
    expect(metaChangeSignal("/repo", 1_000)).toBeNull();
    expect(noteIgnoredMetaChange).toHaveBeenCalledWith("/repo");
  });

  it("passes when the change began to the activity check", () => {
    metaChangeSignal("/repo", 1_234);
    expect(isCausedByOwnLoreActivity).toHaveBeenCalledWith("/repo", 1_234);
  });

  it("still reports a deleted metadata folder during own activity", () => {
    vi.mocked(hasRepositoryMarker).mockReturnValue(false);
    vi.mocked(isCausedByOwnLoreActivity).mockReturnValue(true);
    expect(metaChangeSignal("/repo", 1_000)).toBe(
      ipcEvent.REPOSITORY_METADATA_MISSING
    );
  });
});

describe("replayMissedMetaChanges", () => {
  const listen = () => {
    const send = vi.fn();
    replayMissedMetaChanges("/repo", send);
    const listener = vi.mocked(onMissedMetaChange).mock.calls.at(-1)![0];
    return { send, listener };
  };

  beforeEach(() => {
    vi.mocked(hasRepositoryMarker).mockReturnValue(true);
  });

  it("sends a meta change for the watched repository", () => {
    const { send, listener } = listen();
    listener("/repo", "replay");
    expect(send).toHaveBeenCalledWith(ipcEvent.REPOSITORY_META_CHANGE);
  });

  it("sends a meta change for an outside write found as own activity settles", () => {
    const { send, listener } = listen();
    listener("/repo", "outsideWrite");
    expect(send).toHaveBeenCalledExactlyOnceWith(
      ipcEvent.REPOSITORY_META_CHANGE
    );
  });

  it("ignores another repository's busy period", () => {
    const { send, listener } = listen();
    listener("/other", "replay");
    expect(send).not.toHaveBeenCalled();
  });

  it("stays quiet once the metadata folder is gone", () => {
    const { send, listener } = listen();
    vi.mocked(hasRepositoryMarker).mockReturnValue(false);
    listener("/repo", "replay");
    expect(send).not.toHaveBeenCalled();
  });
});
