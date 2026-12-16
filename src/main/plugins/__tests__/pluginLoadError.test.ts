// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, it, expect, vi, beforeEach } from "vitest";

import {
  PLUGIN_LOAD_FAILED_MESSAGE,
  PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE,
  userSafeLoadError,
} from "../pluginLoadError";

const errorLog = vi.hoisted(() => vi.fn());
vi.mock("electron-log", () => ({ default: { error: errorLog } }));

describe("userSafeLoadError", () => {
  beforeEach(() => errorLog.mockClear());

  it("strips paths and require stacks from the returned message", () => {
    const msg = userSafeLoadError(
      "@test/p",
      "user",
      {
        message:
          "Cannot find module 'C:\\Users\\a\\dist\\main.js'\nRequire stack:\n- C:\\app.asar\\out\\main\\index.js",
      },
      "Phase A failed"
    );
    expect(msg).toBe(PLUGIN_LOAD_FAILED_REINSTALL_MESSAGE);
    expect(msg).not.toMatch(/require-failed|Require stack|app\.asar|C:\\/);
  });

  it("logs the full message and stack", () => {
    userSafeLoadError(
      "@test/p",
      "user",
      {
        message: "Cannot find module '/x/dist/main.js'",
        stack: "Error: boom\n    at /x/app.asar/out/main/index.js:1:1",
      },
      "Phase A failed"
    );
    expect(errorLog).toHaveBeenCalledTimes(1);
    const logged = String(errorLog.mock.calls[0][0]);
    expect(logged).toContain("@test/p");
    expect(logged).toContain("/x/dist/main.js");
    expect(logged).toContain("app.asar");
  });

  it("keeps the first line of the raw error for linked dev plugins", () => {
    const msg = userSafeLoadError(
      "@test/p",
      "dev",
      { message: "boom at require\nRequire stack:\n- /x" },
      "Phase A failed"
    );
    expect(msg).toBe("boom at require");
  });

  it("offers reinstall advice only for user-installed plugins", () => {
    const raw = { message: "boom" };
    expect(userSafeLoadError("@test/p", "user", raw, "c")).toMatch(/reinstall/);
    const bundled = userSafeLoadError("@test/p", "bundled", raw, "c");
    expect(bundled).toBe(PLUGIN_LOAD_FAILED_MESSAGE);
    expect(bundled).not.toMatch(/reinstall/);
    const dev = userSafeLoadError("@test/p", "dev", raw, "c");
    expect(dev).toBe("boom");
    expect(dev).not.toMatch(/reinstall/);
  });

  it("falls back to the generic message for blank or non-string linked errors", () => {
    for (const raw of [
      { message: "" },
      { message: "\nat x" },
      "thrown string",
    ] as never[]) {
      const msg = userSafeLoadError("@test/p", "dev", raw, "c");
      expect(msg.trim()).not.toBe("");
    }
    expect(userSafeLoadError("@test/p", "dev", { message: "" }, "c")).toBe(
      PLUGIN_LOAD_FAILED_MESSAGE
    );
  });
});
