// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";

import type { IpcRendererEvent } from "electron";

type NativeListener = (event: IpcRendererEvent, ...args: unknown[]) => void;
type Listener = (...args: unknown[]) => void;

export interface ElectronBridgeIpc {
  send(channel: string, ...args: unknown[]): void;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
  on(channel: string, listener: NativeListener): void;
  removeListener(channel: string, listener: NativeListener): void;
}

export interface ElectronBridge {
  ipcRenderer: {
    send(channel: string, ...args: unknown[]): void;
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    on(channel: string, listener: Listener): () => void;
    once(channel: string, listener: Listener): () => void;
  };
  webUtils: { getPathForFile(file: File): string };
  process: { platform: string };
}

function toSet(channels: readonly ipcEvent[]): Record<string, true> {
  const set: Record<string, true> = Object.create(null);
  for (const channel of channels) set[channel] = true;
  return set;
}

export const SEND_CHANNELS = toSet([
  ipcEvent.PLUGIN_ACTIVATED_ACK,
  ipcEvent.PLUGIN_MESSAGE_TO_MAIN,
  ipcEvent.PLUGIN_RENDERER_ERROR,
  ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
  ipcEvent.HOST_COMMAND_STREAM_FRAME,
  ipcEvent.PLUGIN_STORE_EMIT,
  ipcEvent.PLUGIN_STORE_REPLY,
  ipcEvent.PLUGIN_STORE_RENDERER_READY,
]);

export const INVOKE_CHANNELS = toSet([
  ipcEvent.PLUGIN_GET_INITIAL_STATE,
  ipcEvent.PLUGIN_REQUEST_PORT,
  ipcEvent.PLUGIN_EVENT_SUBSCRIBE,
  ipcEvent.PLUGIN_EVENT_UNSUBSCRIBE,
  ipcEvent.PLUGIN_LOG,
  ipcEvent.PLUGIN_BRIDGE_DISPOSE,
  ipcEvent.PLUGIN_ON_PAGE,
]);

export const ON_CHANNELS = toSet([
  ipcEvent.PLUGIN_ACCESS_ANNOUNCE,
  ipcEvent.PLUGIN_ACTIVATED,
  ipcEvent.PLUGIN_DEACTIVATED,
  ipcEvent.PLUGIN_RENDERER_ENTRY,
  ipcEvent.PLUGIN_EVENT_BROADCAST,
  ipcEvent.PLUGIN_MESSAGE_TO_RENDERER,
  ipcEvent.HOST_COMMAND_STREAM_INVOKE,
  ipcEvent.HOST_COMMAND_STREAM_CANCEL,
  ipcEvent.PLUGIN_STORE_INVOKE,
]);

function assertAllowed(
  allowed: Record<string, true>,
  kind: string,
  channel: unknown
): asserts channel is string {
  if (typeof channel !== "string" || !allowed[channel]) {
    throw new Error(
      `IPC ${kind} on channel "${String(channel)}" is not allowed`
    );
  }
}

export function createElectronBridge(
  ipc: ElectronBridgeIpc,
  webUtils: { getPathForFile(file: File): string },
  platform: string
): ElectronBridge {
  return {
    ipcRenderer: {
      send(channel, ...args) {
        assertAllowed(SEND_CHANNELS, "send", channel);
        ipc.send(channel, ...args);
      },
      invoke(channel, ...args) {
        try {
          assertAllowed(INVOKE_CHANNELS, "invoke", channel);
        } catch (error) {
          return Promise.reject(error);
        }
        return ipc.invoke(channel, ...args);
      },
      on(channel, listener) {
        assertAllowed(ON_CHANNELS, "listen", channel);
        // The native event carries Electron-owned fields; renderer code gets payloads only.
        const wrapped: NativeListener = (_event, ...args) => listener(...args);
        ipc.on(channel, wrapped);
        return () => {
          ipc.removeListener(channel, wrapped);
        };
      },
      once(channel, listener) {
        assertAllowed(ON_CHANNELS, "listen", channel);
        const wrapped: NativeListener = (_event, ...args) => {
          ipc.removeListener(channel, wrapped);
          listener(...args);
        };
        ipc.on(channel, wrapped);
        return () => {
          ipc.removeListener(channel, wrapped);
        };
      },
    },
    webUtils: { getPathForFile: (file) => webUtils.getPathForFile(file) },
    process: { platform },
  };
}
