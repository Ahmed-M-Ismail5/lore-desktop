// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  enqueueLoreCall,
  isSoleAwaiter,
  MAX_BACKGROUND_PER_SCOPE,
  MAX_CACHED_RESULTS,
  MAX_CONCURRENT_PER_SCOPE,
  subscribeQueueActivity,
} from "./loreQueue";

import type { LoreQueueActivity, LoreQueueCallContext } from "./loreQueue";
import type { OperationHandle } from "@renderer/observability/operation";
import type { InFlightCommand } from "@shared/inFlightCommands";

// Each test uses a UNIQUE key. loreQueue keeps module-level state (queue,
// inFlightByKey, lastResultByKey) with no reset hook, so unique keys isolate
// tests. Tests omitting minIntervalMs default to 0 (no time-cache).
let keyCounter = 0;
function uniqueKey(label: string): string {
  keyCounter += 1;
  return `${label}:${keyCounter}`;
}

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("enqueueLoreCall", () => {
  it("runs distinct keys in parallel (both fns start before either resolves)", async () => {
    const dA = makeDeferred<string>();
    const dB = makeDeferred<string>();
    const startedA = vi.fn(() => dA.promise);
    const startedB = vi.fn(() => dB.promise);

    const pA = enqueueLoreCall(uniqueKey("a"), startedA);
    const pB = enqueueLoreCall(uniqueKey("b"), startedB);

    // Let processQueue's microtask run.
    await Promise.resolve();
    await Promise.resolve();

    // Both started concurrently — neither waited for the other to settle.
    expect(startedA).toHaveBeenCalledTimes(1);
    expect(startedB).toHaveBeenCalledTimes(1);

    dA.resolve("A");
    dB.resolve("B");
    await expect(pA).resolves.toBe("A");
    await expect(pB).resolves.toBe("B");
  });

  it("starts every distinct unscoped key immediately", async () => {
    const deferreds = Array.from({ length: 50 }, () => makeDeferred<string>());
    const fns = deferreds.map((d) => vi.fn(() => d.promise));
    const promises = fns.map((fn) => enqueueLoreCall(uniqueKey("nocap"), fn));

    await Promise.resolve();
    await Promise.resolve();

    expect(fns.every((fn) => fn.mock.calls.length === 1)).toBe(true);

    deferreds.forEach((dfd, i) => {
      dfd.resolve(`done-${i}`);
    });
    await Promise.all(promises);
  });

  it("dedups concurrent in-flight calls for the same key", async () => {
    const key = uniqueKey("dedup-inflight");
    const deferred = makeDeferred<string>();
    const fn = vi.fn(() => deferred.promise);

    const p1 = enqueueLoreCall(key, fn);
    // Allow the first call to register in inFlightByKey.
    await Promise.resolve();
    await Promise.resolve();
    const p2 = enqueueLoreCall(key, fn);

    expect(fn).toHaveBeenCalledTimes(1);
    deferred.resolve("once");
    await expect(p1).resolves.toBe("once");
    await expect(p2).resolves.toBe("once");
  });

  it("coalesces same-key items enqueued before either starts (queued-pending)", async () => {
    const key = uniqueKey("dedup-queued");
    const deferred = makeDeferred<string>();
    const fn = vi.fn(() => deferred.promise);

    // Both enqueued synchronously, before the microtask processQueue runs.
    const p1 = enqueueLoreCall(key, fn);
    const p2 = enqueueLoreCall(key, fn);

    await Promise.resolve();
    await Promise.resolve();

    // Only one run starts in the pass; the second waits behind it.
    expect(fn).toHaveBeenCalledTimes(1);

    deferred.resolve("shared");
    await expect(p1).resolves.toBe("shared");
    // The queued dupe must resolve from the SAME run's result, NOT re-invoke
    // fn. (Regression: previously the queue drained dupes by re-running fn.)
    await expect(p2).resolves.toBe("shared");
    await Promise.resolve();
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("coalesces an N-deep same-tick same-key burst into one fn call", async () => {
    // Real case: opening the branches page mounts several components that each
    // dispatch loreBranchList with the same branchList:<repoId> key in one
    // effect-flush. All N must collapse to a single SDK read.
    const key = uniqueKey("burst");
    const deferred = makeDeferred<string>();
    const fn = vi.fn(() => deferred.promise);

    const ps = Array.from({ length: 5 }, () => enqueueLoreCall(key, fn));

    await Promise.resolve();
    await Promise.resolve();

    expect(fn).toHaveBeenCalledTimes(1);

    deferred.resolve("one-read");
    await Promise.all(ps.map((p) => expect(p).resolves.toBe("one-read")));
    // Drain any trailing microtasks; fn must still have run exactly once.
    await Promise.resolve();
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("rejects a queued same-key dupe with the run's error (no serial retry)", async () => {
    const key = uniqueKey("burst-reject");
    const deferred = makeDeferred<string>();
    const fn = vi.fn(() => deferred.promise);

    const p1 = enqueueLoreCall(key, fn);
    const p2 = enqueueLoreCall(key, fn);

    await Promise.resolve();
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(1);

    deferred.reject(new Error("burst-boom"));
    await expect(p1).rejects.toThrow("burst-boom");
    // The dupe fails with the same error rather than re-invoking the failing fn.
    await expect(p2).rejects.toThrow("burst-boom");
    await Promise.resolve();
    await Promise.resolve();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("returns a cached result within minIntervalMs without re-invoking", async () => {
    const key = uniqueKey("cache");
    const fn = vi.fn(async () => "cached");

    const first = await enqueueLoreCall(key, fn, { minIntervalMs: 60_000 });
    expect(first).toBe("cached");
    expect(fn).toHaveBeenCalledTimes(1);

    // Within the window the cached value is served; fn is not called again.
    const second = await enqueueLoreCall(key, fn, { minIntervalMs: 60_000 });
    expect(second).toBe("cached");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("re-invokes after the cache window expires", async () => {
    vi.useFakeTimers();
    const key = uniqueKey("ttl");
    const fn = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("v1")
      .mockResolvedValueOnce("v2");

    const first = await enqueueLoreCall(key, fn, { minIntervalMs: 1_000 });
    expect(first).toBe("v1");

    vi.setSystemTime(Date.now() + 2_000);

    const second = await enqueueLoreCall(key, fn, { minIntervalMs: 1_000 });
    expect(second).toBe("v2");
    expect(fn).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it("force:true bypasses the cache within minIntervalMs", async () => {
    const key = uniqueKey("force-cache");
    const fn = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("cached")
      .mockResolvedValueOnce("forced");

    const a = await enqueueLoreCall(key, fn, { minIntervalMs: 60_000 });
    expect(a).toBe("cached");

    // force re-invokes even though the cached value is still within the window.
    const b = await enqueueLoreCall(key, fn, {
      minIntervalMs: 60_000,
      force: true,
    });
    expect(b).toBe("forced");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("force:true re-invokes even while a same-key call is in flight", async () => {
    const key = uniqueKey("force");
    const fn = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("first")
      .mockResolvedValueOnce("forced");

    const a = await enqueueLoreCall(key, fn);
    expect(a).toBe("first");

    const b = await enqueueLoreCall(key, fn, { force: true });
    expect(b).toBe("forced");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("recovers after a fn that settles in an early microtask (race regression)", async () => {
    // Regression for the in-flight registration race: a fast-resolving fn must
    // NOT strand a stale in-flight promise. A second enqueue after the first
    // settles must re-invoke fn.
    const key = uniqueKey("race");
    const fn = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce("r1")
      .mockResolvedValueOnce("r2");

    const first = await enqueueLoreCall(key, fn);
    expect(first).toBe("r1");

    // If the slot were stranded, this would return the stale settled promise
    // ("r1") and fn would stay at 1 call. The fix lets it re-invoke.
    const second = await enqueueLoreCall(key, fn);
    expect(second).toBe("r2");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("propagates rejection and clears the slot for retry", async () => {
    const key = uniqueKey("reject");
    const fn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce("recovered");

    await expect(enqueueLoreCall(key, fn)).rejects.toThrow("boom");

    // After rejection the slot must be free so a retry re-invokes.
    const retry = await enqueueLoreCall(key, fn);
    expect(retry).toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // Scoped status reads mint a new key per path set, so caching results nothing
  // can read would grow the map for the life of the session.
  it("does not retain a result for a caller that cannot be served from cache", async () => {
    const key = uniqueKey("uncached");
    const fn = vi.fn(async () => "first");

    expect(await enqueueLoreCall(key, fn, { minIntervalMs: 0 })).toBe("first");

    // Nothing was stored, so even a later interval-bearing call re-invokes.
    const second = vi.fn(async () => "second");
    expect(await enqueueLoreCall(key, second, { minIntervalMs: 60_000 })).toBe(
      "second"
    );
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("still serves a cached result within minIntervalMs", async () => {
    const key = uniqueKey("cached");
    const first = vi.fn(async () => "first");
    expect(await enqueueLoreCall(key, first, { minIntervalMs: 60_000 })).toBe(
      "first"
    );

    const second = vi.fn(async () => "second");
    expect(await enqueueLoreCall(key, second, { minIntervalMs: 60_000 })).toBe(
      "first"
    );
    expect(second).not.toHaveBeenCalled();
  });

  it("schedules one queue pass for a burst of calls enqueued in the same tick", async () => {
    const scheduled = vi.spyOn(globalThis, "queueMicrotask");
    const fns = Array.from({ length: 50 }, () => vi.fn(async () => "done"));

    const promises = fns.map((fn) => enqueueLoreCall(uniqueKey("pass"), fn));

    expect(scheduled).toHaveBeenCalledTimes(1);
    scheduled.mockRestore();

    await Promise.all(promises);
    expect(fns.every((fn) => fn.mock.calls.length === 1)).toBe(true);
  });
});

describe("isSoleAwaiter", () => {
  // Asked from inside fn(), which is where a cancellable read registers itself.
  // By then the run's own item has been spliced out of the queue; asked earlier
  // it would still count itself and answer false — safe, just useless.
  it("is true for a run nobody joined", async () => {
    const key = uniqueKey("sole");
    const d = makeDeferred<string>();
    let soleWhileRunning: boolean | undefined;
    const call = enqueueLoreCall(key, () => {
      soleWhileRunning = isSoleAwaiter(key);
      return d.promise;
    });

    d.resolve("done");
    await call;

    expect(soleWhileRunning).toBe(true);
  });

  it("is false once a second caller joins the same in-flight run", async () => {
    const key = uniqueKey("joined");
    const d = makeDeferred<string>();
    const first = enqueueLoreCall(key, () => d.promise);
    const second = enqueueLoreCall(key, () => d.promise);

    expect(isSoleAwaiter(key)).toBe(false);

    d.resolve("done");
    await Promise.all([first, second]);
  });

  it("is false while a non-force dupe is queued behind the run", async () => {
    const key = uniqueKey("queued-dupe");
    const d = makeDeferred<string>();
    const first = enqueueLoreCall(key, () => d.promise);
    // force bypasses in-flight reuse, so this one queues rather than joining.
    const second = enqueueLoreCall(key, async () => "second", { force: true });
    // A plain dupe behind the forced run: rejectQueuedDupes would fail it too.
    const third = enqueueLoreCall(key, async () => "third");

    expect(isSoleAwaiter(key)).toBe(false);

    d.resolve("first");
    await Promise.all([first, second, third]);
  });

  it("returns to true once the joiners have settled", async () => {
    const key = uniqueKey("settled");
    const d = makeDeferred<string>();
    const first = enqueueLoreCall(key, () => d.promise);
    const second = enqueueLoreCall(key, () => d.promise);
    expect(isSoleAwaiter(key)).toBe(false);

    d.resolve("done");
    await Promise.all([first, second]);

    expect(isSoleAwaiter(key)).toBe(true);
  });

  it("is true for a key with nothing in flight", () => {
    expect(isSoleAwaiter(uniqueKey("idle"))).toBe(true);
  });
});

describe("enqueueLoreCall enqueuedAt context", () => {
  it("hands fn a finite enqueuedAt taken at enqueue time", async () => {
    const before = performance.timeOrigin + performance.now();
    const fn = vi.fn(async () => "ok");

    await enqueueLoreCall(uniqueKey("ctx"), fn);
    const after = performance.timeOrigin + performance.now();

    expect(fn).toHaveBeenCalledTimes(1);
    const context = (fn.mock.calls[0] as unknown[])[0] as {
      enqueuedAt: number;
    };
    expect(Number.isFinite(context.enqueuedAt)).toBe(true);
    expect(context.enqueuedAt).toBeGreaterThanOrEqual(before);
    expect(context.enqueuedAt).toBeLessThanOrEqual(after);
  });

  it("does not invoke fn for a joiner of an in-flight run", async () => {
    const key = uniqueKey("ctx-joiner");
    const d = makeDeferred<string>();
    const first = vi.fn(() => d.promise);
    const joiner = vi.fn(async () => "joiner");

    const p1 = enqueueLoreCall(key, first);
    await Promise.resolve();
    const p2 = enqueueLoreCall(key, joiner);

    d.resolve("shared");
    await expect(Promise.all([p1, p2])).resolves.toEqual(["shared", "shared"]);
    expect(first).toHaveBeenCalledTimes(1);
    expect(joiner).not.toHaveBeenCalled();
  });

  it("does not invoke fn for a cache hit", async () => {
    const key = uniqueKey("ctx-cache");
    await enqueueLoreCall(key, async () => "cached", { minIntervalMs: 60_000 });
    const cacheHit = vi.fn(async () => "fresh");

    await expect(
      enqueueLoreCall(key, cacheHit, { minIntervalMs: 60_000 })
    ).resolves.toBe("cached");
    expect(cacheHit).not.toHaveBeenCalled();
  });
});

describe("enqueueLoreCall operation", () => {
  function makeOperation() {
    return {
      joined: vi.fn(),
      cached: vi.fn(),
    } as unknown as OperationHandle & {
      joined: ReturnType<typeof vi.fn>;
      cached: ReturnType<typeof vi.fn>;
    };
  }

  function contextOf(fn: ReturnType<typeof vi.fn>): LoreQueueCallContext {
    return (fn.mock.calls[0] as unknown[])[0] as LoreQueueCallContext;
  }

  it("hands fn a run to report command ids on", async () => {
    const fn = vi.fn(async () => "ok");

    await enqueueLoreCall(uniqueKey("op-run"), fn);

    expect(typeof contextOf(fn).run.reportCommandId).toBe("function");
  });

  it("records the in-flight run's command ids on a joiner, including later ones", async () => {
    const key = uniqueKey("op-join");
    const d = makeDeferred<string>();
    const starterOp = makeOperation();
    const joinerOp = makeOperation();
    const first = vi.fn(() => d.promise);

    const p1 = enqueueLoreCall(key, first, { operation: starterOp });
    await Promise.resolve();
    contextOf(first).run.reportCommandId("cmd-a");
    const p2 = enqueueLoreCall(key, vi.fn(), { operation: joinerOp });
    expect(joinerOp.joined.mock.calls).toEqual([["cmd-a"]]);

    contextOf(first).run.reportCommandId("cmd-b");
    d.resolve("shared");
    await expect(Promise.all([p1, p2])).resolves.toEqual(["shared", "shared"]);

    expect(joinerOp.joined.mock.calls).toEqual([["cmd-a"], ["cmd-b"]]);
    expect(joinerOp.cached).not.toHaveBeenCalled();
    expect(starterOp.joined).not.toHaveBeenCalled();
    expect(starterOp.cached).not.toHaveBeenCalled();
  });

  it("records a queued same-tick dupe served by the run as a joiner", async () => {
    const key = uniqueKey("op-dupe");
    const d = makeDeferred<string>();
    const first = vi.fn(() => d.promise);
    const dupe = vi.fn(async () => "dupe");
    const dupeOp = makeOperation();

    const p1 = enqueueLoreCall(key, first);
    const p2 = enqueueLoreCall(key, dupe, { operation: dupeOp });
    await Promise.resolve();
    contextOf(first).run.reportCommandId("cmd-a");
    d.resolve("shared");

    await expect(Promise.all([p1, p2])).resolves.toEqual(["shared", "shared"]);
    expect(dupe).not.toHaveBeenCalled();
    expect(dupeOp.joined.mock.calls).toEqual([["cmd-a"]]);
  });

  it("records cached on a cache hit, not on the call that filled it", async () => {
    const key = uniqueKey("op-cache");
    const fillOp = makeOperation();
    await enqueueLoreCall(key, async () => "cached", {
      minIntervalMs: 60_000,
      operation: fillOp,
    });
    const hitOp = makeOperation();

    await expect(
      enqueueLoreCall(key, vi.fn(), { minIntervalMs: 60_000, operation: hitOp })
    ).resolves.toBe("cached");

    expect(hitOp.cached).toHaveBeenCalledTimes(1);
    expect(hitOp.joined).not.toHaveBeenCalled();
    expect(fillOp.cached).not.toHaveBeenCalled();
    expect(fillOp.joined).not.toHaveBeenCalled();
  });

  it("does not attach a force caller's operation to the run it replaces", async () => {
    const key = uniqueKey("op-force");
    const d1 = makeDeferred<string>();
    const d2 = makeDeferred<string>();
    const first = vi.fn(() => d1.promise);
    const forced = vi.fn(() => d2.promise);
    const forceOp = makeOperation();

    const p1 = enqueueLoreCall(key, first);
    await Promise.resolve();
    contextOf(first).run.reportCommandId("cmd-a");
    const p2 = enqueueLoreCall(key, forced, {
      force: true,
      operation: forceOp,
    });
    d1.resolve("one");
    await p1;
    await Promise.resolve();
    d2.resolve("two");
    await expect(p2).resolves.toBe("two");

    expect(forceOp.joined).not.toHaveBeenCalled();
  });
});

describe("enqueueLoreCall per-scope concurrency", () => {
  let scopeCounter = 0;
  const uniqueScope = () => `/repos/scope-${++scopeCounter}`;

  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  const startScoped = (
    scope: string,
    count: number,
    priority?: "foreground" | "background"
  ) => {
    const deferreds = Array.from({ length: count }, () =>
      makeDeferred<string>()
    );
    const fns = deferreds.map((d) => vi.fn(() => d.promise));
    const promises = fns.map((fn) =>
      enqueueLoreCall(uniqueKey("scoped"), fn, { scope, priority })
    );
    return { deferreds, fns, promises };
  };

  const started = (fns: Array<{ mock: { calls: unknown[] } }>) =>
    fns.filter((fn) => fn.mock.calls.length > 0).length;

  it(`runs at most ${MAX_CONCURRENT_PER_SCOPE} calls per scope and starts the next when one settles`, async () => {
    const scope = uniqueScope();
    const { deferreds, fns, promises } = startScoped(
      scope,
      MAX_CONCURRENT_PER_SCOPE + 2
    );
    await flush();
    expect(started(fns)).toBe(MAX_CONCURRENT_PER_SCOPE);

    deferreds[0].resolve("done");
    await flush();
    expect(started(fns)).toBe(MAX_CONCURRENT_PER_SCOPE + 1);

    deferreds.forEach((d) => d.resolve("done"));
    await Promise.all(promises);
    expect(started(fns)).toBe(MAX_CONCURRENT_PER_SCOPE + 2);
  });

  it("frees the slot when a run rejects", async () => {
    const scope = uniqueScope();
    const { deferreds, fns, promises } = startScoped(
      scope,
      MAX_CONCURRENT_PER_SCOPE + 1
    );
    promises.forEach((p) => p.catch(() => {}));
    await flush();

    deferreds[0].reject(new Error("boom"));
    await flush();
    expect(started(fns)).toBe(MAX_CONCURRENT_PER_SCOPE + 1);

    deferreds.forEach((d) => d.resolve("done"));
    await Promise.allSettled(promises);
  });

  it("does not share the cap between scopes", async () => {
    const a = startScoped(uniqueScope(), MAX_CONCURRENT_PER_SCOPE);
    const b = startScoped(uniqueScope(), MAX_CONCURRENT_PER_SCOPE);
    await flush();
    expect(started(a.fns)).toBe(MAX_CONCURRENT_PER_SCOPE);
    expect(started(b.fns)).toBe(MAX_CONCURRENT_PER_SCOPE);

    [...a.deferreds, ...b.deferreds].forEach((d) => d.resolve("done"));
    await Promise.all([...a.promises, ...b.promises]);
  });

  it("treats a trailing separator as the same scope", async () => {
    const scope = uniqueScope();
    const a = startScoped(scope, MAX_CONCURRENT_PER_SCOPE);
    const b = startScoped(`${scope}/`, 1);
    await flush();
    expect(started(b.fns)).toBe(0);

    [...a.deferreds, ...b.deferreds].forEach((d) => d.resolve("done"));
    await Promise.all([...a.promises, ...b.promises]);
  });

  it("runs background calls in their own pool, so foreground calls never wait behind them", async () => {
    const scope = uniqueScope();
    const background = startScoped(
      scope,
      MAX_BACKGROUND_PER_SCOPE + 1,
      "background"
    );
    const foreground = startScoped(scope, MAX_CONCURRENT_PER_SCOPE);
    await flush();
    expect(started(background.fns)).toBe(64);
    expect(started(foreground.fns)).toBe(16);

    background.deferreds[0].resolve("done");
    await flush();
    expect(started(background.fns)).toBe(65);

    [...background.deferreds, ...foreground.deferreds].forEach((d) =>
      d.resolve("done")
    );
    await Promise.all([...background.promises, ...foreground.promises]);
  });

  it("drops a queued call from the queue when its signal aborts", async () => {
    const scope = uniqueScope();
    const running = startScoped(scope, MAX_CONCURRENT_PER_SCOPE);
    const controller = new AbortController();
    const key = uniqueKey("aborted");
    const fn = vi.fn(async () => "late");
    const aborted = enqueueLoreCall(key, fn, {
      scope,
      signal: controller.signal,
    });
    await flush();
    expect(isSoleAwaiter(key)).toBe(false);

    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    expect(isSoleAwaiter(key)).toBe(true);

    running.deferreds.forEach((d) => d.resolve("done"));
    await Promise.all(running.promises);
    await flush();
    expect(fn).not.toHaveBeenCalled();
  });

  it("runs one queue pass for a burst of calls settling together", async () => {
    const scope = uniqueScope();
    const running = startScoped(scope, MAX_CONCURRENT_PER_SCOPE);
    const queued = startScoped(scope, MAX_CONCURRENT_PER_SCOPE);
    await flush();

    const scheduled = vi.spyOn(globalThis, "queueMicrotask");
    running.deferreds.forEach((d) => d.resolve("done"));
    await Promise.all(running.promises);
    await flush();
    expect(scheduled).toHaveBeenCalledTimes(1);
    scheduled.mockRestore();
    expect(started(queued.fns)).toBe(MAX_CONCURRENT_PER_SCOPE);

    queued.deferreds.forEach((d) => d.resolve("done"));
    await Promise.all(queued.promises);
  });
});

describe("enqueueLoreCall result cache", () => {
  it("evicts the oldest cached result once the cache is full", async () => {
    const first = uniqueKey("cache-first");
    const fn = vi.fn(() => Promise.resolve("value"));
    await enqueueLoreCall(first, fn, { minIntervalMs: 60_000 });
    for (let i = 0; i < MAX_CACHED_RESULTS; i++) {
      await enqueueLoreCall(uniqueKey("cache-fill"), () => Promise.resolve(i), {
        minIntervalMs: 60_000,
      });
    }

    await enqueueLoreCall(first, fn, { minIntervalMs: 60_000 });

    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keeps a recently used result while the cache fills", async () => {
    const key = uniqueKey("cache-kept");
    const fn = vi.fn(() => Promise.resolve("value"));
    await enqueueLoreCall(key, fn, { minIntervalMs: 60_000 });
    for (let i = 0; i < MAX_CACHED_RESULTS - 1; i++) {
      await enqueueLoreCall(uniqueKey("cache-fill"), () => Promise.resolve(i), {
        minIntervalMs: 60_000,
      });
    }

    await enqueueLoreCall(key, fn, { minIntervalMs: 60_000 });

    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("enqueueLoreCall queue activity", () => {
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };

  const activityOf = (id: string): LoreQueueActivity => ({
    id,
    command: "repositoryStatus",
    repositoryPath: "/repo",
    trigger: "background",
  });

  let rows: InFlightCommand[] = [];
  let unsubscribe: () => void = () => {};
  const ids = () => rows.map((row) => `${row.commandId}:${row.phase}`);

  beforeEach(() => {
    rows = [];
    unsubscribe = subscribeQueueActivity((next) => {
      rows = next;
    });
  });

  afterEach(() => {
    unsubscribe();
  });

  const saturate = (scope: string) => {
    const deferreds = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, () =>
      makeDeferred<string>()
    );
    const promises = deferreds.map((d) =>
      enqueueLoreCall(uniqueKey("busy"), () => d.promise, { scope })
    );
    return {
      release: async () => {
        deferreds.forEach((d) => d.resolve("done"));
        await Promise.all(promises);
      },
    };
  };

  it("shows a call as queued while it waits for a slot, then as working until it settles", async () => {
    const scope = "/repos/activity-1";
    const busy = saturate(scope);
    const d = makeDeferred<string>();
    const call = enqueueLoreCall(uniqueKey("act"), () => d.promise, {
      scope,
      activity: activityOf("cmd-1"),
    });
    await flush();
    expect(ids()).toEqual(["cmd-1:queued"]);
    expect(rows[0].startedAt).toBeGreaterThan(0);

    await busy.release();
    await flush();
    expect(ids()).toEqual(["cmd-1:working"]);

    d.resolve("ok");
    await call;
    await flush();
    expect(ids()).toEqual([]);
  });

  it("keeps the enqueue time when the call starts", async () => {
    const scope = "/repos/activity-2";
    const busy = saturate(scope);
    const d = makeDeferred<string>();
    const call = enqueueLoreCall(uniqueKey("act"), () => d.promise, {
      scope,
      activity: activityOf("cmd-2"),
    });
    await flush();
    const queuedAt = rows[0].startedAt;

    await busy.release();
    await flush();
    expect(rows[0].startedAt).toBe(queuedAt);

    d.resolve("ok");
    await call;
  });

  it("drops the row and never runs the call when it is aborted while queued", async () => {
    const scope = "/repos/activity-3";
    const busy = saturate(scope);
    const fn = vi.fn(() => Promise.resolve("never"));
    const controller = new AbortController();
    const call = enqueueLoreCall(uniqueKey("act"), fn, {
      scope,
      signal: controller.signal,
      activity: activityOf("cmd-3"),
    });
    call.catch(() => {});
    await flush();
    expect(ids()).toEqual(["cmd-3:queued"]);

    controller.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    await flush();
    expect(ids()).toEqual([]);

    await busy.release();
    await flush();
    expect(fn).not.toHaveBeenCalled();
    expect(ids()).toEqual([]);
  });

  it("shows one row for deduplicated queued calls", async () => {
    const scope = "/repos/activity-4";
    const busy = saturate(scope);
    const key = uniqueKey("dedup");
    const d = makeDeferred<string>();
    const fnA = vi.fn(() => d.promise);
    const fnB = vi.fn(() => d.promise);
    const a = enqueueLoreCall(key, fnA, {
      scope,
      activity: activityOf("cmd-a"),
    });
    const b = enqueueLoreCall(key, fnB, {
      scope,
      activity: activityOf("cmd-b"),
    });
    await flush();
    expect(ids()).toEqual(["cmd-a:queued"]);

    await busy.release();
    await flush();
    expect(ids()).toEqual(["cmd-a:working"]);

    d.resolve("shared");
    await expect(Promise.all([a, b])).resolves.toEqual(["shared", "shared"]);
    expect(fnA).toHaveBeenCalledTimes(1);
    expect(fnB).not.toHaveBeenCalled();
    await flush();
    expect(ids()).toEqual([]);
  });

  it("adds no row for a caller that joins an in-flight run", async () => {
    const key = uniqueKey("join");
    const d = makeDeferred<string>();
    const a = enqueueLoreCall(key, () => d.promise, {
      activity: activityOf("cmd-run"),
    });
    await flush();
    const b = enqueueLoreCall(key, () => d.promise, {
      activity: activityOf("cmd-joiner"),
    });
    await flush();
    expect(ids()).toEqual(["cmd-run:working"]);

    d.resolve("ok");
    await Promise.all([a, b]);
  });

  it("hands the row to the next duplicate when the first is aborted", async () => {
    const scope = "/repos/activity-5";
    const busy = saturate(scope);
    const key = uniqueKey("promote");
    const controller = new AbortController();
    const a = enqueueLoreCall(key, () => Promise.resolve("a"), {
      scope,
      signal: controller.signal,
      activity: activityOf("cmd-a"),
    });
    a.catch(() => {});
    const b = enqueueLoreCall(key, () => Promise.resolve("b"), {
      scope,
      activity: activityOf("cmd-b"),
    });
    await flush();
    expect(ids()).toEqual(["cmd-a:queued"]);

    controller.abort();
    await flush();
    expect(ids()).toEqual(["cmd-b:queued"]);

    await busy.release();
    await expect(b).resolves.toBe("b");
  });

  it("adds no row for a duplicate queued behind a run that has no activity", async () => {
    const key = uniqueKey("plain-run");
    const d = makeDeferred<string>();
    const a = enqueueLoreCall(key, () => d.promise);
    await flush();
    const b = enqueueLoreCall(key, () => Promise.resolve("other"), {
      activity: activityOf("cmd-dupe"),
    });
    await flush();
    expect(ids()).toEqual([]);

    d.resolve("ok");
    await Promise.all([a, b]);
  });

  it("adds no row for a tracked duplicate behind a queued owner without activity", async () => {
    const scope = "/repos/activity-6";
    const busy = saturate(scope);
    const key = uniqueKey("untracked-owner");
    const a = enqueueLoreCall(key, () => Promise.resolve("a"), { scope });
    const b = enqueueLoreCall(key, () => Promise.resolve("b"), {
      scope,
      activity: activityOf("cmd-dupe"),
    });
    await flush();
    expect(ids()).toEqual([]);

    await busy.release();
    await Promise.all([a, b]);
  });

  it("clears the row when the run fails", async () => {
    const call = enqueueLoreCall(
      uniqueKey("fail"),
      () => Promise.reject(new Error("boom")),
      { activity: activityOf("cmd-fail") }
    );
    await expect(call).rejects.toThrow("boom");
    await flush();
    expect(ids()).toEqual([]);
  });
});

describe("enqueueLoreCall waiting index", () => {
  const flush = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  let repoCounter = 0;
  const uniqueRepo = () => `/repos/index-${++repoCounter}`;

  it("starts foreground before background and keeps enqueue order within a scope", async () => {
    const scope = uniqueRepo();
    const order: string[] = [];
    const run = (label: string, priority: "foreground" | "background") =>
      enqueueLoreCall(
        uniqueKey(label),
        async () => {
          order.push(label);
          return label;
        },
        { scope, priority }
      );
    const all = [
      run("bg1", "background"),
      run("fg1", "foreground"),
      run("fg2", "foreground"),
    ];
    await Promise.all(all);
    expect(order).toEqual(["fg1", "fg2", "bg1"]);
  });

  it("does not let a saturated scope hold back another scope", async () => {
    const busy = uniqueRepo();
    const idle = uniqueRepo();
    const blockers = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, () =>
      makeDeferred<string>()
    );
    for (const b of blockers) {
      void enqueueLoreCall(uniqueKey("block"), () => b.promise, {
        scope: busy,
      });
    }
    const waitingFn = vi.fn(async () => "w");
    const idleFn = vi.fn(async () => "i");
    const waiting = enqueueLoreCall(uniqueKey("w"), waitingFn, {
      scope: busy,
    });
    const other = enqueueLoreCall(uniqueKey("i"), idleFn, { scope: idle });
    await other;
    expect(idleFn).toHaveBeenCalledTimes(1);
    expect(waitingFn).not.toHaveBeenCalled();
    blockers[0].resolve("x");
    await waiting;
    expect(waitingFn).toHaveBeenCalledTimes(1);
    for (const b of blockers) b.resolve("x");
  });

  it("drops a queued call on abort without running it", async () => {
    const scope = uniqueRepo();
    const blockers = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, () =>
      makeDeferred<string>()
    );
    for (const b of blockers) {
      void enqueueLoreCall(uniqueKey("block"), () => b.promise, { scope });
    }
    const controller = new AbortController();
    const fn = vi.fn(async () => "never");
    const aborted = enqueueLoreCall(uniqueKey("abort"), fn, {
      scope,
      signal: controller.signal,
    });
    const tail = vi.fn(async () => "tail");
    const next = enqueueLoreCall(uniqueKey("tail"), tail, { scope });
    await flush();
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ name: "AbortError" });
    blockers[0].resolve("x");
    await next;
    expect(fn).not.toHaveBeenCalled();
    expect(tail).toHaveBeenCalledTimes(1);
    for (const b of blockers) b.resolve("x");
  });

  it("lets the earliest enqueued call own a key shared across scopes", async () => {
    const [scopeA, scopeB] = [uniqueRepo(), uniqueRepo()];
    const key = uniqueKey("shared");
    const first = vi.fn(async () => "b0");
    const fromA = vi.fn(async () => "A");
    const fromB = vi.fn(async () => "B");
    const p0 = enqueueLoreCall(uniqueKey("b0"), first, { scope: scopeB });
    const pA = enqueueLoreCall(key, fromA, { scope: scopeA });
    const pB = enqueueLoreCall(key, fromB, { scope: scopeB, force: false });
    await expect(Promise.all([p0, pA, pB])).resolves.toEqual(["b0", "A", "A"]);
    expect(fromA).toHaveBeenCalledTimes(1);
    expect(fromB).not.toHaveBeenCalled();
  });

  it("lets an earlier scoped call win over a later unscoped duplicate", async () => {
    const scope = uniqueRepo();
    const key = uniqueKey("shared");
    const scoped = vi.fn(async () => "scoped");
    const unscoped = vi.fn(async () => "unscoped");
    const p1 = enqueueLoreCall(key, scoped, { scope });
    const p2 = enqueueLoreCall(key, unscoped);
    await expect(Promise.all([p1, p2])).resolves.toEqual(["scoped", "scoped"]);
    expect(unscoped).not.toHaveBeenCalled();
  });

  it("keeps surviving calls running while aborts churn the buckets", async () => {
    const scope = uniqueRepo();
    const blockers = Array.from({ length: MAX_CONCURRENT_PER_SCOPE }, () =>
      makeDeferred<string>()
    );
    for (const b of blockers) {
      void enqueueLoreCall(uniqueKey("block"), () => b.promise, { scope });
    }
    for (let round = 0; round < 3; round++) {
      const calls = Array.from({ length: 100 }, (_, i) => {
        const controller = new AbortController();
        const fn = vi.fn(async () => i);
        const promise = enqueueLoreCall(uniqueKey("churn"), fn, {
          scope,
          signal: controller.signal,
        });
        return { controller, fn, promise, isAborted: i % 3 !== 1 };
      });
      await flush();
      const head = calls.filter((c) => c.isAborted).slice(0, 10);
      const rest = calls.filter((c) => c.isAborted).slice(10);
      for (const c of [...rest.reverse(), ...head]) c.controller.abort();
      for (const b of blockers) b.resolve("x");
      for (const c of calls) {
        if (c.isAborted) {
          await expect(c.promise).rejects.toMatchObject({ name: "AbortError" });
          expect(c.fn).not.toHaveBeenCalled();
        } else {
          await c.promise;
          expect(c.fn).toHaveBeenCalledTimes(1);
        }
      }
      blockers.forEach((_, i) => (blockers[i] = makeDeferred<string>()));
      for (const b of blockers) {
        void enqueueLoreCall(uniqueKey("block"), () => b.promise, { scope });
      }
    }
    for (const b of blockers) b.resolve("x");
  });

  it("drains thousands of queued calls across repositories as they settle one at a time", async () => {
    const repos = Array.from({ length: 20 }, () => uniqueRepo());
    const perRepo = 500;
    const active: Array<() => void> = [];
    const promises: Array<Promise<string>> = [];
    for (let i = 0; i < perRepo; i++) {
      for (const scope of repos) {
        promises.push(
          enqueueLoreCall(
            uniqueKey("bulk"),
            () =>
              new Promise<string>((resolve) => {
                active.push(() => resolve("ok"));
              }),
            { scope }
          )
        );
      }
    }
    const total = promises.length;
    const started = performance.now();
    for (let done = 0; done < total; done++) {
      for (let spin = 0; active.length === 0 && spin < 50; spin++) {
        await Promise.resolve();
      }
      expect(active.length).toBeGreaterThan(0);
      active.shift()!();
      await flush();
    }
    await Promise.all(promises);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});
