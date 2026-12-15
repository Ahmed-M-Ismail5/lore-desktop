// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  MIN_CRASH_RELOAD_INTERVAL_MS,
  reloadOnRendererCrash,
} from "./reloadOnRendererCrash";

import type { RenderProcessGoneDetails, WebContents } from "electron";

vi.mock("electron-log", () => ({ default: { error: vi.fn() } }));

type GoneHandler = (event: unknown, details: RenderProcessGoneDetails) => void;

function setup({ destroyed = false } = {}) {
  let handler: GoneHandler | undefined;
  let clock = 0;
  const reload = vi.fn();
  const webContents = {
    on: (name: string, h: GoneHandler) => {
      if (name === "render-process-gone") handler = h;
    },
    isDestroyed: () => destroyed,
    reload,
  } as unknown as WebContents;
  reloadOnRendererCrash(webContents, "Main window", () => clock);

  const gone = (reason: RenderProcessGoneDetails["reason"], at = clock) => {
    clock = at;
    handler!({}, { reason, exitCode: 1 });
  };
  return { gone, reload };
}

describe("reloadOnRendererCrash", () => {
  it.each(["oom", "crashed", "killed"] as const)(
    "reloads after the renderer is gone with %s",
    (reason) => {
      const { gone, reload } = setup();
      gone(reason);
      expect(reload).toHaveBeenCalledTimes(1);
    }
  );

  it("does not reload after a clean exit", () => {
    const { gone, reload } = setup();
    gone("clean-exit");
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload destroyed web contents", () => {
    const { gone, reload } = setup({ destroyed: true });
    gone("oom");
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload a second crash soon after a reload", () => {
    const { gone, reload } = setup();
    gone("oom", 0);
    gone("oom", MIN_CRASH_RELOAD_INTERVAL_MS - 1);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("reloads again once the interval has passed", () => {
    const { gone, reload } = setup();
    gone("oom", 0);
    gone("oom", MIN_CRASH_RELOAD_INTERVAL_MS);
    expect(reload).toHaveBeenCalledTimes(2);
  });
});
