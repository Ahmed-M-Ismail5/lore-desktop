// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  MAX_ATTEMPTS,
  TIP_CONFIRM_INTERVAL_MS,
  createBranchSetSync,
} from "../branchSetSync";

import type { BranchSetSync } from "../branchSetSync";
import type { PlatformCallbackPayload } from "@lore-vcs/branch-visualizer";
import type { Branch, Revision } from "@lore-vcs/desktop-plugins-sdk";

const B = (over: Partial<Branch>): Branch =>
  ({
    id: "b1",
    name: "b1",
    location: "local",
    latest: "rev-1",
    isCurrent: false,
    ...over,
  }) as unknown as Branch;

const parse = (
  p: PlatformCallbackPayload
): { tagName: string; data: Record<string, string> } =>
  JSON.parse(p.event) as { tagName: string; data: Record<string, string> };

const tagsOf = (arr: readonly PlatformCallbackPayload[]): string[] =>
  arr.map((p) => parse(p).tagName);

const setup = (): {
  emitted: PlatformCallbackPayload[];
  revisions: ReturnType<typeof vi.fn>;
  sync: BranchSetSync;
} => {
  const emitted: PlatformCallbackPayload[] = [];
  const revisions = vi.fn(async (_id: string) => [] as readonly Revision[]);
  const sync = createBranchSetSync({
    emit: (p) => emitted.push(p),
    reserveSlot: () => (p) => {
      if (p) emitted.push(p);
    },
    readRevisions: (id) => revisions(id),
  });
  return { emitted, revisions, sync };
};

const committedOf = (
  arr: readonly PlatformCallbackPayload[]
): PlatformCallbackPayload[] =>
  arr.filter((p) => parse(p).tagName === "branchCommitted");

