// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import {
  BRANCH_PUSH_COALESCE_MS,
  MAX_PENDING_BRANCH_PUSHES,
  QUIT_CLOSE_CAP_MS,
  RESUBSCRIBE_DELAYS_MS,
  createBranchPushSubscription,
} from "./branchPushSubscription";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { BranchPushBatch } from "@shared/branchPushes";

interface Stream {
  push(event: LoreEvent): void;
  end(): void;
  fail(error: unknown): void;
  iterable: AsyncIterable<LoreEvent>;
}

function createStream(): Stream {
  const queue: LoreEvent[] = [];
  let ended = false;
  let failure: unknown;
  let wake: (() => void) | undefined;
  const notify = () => {
    wake?.();
    wake = undefined;
  };
  return {
    push(event) {
      queue.push(event);
      notify();
    },
    end() {
      ended = true;
      notify();
    },
    fail(error) {
      failure = error;
      notify();
    },
    iterable: {
      async *[Symbol.asyncIterator]() {
        for (;;) {
          if (queue.length > 0) {
            yield queue.shift() as LoreEvent;
            continue;
          }
          if (failure) throw failure;
          if (ended) return;
          await new Promise<void>((resolve) => (wake = resolve));
        }
      },
    },
  };
}

const pushed = (
  branch: string,
  revision: string,
  revisionNumber: number
): LoreEvent =>
  ({
    tag: LoreEventTag.NOTIFICATION_BRANCH_PUSHED,
    data: { branch, revision, revisionNumber, userId: "user" },
  }) as unknown as LoreEvent;

const subscribed = (): LoreEvent =>
  ({
    tag: LoreEventTag.NOTIFICATION_SUBSCRIBED,
    data: { repository: "repo" },
  }) as unknown as LoreEvent;

function setup(
  unsubscribeImpl?: (path: string, streams: Stream[]) => Promise<void>
) {
  const streams: Stream[] = [];
  const subscribe = vi.fn((_path: string) => {
    const stream = createStream();
    streams.push(stream);
    return stream.iterable;
  });
  const unsubscribe = vi.fn(
    unsubscribeImpl
      ? (path: string) => unsubscribeImpl(path, streams)
      : async (_path: string) => {
          streams.at(-1)?.end();
        }
  );
  const sent: BranchPushBatch[] = [];
  const warn = vi.fn();
  const subscription = createBranchPushSubscription({
    subscribe,
    unsubscribe,
    send: (batch) => sent.push(batch),
    log: { warn },
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (timer) =>
      clearTimeout(timer as ReturnType<typeof setTimeout>),
  });
  return { subscription, subscribe, unsubscribe, streams, sent, warn };
}

