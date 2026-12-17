// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";

import { createElectronBridge } from "./electronBridge";

function setup() {
  const ipc = {
    send: vi.fn(),
    invoke: vi.fn().mockResolvedValue("ok"),
    on: vi.fn(),
    removeListener: vi.fn(),
  };
  ipc.removeListener.mockReturnValue(ipc);
  const webUtils = { getPathForFile: vi.fn().mockReturnValue("/a/b") };
  const bridge = createElectronBridge(ipc, webUtils, "linux");
  return { ipc, webUtils, bridge };
}

describe("createElectronBridge", () => {
  it("forwards allowed send, invoke and on channels", async () => {
    const { ipc, bridge } = setup();
    const listener = vi.fn();

    bridge.ipcRenderer.send(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, { a: 1 });
    await expect(
      bridge.ipcRenderer.invoke(ipcEvent.PLUGIN_LOG, 2)
    ).resolves.toBe("ok");
    const off = bridge.ipcRenderer.on(ipcEvent.PLUGIN_ACTIVATED, listener);

    expect(ipc.send).toHaveBeenCalledWith(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, {
      a: 1,
    });
    expect(ipc.invoke).toHaveBeenCalledWith(ipcEvent.PLUGIN_LOG, 2);
    expect(ipc.on).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_ACTIVATED,
      expect.any(Function)
    );
    const wrapped = ipc.on.mock.calls[0][1];
    expect(off()).toBeUndefined();
    expect(ipc.removeListener).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_ACTIVATED,
      wrapped
    );
  });

  it("on forwards payload arguments only, never the native event", () => {
    const { ipc, bridge } = setup();
    const listener = vi.fn();
    bridge.ipcRenderer.on(ipcEvent.PLUGIN_ACTIVATED, listener);
    const nativeEvent = { sender: {}, ports: [] };

    ipc.on.mock.calls[0][1](nativeEvent, { a: 1 }, 2);

    expect(listener).toHaveBeenCalledWith({ a: 1 }, 2);
    expect(listener.mock.calls[0]).not.toContain(nativeEvent);
  });

  it("rejects channels outside the allowlist", async () => {
    const { ipc, bridge } = setup();
    const listener = vi.fn();

    expect(() => bridge.ipcRenderer.send("evil", 1)).toThrow(/not allowed/);
    await expect(bridge.ipcRenderer.invoke("evil")).rejects.toThrow(
      /not allowed/
    );
    expect(() => bridge.ipcRenderer.on("evil", listener)).toThrow();
    expect(() => bridge.ipcRenderer.once("evil", listener)).toThrow();
    expect(() => bridge.ipcRenderer.send("__proto__")).toThrow();
    expect(() => bridge.ipcRenderer.send("toString")).toThrow();

    expect(ipc.send).not.toHaveBeenCalled();
    expect(ipc.invoke).not.toHaveBeenCalled();
    expect(ipc.on).not.toHaveBeenCalled();
    expect(ipc.removeListener).not.toHaveBeenCalled();
  });

  it("does not reuse a channel in a direction it is not allowed for", async () => {
    const { bridge } = setup();

    expect(() => bridge.ipcRenderer.send(ipcEvent.PLUGIN_LOG)).toThrow();
    await expect(
      bridge.ipcRenderer.invoke(ipcEvent.PLUGIN_MESSAGE_TO_MAIN)
    ).rejects.toThrow();
    expect(() =>
      bridge.ipcRenderer.on(ipcEvent.PLUGIN_MESSAGE_TO_MAIN, vi.fn())
    ).toThrow();
  });

  it("once removes itself after the first event", () => {
    const { ipc, bridge } = setup();
    const listener = vi.fn();
    const off = bridge.ipcRenderer.once(ipcEvent.PLUGIN_DEACTIVATED, listener);
    const wrapped = ipc.on.mock.calls[0][1];

    wrapped({ sender: {} }, 1);

    expect(ipc.removeListener).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_DEACTIVATED,
      wrapped
    );
    expect(listener).toHaveBeenCalledOnce();
    expect(listener).toHaveBeenCalledWith(1);
    expect(off()).toBeUndefined();
  });

  it("exposes no process.env, raw ipcRenderer helpers, or extra process data", () => {
    const { bridge } = setup();

    expect(bridge.process).toEqual({ platform: "linux" });
    expect("env" in bridge.process).toBe(false);
    expect(Object.keys(bridge).sort()).toEqual([
      "ipcRenderer",
      "process",
      "webUtils",
    ]);
    expect(bridge.ipcRenderer).not.toHaveProperty("sendSync");
    expect(bridge.ipcRenderer).not.toHaveProperty("sendTo");
    expect(bridge.ipcRenderer).not.toHaveProperty("postMessage");
    expect(bridge.ipcRenderer).not.toHaveProperty("removeAllListeners");
  });

  it("delegates getPathForFile", () => {
    const { webUtils, bridge } = setup();
    const file = {} as File;
    expect(bridge.webUtils.getPathForFile(file)).toBe("/a/b");
    expect(webUtils.getPathForFile).toHaveBeenCalledWith(file);
  });
});
