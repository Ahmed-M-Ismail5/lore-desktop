// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { EventEmitter } from "node:events";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("electron-log", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

class FakeApp extends EventEmitter {
  quitCalls = 0;
  exited = false;
  quit() {
    this.quitCalls++;
    const event = {
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    this.emit("will-quit", event);
    if (!event.defaultPrevented) {
      this.exited = true;
      this.emit("quit", event, 0);
    }
  }
}

const load = async () => {
  vi.resetModules();
  return import("../shutdown");
};

const realPlatform = process.platform;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value: platform });

describe("setupShutDown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    setPlatform(realPlatform);
    vi.useRealTimers();
  });

  it("holds an app.quit() until the shutdown callback has finished", async () => {
    const { setupShutDown } = await load();
    const app = new FakeApp();
    let finish!: () => void;
    const callback = vi.fn(
      () => new Promise<void>((resolve) => (finish = resolve))
    );
    setupShutDown(app as unknown as Electron.App, callback);

    app.quit();
    expect(callback).toHaveBeenCalledTimes(1);
    expect(app.exited).toBe(false);

    finish();
    await vi.runAllTimersAsync();
    expect(app.exited).toBe(true);
    expect(callback).toHaveBeenCalledTimes(1);
  });

  it("runs the callback once when the windows close and then quits on non-macOS", async () => {
    setPlatform("linux");
    const { setupShutDown } = await load();
    const app = new FakeApp();
    const callback = vi.fn(async () => {});
    setupShutDown(app as unknown as Electron.App, callback);

    app.emit("window-all-closed");
    await vi.runAllTimersAsync();

    expect(callback).toHaveBeenCalledTimes(1);
    expect(app.exited).toBe(true);
  });

  it("does not run shutdown or quit on window-all-closed on macOS", async () => {
    setPlatform("darwin");
    const { setupShutDown } = await load();
    const app = new FakeApp();
    const callback = vi.fn(async () => {});
    setupShutDown(app as unknown as Electron.App, callback);

    app.emit("window-all-closed");
    await vi.runAllTimersAsync();

    expect(callback).not.toHaveBeenCalled();
    expect(app.exited).toBe(false);
  });

  it("quits after the cap when the callback never finishes", async () => {
    const { setupShutDown } = await load();
    const app = new FakeApp();
    setupShutDown(
      app as unknown as Electron.App,
      () => new Promise<void>(() => {}),
      1000
    );

    app.quit();
    await vi.advanceTimersByTimeAsync(999);
    expect(app.exited).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(app.exited).toBe(true);
  });

  it("quits when the callback throws", async () => {
    const { setupShutDown } = await load();
    const app = new FakeApp();
    setupShutDown(app as unknown as Electron.App, async () => {
      throw new Error("boom");
    });

    app.quit();
    await vi.runAllTimersAsync();
    expect(app.exited).toBe(true);
  });
});