describe("createBranchPushSubscription", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("subscribes once per repository and unsubscribes on close", async () => {
    const { subscription, subscribe, unsubscribe } = setup();

    subscription.open("/repo");
    subscription.open("/repo");
    expect(subscribe).toHaveBeenCalledTimes(1);
    expect(subscribe).toHaveBeenCalledWith("/repo");

    await subscription.close();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(unsubscribe).toHaveBeenCalledWith("/repo");

    await subscription.close();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("moves the subscription when another repository opens", async () => {
    const { subscription, subscribe, unsubscribe } = setup();

    subscription.open("/a");
    subscription.open("/b");
    await vi.advanceTimersByTimeAsync(0);

    expect(unsubscribe).toHaveBeenCalledWith("/a");
    expect(subscribe.mock.calls.map(([path]) => path)).toEqual(["/a", "/b"]);
  });

  it("coalesces pushes to the last received revision per branch for each window", async () => {
    const { subscription, streams, sent } = setup();
    subscription.open("/repo");
    const stream = streams[0];

    stream.push(subscribed());
    stream.push(pushed("main", "h1", 1));
    stream.push(pushed("main", "h2", 2));
    stream.push(pushed("main", "h3", 3));
    stream.push(pushed("feature", "f1", 10));
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS - 1);
    expect(sent).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    expect(sent).toEqual([
      {
        repositoryPath: "/repo",
        pushes: [
          { branch: "main", revision: "h3", revisionNumber: 3 },
          { branch: "feature", revision: "f1", revisionNumber: 10 },
        ],
      },
    ]);

    stream.push(pushed("main", "h4", 4));
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);
    expect(sent[1].pushes).toEqual([
      { branch: "main", revision: "h4", revisionNumber: 4 },
    ]);
  });

  it("keeps a force-push that moves a branch back within a window", async () => {
    const { subscription, streams, sent } = setup();
    subscription.open("/repo");

    streams[0].push(pushed("main", "h5", 5));
    streams[0].push(pushed("main", "h3b", 3));
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);

    expect(sent).toEqual([
      {
        repositoryPath: "/repo",
        pushes: [{ branch: "main", revision: "h3b", revisionNumber: 3 }],
      },
    ]);
  });

  it("replaces an overflowing window with one reconciliation signal", async () => {
    const { subscription, streams, sent } = setup();
    subscription.open("/repo");
    const stream = streams[0];

    for (let i = 0; i <= MAX_PENDING_BRANCH_PUSHES; i++) {
      stream.push(pushed(`branch-${i}`, `h${i}`, i));
    }
    stream.push(pushed("late", "l1", 1));
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);

    expect(sent).toEqual([
      { repositoryPath: "/repo", pushes: [], overflowed: true },
    ]);

    stream.push(pushed("main", "h1", 1));
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);
    expect(sent[1]).toEqual({
      repositoryPath: "/repo",
      pushes: [{ branch: "main", revision: "h1", revisionNumber: 1 }],
    });
  });

  it("keeps a full window of distinct branches as per-branch entries", async () => {
    const { subscription, streams, sent } = setup();
    subscription.open("/repo");

    for (let i = 0; i < MAX_PENDING_BRANCH_PUSHES; i++) {
      streams[0].push(pushed(`branch-${i}`, `h${i}`, i));
    }
    streams[0].push(pushed("branch-0", "h0b", 1));
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);

    expect(sent).toHaveLength(1);
    expect(sent[0].overflowed).toBeUndefined();
    expect(sent[0].pushes).toHaveLength(MAX_PENDING_BRANCH_PUSHES);
  });

  it("drops pending pushes on close", async () => {
    const { subscription, streams, sent } = setup();
    subscription.open("/repo");
    streams[0].push(pushed("main", "h1", 1));
    await vi.advanceTimersByTimeAsync(0);

    await subscription.close();
    await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);

    expect(sent).toEqual([]);
  });

  it("resubscribes with backoff after the stream fails", async () => {
    const { subscription, subscribe, streams, warn } = setup();
    subscription.open("/repo");
    streams[0].fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[0] - 1);
    expect(subscribe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(subscribe).toHaveBeenCalledTimes(2);

    streams[1].end();
    await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[1] - 1);
    expect(subscribe).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(subscribe).toHaveBeenCalledTimes(3);
  });

  it("resets the retry delay after a fresh subscription", async () => {
    const { subscription, subscribe, streams } = setup();
    subscription.open("/repo");
    streams[0].fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[0]);
    streams[1].fail(new Error("offline"));
    await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[1]);
    expect(subscribe).toHaveBeenCalledTimes(3);

    streams[2].push(subscribed());
    await vi.advanceTimersByTimeAsync(0);
    streams[2].end();
    await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[0] - 1);
    expect(subscribe).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(subscribe).toHaveBeenCalledTimes(4);
  });

  it("does not resubscribe once closed", async () => {
    const { subscription, subscribe } = setup();
    subscription.open("/repo");
    await subscription.close();
    await vi.advanceTimersByTimeAsync(
      RESUBSCRIBE_DELAYS_MS[RESUBSCRIBE_DELAYS_MS.length - 1]
    );
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  describe("closeWithin", () => {
    it("lets quit proceed at the cap when unsubscribe hangs", async () => {
      const { subscription, unsubscribe } = setup(
        () => new Promise<void>(() => {})
      );
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(0);

      let idle: boolean | undefined;
      void subscription.closeWithin(QUIT_CLOSE_CAP_MS).then((value) => {
        idle = value;
      });

      await vi.advanceTimersByTimeAsync(QUIT_CLOSE_CAP_MS - 1);
      expect(unsubscribe).toHaveBeenCalledWith("/repo");
      expect(idle).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1);
      expect(idle).toBe(false);
    });

    it("reports Lore calls still running when the stream outlives unsubscribe", async () => {
      const { subscription } = setup(async () => {});
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(0);

      let idle: boolean | undefined;
      void subscription.closeWithin(QUIT_CLOSE_CAP_MS).then((value) => {
        idle = value;
      });

      await vi.advanceTimersByTimeAsync(QUIT_CLOSE_CAP_MS);
      expect(idle).toBe(false);
    });

    it("reports idle before the cap once unsubscribe ends the stream", async () => {
      const { subscription } = setup();
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(0);

      let idle: boolean | undefined;
      void subscription.closeWithin(QUIT_CLOSE_CAP_MS).then((value) => {
        idle = value;
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(idle).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("reports idle when nothing was open", async () => {
      const { subscription } = setup();
      await expect(subscription.closeWithin(QUIT_CLOSE_CAP_MS)).resolves.toBe(
        true
      );
    });
  });
});
