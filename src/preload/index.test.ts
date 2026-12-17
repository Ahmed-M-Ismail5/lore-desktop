// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";

import type { Api } from "./index";

const send = vi.fn();
const on = vi.fn();
const removeListener = vi.fn();
const exposed: Record<string, unknown> = Object.create(null);

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (key: string, value: unknown) => {
      exposed[key] = value;
    },
  },
  webUtils: { getPathForFile: vi.fn() },
  ipcRenderer: { send, on, invoke: vi.fn(), removeListener },
}));

describe("preload api.loreCancel", () => {
  let api: Api;

  beforeAll(async () => {
    Object.defineProperty(process, "contextIsolated", {
      value: true,
      configurable: true,
    });
    await import("./index");
    api = exposed.api as Api;
  });

  beforeEach(() => {
    send.mockClear();
  });

  it.each(["branchSwitch", "superseded"] as const)(
    "forwards the %s reason over IPC",
    (reason) => {
      api.loreCancel("cmd-1", reason);

      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(
        ipcEvent.LORE_INVOKE_CANCEL,
        "cmd-1",
        reason
      );
    }
  );

  it("sends no reason when none is given", () => {
    api.loreCancel("cmd-2");

    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      ipcEvent.LORE_INVOKE_CANCEL,
      "cmd-2",
      undefined
    );
  });
});

describe("preload api subscriptions", () => {
  let api: Api;

  beforeAll(async () => {
    Object.defineProperty(process, "contextIsolated", {
      value: true,
      configurable: true,
    });
    await import("./index");
    api = exposed.api as Api;
  });

  it("passes payloads only and removes the registered wrapper", () => {
    const cb = vi.fn();
    const off = api.onLoreInvoke(cb);
    const call = on.mock.calls.find(
      ([channel]) => channel === ipcEvent.LORE_INVOKE
    );
    const wrapped = call![1];
    const nativeEvent = { sender: {} };

    wrapped(nativeEvent, { commandId: "c" });

    expect(cb).toHaveBeenCalledWith({ commandId: "c" });
    off();
    expect(removeListener).toHaveBeenCalledWith(ipcEvent.LORE_INVOKE, wrapped);
  });
});
