// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { ipcEvent } from "@shared/ipcEvents";
import log from "electron-log";

import { linkDevFolder } from "./dev/linkDevFolder";
import { confirmPluginInstall } from "./install/confirmPluginInstall";
import {
  inspectPluginZip,
  installPluginFromZip,
  makeInstallDeps,
} from "./install/installPluginFromZip";
import {
  close as closeOperationQueue,
  drain as drainOperationQueue,
  enqueue,
} from "./install/installQueue";
import { createLimiter } from "./install/limitConcurrency";

import type { PluginManifest } from "@lore-vcs/desktop-plugins-sdk";
import type {
  PluginMgmtInspectArgs,
  PluginMgmtInspectResult,
  PluginMgmtInstallArgs,
  PluginMgmtInstallProgressPayload,
  PluginMgmtInstallResult,
  PluginMgmtLinkDevResult,
  PluginRendererEntryRegisteredPayload,
  PluginRendererErrorPayload,
  PluginRendererErrorStage,
} from "@shared/plugins/pluginManagementIpc";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

// The slice of MainPluginRuntime these handlers need; retire,
// installFromDirectory and broadcastInstallProgress are the installer's.
export interface PluginManagementRuntime {
  listRecords(): PluginRecord[];
  readReadme(pluginId: string): string | null;
  revealPluginFolder(pluginId: string): Promise<void>;
  enable(pluginId: string): Promise<void>;
  disable(pluginId: string): Promise<void>;
  uninstall(pluginId: string): Promise<void>;
  retire(pluginId: string): Promise<void>;
  installFromDirectory(dir: string, source: "user" | "dev"): Promise<void>;
  linkDevDirectory(dir: string): Promise<PluginMgmtLinkDevResult>;
  unlinkDev(pluginId: string): Promise<void>;
  broadcastInstallProgress(payload: PluginMgmtInstallProgressPayload): void;
  getInstalledManifest(pluginId: string): PluginManifest | undefined;
  recordRendererError(
    pluginId: string,
    stage: PluginRendererErrorStage,
    message: string
  ): void;
  markRendererLive(pluginId: string, generation: number): void;
}

export interface PluginManagementIPCOptions {
  // Injectable so tests skip the real installer (electron + filesystem).
  install?: (
    args: PluginMgmtInstallArgs,
    sender: Electron.WebContents | undefined
  ) => Promise<PluginMgmtInstallResult>;
  // Injectable for the same reason: the real link flow opens a native dialog.
  inspect?: (args: PluginMgmtInspectArgs) => Promise<PluginMgmtInspectResult>;
  linkDev?: (
    sender: Electron.WebContents | undefined
  ) => Promise<PluginMgmtLinkDevResult>;
}

export const MAX_CONCURRENT_INSPECTS = 2;
export const MAX_PENDING_INSPECTS = 16;
const inspectLimiter = createLimiter(
  MAX_CONCURRENT_INSPECTS,
  MAX_PENDING_INSPECTS
);

const INVALID_PLUGIN_ID = "Invalid plugin id";
const MAX_PLUGIN_ID_LENGTH = 256;
const MAX_RENDERER_ERROR_MESSAGE_LENGTH = 2000;
// Bounds shutdown on an operation that never settles. 35 s sits above the
// 30 s activation readiness barrier, so an install still activating is waited
// out and only a hung operation hits the bound.
const DRAIN_TIMEOUT_MS = 35_000;
// Null-prototype: `stage` comes from the renderer, so "toString" must miss.
const RENDERER_ERROR_STAGES: Record<string, true> = Object.assign(
  Object.create(null),
  { import: true, "brand-check": true, register: true } satisfies Record<
    PluginRendererErrorStage,
    true
  >
);

// PLUGIN_RENDERER_ERROR is a renderer -> main send, so it is an `on` listener
// and must be removed by reference; the invoke handlers are removed by channel.
let rendererErrorListener:
  | ((event: Electron.IpcMainEvent, payload: unknown) => void)
  | null = null;

// Same for PLUGIN_RENDERER_ENTRY_REGISTERED: a send, removed by reference.
let rendererEntryRegisteredListener:
  | ((event: Electron.IpcMainEvent, payload: unknown) => void)
  | null = null;

const MANAGEMENT_CHANNELS = [
  ipcEvent.PLUGIN_MGMT_LIST,
  ipcEvent.PLUGIN_MGMT_ENABLE,
  ipcEvent.PLUGIN_MGMT_DISABLE,
  ipcEvent.PLUGIN_MGMT_UNINSTALL,
  ipcEvent.PLUGIN_MGMT_INSTALL,
  ipcEvent.PLUGIN_MGMT_INSPECT,
  ipcEvent.PLUGIN_MGMT_README,
  ipcEvent.PLUGIN_MGMT_REVEAL,
  ipcEvent.PLUGIN_MGMT_LINK_DEV,
  ipcEvent.PLUGIN_MGMT_UNLINK_DEV,
];

