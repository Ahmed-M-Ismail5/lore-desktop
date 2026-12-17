// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createLimiter } from "../limitConcurrency";

describe("createLimiter", () => {
  it("never runs more than the limit at once and runs everything", async () => {
    const limiter = createLimiter(2, 10);
    const limit = limiter.run;
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const task = () =>
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => gates.push(resolve));
        active -= 1;
        return "ok";
      });

    const all = Promise.all([task(), task(), task(), task(), task()]);
    await Promise.resolve();
    expect(active).toBe(2);

    while (gates.length > 0 || active > 0) {
      gates.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    await expect(all).resolves.toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(peak).toBe(2);
  });

  it("keeps going after a task rejects", async () => {
    const { run: limit } = createLimiter(1, 10);

    await expect(
      limit(() => Promise.reject(new Error("boom")))
    ).rejects.toThrow("boom");
    await expect(limit(async () => 1)).resolves.toBe(1);
  });

  it("refuses work beyond the pending cap without starting it", async () => {
    const limiter = createLimiter(1, 1);
    const gate = new Promise<void>((resolve) => setTimeout(resolve, 20));
    const first = limiter.run(() => gate);
    const second = limiter.run(async () => "second");

    await expect(limiter.run(async () => "third")).rejects.toThrow(
      "Too many pending requests"
    );
    await first;
    await expect(second).resolves.toBe("second");
    await expect(limiter.run(async () => "later")).resolves.toBe("later");
  });

  it("rejects waiting tasks on close and drains the running ones", async () => {
    const limiter = createLimiter(1, 5);
    let finish: () => void = () => undefined;
    const started = vi.fn();
    const running = limiter.run(
      () =>
        new Promise<string>((resolve) => {
          finish = () => resolve("done");
        })
    );
    const queued = limiter.run(async () => {
      started();
      return "never";
    });
    const queuedResult = expect(queued).rejects.toThrow("Shutting down");

    limiter.close();
    await queuedResult;
    await expect(limiter.run(async () => 1)).rejects.toThrow("Shutting down");

    let drained = false;
    const drain = limiter.drain().then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);
    finish();
    await drain;
    await expect(running).resolves.toBe("done");
    expect(started).not.toHaveBeenCalled();
  });

  it("hands a freed slot to the waiter, not to work submitted meanwhile", async () => {
    const limiter = createLimiter(1, 10);
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const task = () =>
      limiter.run(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => gates.push(resolve));
        active -= 1;
      });

    const first = task();
    const second = task();
    await Promise.resolve();
    gates.shift()?.();
    await first;
    const third = task();
    while (gates.length > 0 || active > 0) {
      gates.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await Promise.all([second, third]);
    expect(peak).toBe(1);
  });
});
