// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag } from "@lore-vcs/sdk/types/enums";

import {
  BRANCH_PUSH_COALESCE_MS,
  IDLE_RECONCILE_MIN_MS,
  IDLE_RESUBSCRIBE_MS,
  UNSUBSCRIBE_TIMEOUT_MS,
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

  describe("idle stream", () => {
    it("resubscribes a stream that stays silent, so a later push still arrives", async () => {
      const { subscription, subscribe, unsubscribe, streams, sent } = setup();
      subscription.open("/repo");
      streams[0].push(subscribed());
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS - 1);
      expect(subscribe).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      expect(unsubscribe).toHaveBeenCalledWith("/repo");
      expect(subscribe).toHaveBeenCalledTimes(2);
      expect(subscribe).toHaveBeenLastCalledWith("/repo");

      streams[1].push(subscribed());
      streams[1].push(pushed("main", "h2", 2));
      await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);
      expect(sent).toEqual([
        { repositoryPath: "/repo", pushes: [], overflowed: true },
        {
          repositoryPath: "/repo",
          pushes: [{ branch: "main", revision: "h2", revisionNumber: 2 }],
        },
      ]);
    });

    it("asks for a branch tip refresh once the replacement stream connects", async () => {
      const { subscription, streams, sent } = setup();
      subscription.open("/repo");
      streams[0].push(subscribed());
      expect(sent).toEqual([]);
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      expect(sent).toEqual([]);

      streams[1].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([
        { repositoryPath: "/repo", pushes: [], overflowed: true },
      ]);
    });

    it("rate limits the branch tip refresh across repeated idle recycles", async () => {
      const { subscription, streams, sent } = setup();
      subscription.open("/repo");
      const cycle = async (index: number) => {
        await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
        streams[index].push(subscribed());
        await vi.advanceTimersByTimeAsync(0);
      };
      const refreshes = () => sent.filter((b) => b.overflowed).length;

      streams[0].push(subscribed());
      await cycle(1);
      expect(refreshes()).toBe(1);

      // A recycle runs every IDLE_RESUBSCRIBE_MS, but the refresh may only repeat
      // once IDLE_RECONCILE_MIN_MS has elapsed since the previous one.
      let index = 2;
      for (
        let sinceRefresh = IDLE_RESUBSCRIBE_MS;
        sinceRefresh < IDLE_RECONCILE_MIN_MS;
        sinceRefresh += IDLE_RESUBSCRIBE_MS
      ) {
        await cycle(index++);
        expect(refreshes()).toBe(1);
      }

      await cycle(index);
      expect(refreshes()).toBe(2);
    });

    it("defers a cooldown-suppressed refresh until the cooldown expires on an active replacement", async () => {
      const { subscription, streams, sent } = setup();
      subscription.open("/repo");
      streams[0].push(subscribed());
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      streams[1].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      const refreshes = () => sent.filter((b) => b.overflowed).length;
      expect(refreshes()).toBe(1);

      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      streams[2].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshes()).toBe(1);

      const step = IDLE_RESUBSCRIBE_MS / 2;
      for (let t = 0; t < IDLE_RECONCILE_MIN_MS; t += step) {
        streams[2].push({
          tag: LoreEventTag.NOTIFICATION_BRANCH_PUSHED,
          data: { branch: "b", revision: "r", revisionNumber: 1 },
        } as never);
        await vi.advanceTimersByTimeAsync(step);
      }
      expect(refreshes()).toBe(2);
    });

    it("does not consume the refresh cooldown when a replacement never acknowledges", async () => {
      const { subscription, streams, sent } = setup();
      subscription.open("/repo");
      streams[0].push(subscribed());

      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      expect(sent).toEqual([]);

      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      streams[2].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toEqual([
        { repositoryPath: "/repo", pushes: [], overflowed: true },
      ]);
    });

    it("drops a deferred refresh when switching away from the repository and back", async () => {
      const { subscription, streams, sent } = setup();
      subscription.open("/a");
      streams[0].push(subscribed());
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      streams[1].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      const refreshes = () =>
        sent.filter((b) => b.repositoryPath === "/a" && b.overflowed).length;
      expect(refreshes()).toBe(1);

      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      streams[2].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshes()).toBe(1);

      subscription.open("/b");
      await vi.advanceTimersByTimeAsync(IDLE_RECONCILE_MIN_MS);
      subscription.open("/a");
      streams.at(-1)?.push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      expect(refreshes()).toBe(1);
    });

    it("does not start a second subscribe for a same-path open during the idle unsubscribe", async () => {
      let finishUnsubscribe: (() => void) | undefined;
      const { subscription, subscribe } = setup(
        (_path, streams) =>
          new Promise<void>((resolve) => {
            finishUnsubscribe = () => {
              streams.at(-1)?.end();
              resolve();
            };
          })
      );
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);

      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(1);

      finishUnsubscribe?.();
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(2);
    });

    it("keeps waiting for the idle unsubscribe when switching away and back", async () => {
      const finishers: Record<string, () => void> = {};
      const { subscription, subscribe } = setup(
        (path, streams) =>
          new Promise<void>((resolve) => {
            finishers[path] = () => {
              streams.at(-1)?.end();
              resolve();
            };
          })
      );
      subscription.open("/a");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);

      subscription.open("/b");
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(2);
      subscription.open("/a");
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(2);

      finishers["/a"]();
      await vi.advanceTimersByTimeAsync(0);
      expect(subscribe).toHaveBeenCalledTimes(3);
      expect(subscribe).toHaveBeenLastCalledWith("/a");
    });

    it("keeps the replacement running when slow unsubscribes settle late, and delivers a push", async () => {
      const SLOW_MS = UNSUBSCRIBE_TIMEOUT_MS + 2_000;
      const { subscription, subscribe, unsubscribe, streams, sent } = setup(
        () => new Promise<void>((resolve) => setTimeout(resolve, SLOW_MS))
      );
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_TIMEOUT_MS);
      expect(subscribe).toHaveBeenCalledTimes(2);
      streams[1].push(subscribed());

      await vi.advanceTimersByTimeAsync(SLOW_MS - UNSUBSCRIBE_TIMEOUT_MS);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledTimes(2);

      streams[1].push(pushed("main", "h1", 1));
      await vi.advanceTimersByTimeAsync(BRANCH_PUSH_COALESCE_MS);
      expect(sent.at(-1)?.pushes).toEqual([
        expect.objectContaining({ branch: "main", revision: "h1" }),
      ]);
    });

    it("retries through the existing backoff if a late unsubscribe ends the replacement", async () => {
      let finishUnsubscribe: (() => void) | undefined;
      const { subscription, subscribe, unsubscribe, streams } = setup(
        () =>
          new Promise<void>((resolve) => {
            finishUnsubscribe = resolve;
          })
      );
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_TIMEOUT_MS);
      expect(subscribe).toHaveBeenCalledTimes(2);

      finishUnsubscribe?.();
      streams[1].end();
      await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[0]);
      expect(subscribe).toHaveBeenCalledTimes(3);
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });

    it("does not pile up SDK calls when unsubscribe never settles across idle windows", async () => {
      const { subscription, subscribe, unsubscribe } = setup(
        () => new Promise<void>(() => {})
      );
      subscription.open("/repo");
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(
          IDLE_RESUBSCRIBE_MS + UNSUBSCRIBE_TIMEOUT_MS
        );
      }
      expect(unsubscribe).toHaveBeenCalledTimes(1);
      expect(subscribe).toHaveBeenCalledTimes(2);
    });

    it("refreshes branch tips again when a late unsubscribe ends an acknowledged replacement", async () => {
      let finishUnsubscribe: (() => void) | undefined;
      const { subscription, subscribe, streams, sent } = setup(
        () =>
          new Promise<void>((resolve) => {
            finishUnsubscribe = resolve;
          })
      );
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);
      await vi.advanceTimersByTimeAsync(UNSUBSCRIBE_TIMEOUT_MS);
      streams[1].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      const before = sent.filter((b) => b.overflowed).length;

      finishUnsubscribe?.();
      streams[1].end();
      await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[0]);
      expect(subscribe).toHaveBeenCalledTimes(3);
      streams[2].push(subscribed());
      await vi.advanceTimersByTimeAsync(0);
      expect(sent.filter((b) => b.overflowed).length).toBe(before + 1);
    });

    it("keeps a stream that keeps delivering events", async () => {
      const { subscription, subscribe, unsubscribe, streams } = setup();
      subscription.open("/repo");
      for (let i = 0; i < 4; i++) {
        streams[0].push(pushed("main", `h${i}`, i));
        await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS - 1);
      }

      expect(subscribe).toHaveBeenCalledTimes(1);
      expect(unsubscribe).not.toHaveBeenCalled();
    });

    it("resubscribes a subscribe call that never answers", async () => {
      const { subscription, subscribe } = setup();
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);

      expect(subscribe).toHaveBeenCalledTimes(2);
    });

    it("does not reopen when closed while the idle unsubscribe is running", async () => {
      let finishUnsubscribe: (() => void) | undefined;
      const { subscription, subscribe } = setup(
        (_path, streams) =>
          new Promise<void>((resolve) => {
            finishUnsubscribe = () => {
              streams.at(-1)?.end();
              resolve();
            };
          })
      );
      subscription.open("/repo");
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);

      void subscription.close();
      finishUnsubscribe?.();
      await vi.advanceTimersByTimeAsync(IDLE_RESUBSCRIBE_MS);

      expect(subscribe).toHaveBeenCalledTimes(1);
    });

    it("leaves the failure backoff alone", async () => {
      const { subscription, subscribe, streams } = setup();
      subscription.open("/repo");
      for (let i = 0; i < RESUBSCRIBE_DELAYS_MS.length - 1; i++) {
        streams[i].fail(new Error("offline"));
        await vi.advanceTimersByTimeAsync(RESUBSCRIBE_DELAYS_MS[i]);
      }
      const longest = RESUBSCRIBE_DELAYS_MS[RESUBSCRIBE_DELAYS_MS.length - 1];
      expect(longest).toBeGreaterThan(IDLE_RESUBSCRIBE_MS);
      streams[RESUBSCRIBE_DELAYS_MS.length - 1].fail(new Error("offline"));
      await vi.advanceTimersByTimeAsync(longest - 1);

      expect(subscribe).toHaveBeenCalledTimes(RESUBSCRIBE_DELAYS_MS.length);
    });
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