export function initPluginManagementIPC(
  ipcMain: Electron.IpcMain,
  runtime: PluginManagementRuntime,
  options?: PluginManagementIPCOptions
): void {
  // Built per call, not at init: makeInstallDeps reads the plugins root and
  // the app paths, which are only meaningful at install time.
  const install =
    options?.install ??
    ((args: PluginMgmtInstallArgs, sender: Electron.WebContents | undefined) =>
      installPluginFromZip(
        args,
        makeInstallDeps(runtime, (request) =>
          confirmPluginInstall(sender, request)
        )
      ));

  const inspect =
    options?.inspect ??
    ((args: PluginMgmtInspectArgs) =>
      inspectPluginZip(
        args,
        makeInstallDeps(runtime, () => Promise.resolve(false))
      ));

  const linkDev =
    options?.linkDev ?? ((sender) => linkDevFolder(runtime, { sender }));

  register(ipcMain, ipcEvent.PLUGIN_MGMT_LIST, () => runtime.listRecords());

  // Enable, disable and uninstall mutate the same rows and folders as the
  // installer, so they share its queue: an uninstall mid-install would delete
  // what install is about to report as installed. Ids are shape-checked first
  // so a malformed one cannot consume a slot; the reads stay off the queue.
  register(ipcMain, ipcEvent.PLUGIN_MGMT_ENABLE, (arg) => {
    const id = assertPluginId(arg);
    return enqueue(() => runtime.enable(id));
  });

  register(ipcMain, ipcEvent.PLUGIN_MGMT_DISABLE, (arg) => {
    const id = assertPluginId(arg);
    return enqueue(() => runtime.disable(id));
  });

  register(ipcMain, ipcEvent.PLUGIN_MGMT_UNINSTALL, (arg) => {
    const id = assertPluginId(arg);
    return enqueue(() => runtime.uninstall(id));
  });

  register(ipcMain, ipcEvent.PLUGIN_MGMT_README, (arg) =>
    runtime.readReadme(assertPluginId(arg))
  );

  register(ipcMain, ipcEvent.PLUGIN_MGMT_REVEAL, (arg) =>
    runtime.revealPluginFolder(assertPluginId(arg))
  );

  // Forwarded unchanged: the installer re-validates the args from scratch.
  register(ipcMain, ipcEvent.PLUGIN_MGMT_INSTALL, (args, event) =>
    enqueue(() => install(args as PluginMgmtInstallArgs, event?.sender))
  );

  // Not queued behind installs: it only reads, in its own temp dir. The
  // limiter keeps a large batch of drops from extracting every zip at once.
  register(ipcMain, ipcEvent.PLUGIN_MGMT_INSPECT, (args) =>
    inspectLimiter.run(() => inspect(args as PluginMgmtInspectArgs))
  );

  // No argument: main opens its own dialog, so a renderer path is ignored,
  // not validated. Only the sender is forwarded, to parent the dialog.
  register(ipcMain, ipcEvent.PLUGIN_MGMT_LINK_DEV, (_arg, event) =>
    linkDev(event.sender)
  );

  register(ipcMain, ipcEvent.PLUGIN_MGMT_UNLINK_DEV, (arg) => {
    const id = assertPluginId(arg);
    return enqueue(() => runtime.unlinkDev(id));
  });

  rendererErrorListener = (_event, payload) => {
    const report = parseRendererError(payload);
    if (!report) {
      log.warn("[plugins] PLUGIN_RENDERER_ERROR rejected: malformed payload");
      return;
    }
    // Same liveness table the bridge handlers consult: an id the host does
    // not know (or has disabled) is dropped, never recorded.
    if (!runtime.getInstalledManifest(report.pluginId)) {
      log.warn(
        `[plugins] PLUGIN_RENDERER_ERROR ignored for unknown plugin "${report.pluginId}"`
      );
      return;
    }
    // The renderer only console.warns these, and DevTools output is not in
    // the log file — so a user-reported "the plugin's UI is missing" arrived
    // with no evidence of why. recordRendererError puts the text on the
    // plugin record for the Plugins screen; this puts it in the log.
    log.warn(
      `[plugins] renderer entry failed for ${report.pluginId} (${report.stage}): ${report.message}`
    );
    runtime.recordRendererError(report.pluginId, report.stage, report.message);
  };
  ipcMain.on(ipcEvent.PLUGIN_RENDERER_ERROR, rendererErrorListener);

  rendererEntryRegisteredListener = (_event, payload) => {
    const ack = parseRendererEntryRegistered(payload);
    if (!ack) {
      log.warn(
        "[plugins] PLUGIN_RENDERER_ENTRY_REGISTERED rejected: malformed payload"
      );
      return;
    }
    if (!runtime.getInstalledManifest(ack.pluginId)) {
      log.warn(
        `[plugins] PLUGIN_RENDERER_ENTRY_REGISTERED ignored for unknown plugin "${ack.pluginId}"`
      );
      return;
    }
    // The runtime owns the generation counter, so it judges the ack.
    runtime.markRendererLive(ack.pluginId, ack.generation);
  };
  ipcMain.on(
    ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
    rendererEntryRegisteredListener
  );
}

