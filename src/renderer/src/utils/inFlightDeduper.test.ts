// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it, vi } from "vitest";

import { createInFlightDeduper } from "./inFlightDeduper";

describe("createInFlightDeduper", () => {
  it("shares one run between concurrent calls with the same key", () => {
    const deduper = createInFlightDeduper();
    const start = vi.fn(() => new Promise<number>(() => {}));

    const first = deduper.run("a", start);
    const second = deduper.run("a", start);

    expect(start).toHaveBeenCalledTimes(1);
    expect(second).toBe(first);
  });

  it("runs different keys independently", () => {
    const deduper = createInFlightDeduper();
    const start = vi.fn(() => new Promise<number>(() => {}));

    deduper.run("local", start);
    deduper.run("remote", start);

    expect(start).toHaveBeenCalledTimes(2);
  });

  it("starts again once the previous run settled, success or failure", async () => {
    const deduper = createInFlightDeduper();
    const start = vi.fn(() => Promise.resolve(1));
    await deduper.run("a", start);
    await Promise.resolve();
    await deduper.run("a", start);
    expect(start).toHaveBeenCalledTimes(2);

    const failing = vi.fn(() => Promise.reject(new Error("x")));
    await deduper.run("b", failing).then(undefined, () => {});
    await Promise.resolve();
    await deduper.run("b", failing).then(undefined, () => {});
    expect(failing).toHaveBeenCalledTimes(2);
  });

  it("does not collide with Object.prototype names", () => {
    const deduper = createInFlightDeduper();
    const start = vi.fn(() => new Promise<number>(() => {}));

    deduper.run("toString", start);
    deduper.run("__proto__", start);

    expect(start).toHaveBeenCalledTimes(2);
  });
});