describe("branchSetSync", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits nothing on the first (baseline) observation", () => {
    const { emitted, sync } = setup();
    sync.sync([B({ id: "a" }), B({ id: "b" })]);
    expect(emitted).toHaveLength(0);
  });

  it("ignores an undefined observation so the first complete list is the baseline", () => {
    const { emitted, sync } = setup();
    sync.sync(undefined);
    sync.sync([
      B({ id: "a", latest: "0000000" }),
      B({ id: "b", latest: "0000000" }),
    ]);
    sync.sync([
      B({ id: "a", latest: "0000000" }),
      B({ id: "b", latest: "0000000" }),
      B({ id: "c", latest: "0000000" }),
    ]);
    expect(tagsOf(emitted)).toEqual(["branchCreated"]);
    expect(parse(emitted[0]).data.branchId).toBe("c");
  });

  it("toggling remote off resets the baseline without deletions", () => {
    const { emitted, sync } = setup();
    sync.sync([
      B({ id: "main", location: "local", isCurrent: true }),
      B({ id: "remote-only", location: "remote" }),
    ]);

    sync.resetBaseline();
    sync.sync([B({ id: "main", location: "local", isCurrent: true })]);

    expect(emitted).toEqual([]);
  });

  it("diffs against the new baseline after a reset", () => {
    const { emitted, sync } = setup();
    sync.sync([B({ id: "main", isCurrent: true })]);
    sync.resetBaseline();
    sync.sync([
      B({ id: "main", isCurrent: true }),
      B({ id: "extra", latest: "" }),
    ]);
    sync.sync([B({ id: "main", isCurrent: true })]);

    expect(tagsOf(emitted)).toEqual(["branchArchived"]);
  });

  it("emits branchCreated exactly once for an added branch", () => {
    const { emitted, sync } = setup();
    sync.sync([B({ id: "a", latest: "0000000" })]);
    sync.sync([
      B({ id: "a", latest: "0000000" }),
      B({ id: "b", latest: "0000000" }),
    ]);
    expect(tagsOf(emitted)).toEqual(["branchCreated"]);
    expect(parse(emitted[0]).data.branchId).toBe("b");
  });

  it("emits branchArchived exactly once for a removed branch", () => {
    const { emitted, sync } = setup();
    sync.sync([
      B({ id: "a", latest: "0000000" }),
      B({ id: "b", latest: "0000000" }),
    ]);
    sync.sync([B({ id: "a", latest: "0000000" })]);
    expect(tagsOf(emitted)).toEqual(["branchArchived"]);
    expect(parse(emitted[0]).data.branchId).toBe("b");
  });

  it("emits branchSwitched exactly once when the current branch changes", () => {
    const { emitted, sync } = setup();
    sync.sync([
      B({ id: "a", latest: "rev-a", isCurrent: true }),
      B({ id: "b", latest: "rev-b" }),
    ]);
    sync.sync([
      B({ id: "a", latest: "rev-a" }),
      B({ id: "b", latest: "rev-b", isCurrent: true }),
    ]);
    expect(tagsOf(emitted)).toEqual(["branchSwitched"]);
    expect(parse(emitted[0]).data).toMatchObject({
      branchId: "b",
      revisionId: "rev-b",
    });
  });

  it("emits branchPushed exactly once when a remote tip advances", () => {
    const { emitted, sync } = setup();
    sync.sync([B({ id: "a", location: "remote", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "remote", latest: "rev-2" })]);
    expect(tagsOf(emitted)).toEqual(["branchPushed"]);
    expect(parse(emitted[0]).data).toMatchObject({
      branchId: "a",
      revisionId: "rev-2",
    });
  });

  it("polls until the new local tip is readable, then emits branchCommitted once", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    let n = 0;
    revisions.mockImplementation(async () => {
      n += 1;
      return n >= 3 ? ([{ revision: "rev-2" }] as unknown as Revision[]) : [];
    });

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);

    await vi.advanceTimersByTimeAsync(TIP_CONFIRM_INTERVAL_MS * 4);

    const committed = committedOf(emitted);
    expect(committed).toHaveLength(1);
    expect(parse(committed[0]).data).toMatchObject({
      branchId: "a",
      revisionId: "rev-2",
    });
    expect(revisions).toHaveBeenCalledWith("a");
  });

  it("gives up after MAX_ATTEMPTS with no spurious branchCommitted", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([]);

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);

    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );

    expect(committedOf(emitted)).toHaveLength(0);
    expect(revisions).toHaveBeenCalledTimes(MAX_ATTEMPTS);
  });

  it("schedules no timer and starts no read when an unconfirmed read resolves after dispose", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    let settleRead: (revs: readonly Revision[]) => void = () => {};
    revisions.mockImplementation(
      () =>
        new Promise<readonly Revision[]>((resolve) => {
          settleRead = resolve;
        })
    );

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);
    expect(revisions).toHaveBeenCalledTimes(1);

    sync.dispose();
    // The read was already in flight when dispose() cleared pollTimers; its
    // retry must not re-arm the poll into the now-empty set.
    settleRead([]);
    await vi.advanceTimersByTimeAsync(0);

    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );
    expect(revisions).toHaveBeenCalledTimes(1);
    expect(committedOf(emitted)).toHaveLength(0);
  });

  it("emits nothing when a read confirming the tip resolves after dispose", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    let settleRead: (revs: readonly Revision[]) => void = () => {};
    revisions.mockImplementation(
      () =>
        new Promise<readonly Revision[]>((resolve) => {
          settleRead = resolve;
        })
    );

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);

    sync.dispose();
    settleRead([{ revision: "rev-2" }] as unknown as Revision[]);
    await vi.advanceTimersByTimeAsync(0);

    expect(emitted).toHaveLength(0);
  });

  it("starts no tip-confirm read for a branch change observed after dispose", () => {
    const { emitted, revisions, sync } = setup();
    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);

    sync.dispose();
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);

    expect(revisions).not.toHaveBeenCalled();
    expect(emitted).toHaveLength(0);
  });

  // A tip committed while the page is hidden can never confirm (read gates
  // answer from the stale slice), yet it is already recorded as known — so
  // without replay the graph would silently miss it forever.
  it("replays an exhausted tip confirmation and emits once it reads back", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([]);

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );
    expect(committedOf(emitted)).toHaveLength(0);

    // Shown again: reads are live, the tip is readable now.
    revisions.mockResolvedValue([
      { revision: "rev-2" },
    ] as unknown as readonly Revision[]);
    sync.replayUnconfirmed();
    await vi.advanceTimersByTimeAsync(0);

    const committed = committedOf(emitted);
    expect(committed).toHaveLength(1);
    expect(parse(committed[0]).data).toMatchObject({
      branchId: "a",
      revisionId: "rev-2",
    });
  });

  it("replay drops a parked tip the branch has since advanced past", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([]);

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );

    // The branch advances again before the replay; rev-3 is readable.
    revisions.mockResolvedValue([
      { revision: "rev-3" },
    ] as unknown as readonly Revision[]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-3" })]);
    await vi.advanceTimersByTimeAsync(0);
    const afterAdvance = committedOf(emitted).length;

    sync.replayUnconfirmed();
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );

    // No rev-2 emit: only rev-3's own confirmation counts.
    const revs = committedOf(emitted).map((p) => parse(p).data.revisionId);
    expect(revs).not.toContain("rev-2");
    expect(committedOf(emitted)).toHaveLength(afterAdvance);
  });

  it("an older poll exhausting after a newer one does not displace the newer parked tip", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([]);
    let releaseOldRead: (revs: readonly Revision[]) => void = () => {};
    revisions.mockImplementationOnce(
      () =>
        new Promise<readonly Revision[]>((resolve) => {
          releaseOldRead = resolve;
        })
    );

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-3" })]);
    // rev-3 exhausts and parks while rev-2's first read is still outstanding.
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );
    releaseOldRead([]);
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );

    revisions.mockResolvedValue([
      { revision: "rev-3" },
    ] as unknown as readonly Revision[]);
    sync.replayUnconfirmed();
    await vi.advanceTimersByTimeAsync(0);

    const revs = committedOf(emitted).map((p) => parse(p).data.revisionId);
    expect(revs).toEqual(["rev-3"]);
  });

  it("replay after dispose starts no read and emits nothing", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([]);

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );
    const readsBefore = revisions.mock.calls.length;

    sync.dispose();
    revisions.mockResolvedValue([
      { revision: "rev-2" },
    ] as unknown as readonly Revision[]);
    sync.replayUnconfirmed();
    await vi.advanceTimersByTimeAsync(TIP_CONFIRM_INTERVAL_MS * 2);

    expect(revisions).toHaveBeenCalledTimes(readsBefore);
    expect(committedOf(emitted)).toHaveLength(0);
  });

  it("replay after a successful confirm is a no-op", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([
      { revision: "rev-2" },
    ] as unknown as readonly Revision[]);

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(committedOf(emitted)).toHaveLength(1);

    sync.replayUnconfirmed();
    await vi.advanceTimersByTimeAsync(TIP_CONFIRM_INTERVAL_MS * 2);

    expect(committedOf(emitted)).toHaveLength(1);
  });

  it("dispose cancels a pending tip-confirm poll", async () => {
    vi.useFakeTimers();
    const { emitted, revisions, sync } = setup();
    revisions.mockResolvedValue([]);

    sync.sync([B({ id: "a", location: "local", latest: "rev-1" })]);
    sync.sync([B({ id: "a", location: "local", latest: "rev-2" })]);

    // Let the first read resolve and schedule its retry timer.
    await vi.advanceTimersByTimeAsync(0);
    sync.dispose();
    await vi.advanceTimersByTimeAsync(
      TIP_CONFIRM_INTERVAL_MS * (MAX_ATTEMPTS + 2)
    );

    expect(committedOf(emitted)).toHaveLength(0);
    // Only the initial synchronous read ran; the poll never resumed.
    expect(revisions).toHaveBeenCalledTimes(1);
  });
});