// Awaited by the caller: the queue must be empty before the runtime shuts
// down and the database closes, or a queued entry mounts or retires a plugin
// against a dead runtime. The queue is left closed, so late arrivals refuse.
export async function shutdownPluginManagementIPC(
  ipcMain: Electron.IpcMain
): Promise<void> {
  for (const channel of MANAGEMENT_CHANNELS) {
    ipcMain.removeHandler(channel);
  }
  if (rendererErrorListener) {
    ipcMain.removeListener(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      rendererErrorListener
    );
    rendererErrorListener = null;
  }
  if (rendererEntryRegisteredListener) {
    ipcMain.removeListener(
      ipcEvent.PLUGIN_RENDERER_ENTRY_REGISTERED,
      rendererEntryRegisteredListener
    );
    rendererEntryRegisteredListener = null;
  }
  // Only after the handlers are gone, so nothing can enqueue while we drain.
  closeOperationQueue();
  inspectLimiter.close();
  await drainWithTimeout(
    Promise.all([drainOperationQueue(), inspectLimiter.drain()])
  );
}

// Warns rather than rejects on timeout: a stuck operation must not stop the
// rest of the shutdown sequence from running.
async function drainWithTimeout(drained: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), DRAIN_TIMEOUT_MS);
  });
  const outcome = await Promise.race([
    drained.then(() => "drained" as const),
    timedOut,
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
  if (outcome === "timeout") {
    log.warn(
      `[plugins] plugin operation queue did not drain within ${DRAIN_TIMEOUT_MS} ms; continuing shutdown`
    );
  }
}

// The renderer is untrusted: only the declared shape gets through, the
// message is truncated, and the id is shape-checked here and resolved against
// the live manifest table by the caller — never used to build a path.
function parseRendererError(
  payload: unknown
): PluginRendererErrorPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { pluginId, stage, message } = payload as Record<string, unknown>;
  if (
    typeof pluginId !== "string" ||
    pluginId.length === 0 ||
    pluginId.length > MAX_PLUGIN_ID_LENGTH ||
    pluginId.includes("\0")
  ) {
    return null;
  }
  if (typeof stage !== "string" || !RENDERER_ERROR_STAGES[stage]) return null;
  if (typeof message !== "string") return null;
  return {
    pluginId,
    stage: stage as PluginRendererErrorStage,
    message: message.slice(0, MAX_RENDERER_ERROR_MESSAGE_LENGTH),
  };
}

// Same untrusted-renderer treatment as parseRendererError. Generations start
// at 1, so a zero or negative one is as malformed as a missing field.
function parseRendererEntryRegistered(
  payload: unknown
): PluginRendererEntryRegisteredPayload | null {
  if (typeof payload !== "object" || payload === null) return null;
  const { pluginId, generation } = payload as Record<string, unknown>;
  if (
    typeof pluginId !== "string" ||
    pluginId.length === 0 ||
    pluginId.length > MAX_PLUGIN_ID_LENGTH ||
    pluginId.includes("\0")
  ) {
    return null;
  }
  if (
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation <= 0
  ) {
    return null;
  }
  return { pluginId, generation };
}

// Runtime failures reach the renderer as invoke rejections; they are logged
// here first because the renderer only surfaces the message.
function register(
  ipcMain: Electron.IpcMain,
  channel: string,
  handler: (arg: unknown, event: Electron.IpcMainInvokeEvent) => unknown
): void {
  ipcMain.handle(channel, async (event, arg: unknown) => {
    try {
      return await handler(arg, event);
    } catch (e) {
      log.warn(`[plugins] ${channel} failed: ${(e as Error).message}`);
      throw e;
    }
  });
}

// The renderer is untrusted. Shape only: the runtime resolves the id through
// the registry, so no path is built from it here.
function assertPluginId(arg: unknown): string {
  if (
    typeof arg !== "string" ||
    arg.length === 0 ||
    arg.length > MAX_PLUGIN_ID_LENGTH ||
    arg.includes("\0")
  ) {
    throw new Error(INVALID_PLUGIN_ID);
  }
  return arg;
}
