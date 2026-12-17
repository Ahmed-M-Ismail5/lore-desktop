// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type { PluginRecord } from "./pluginRecord";

export type PluginMgmtListResult = PluginRecord[];

// Payload of the PLUGIN_MGMT_CHANGED broadcast: the full snapshot, so the
// renderer replaces rather than patches its copy.
export type PluginMgmtChangedPayload = PluginRecord[];

export type PluginMgmtInstallOrigin = "picker" | "drop";

// How main treats `zipPath` depends on `origin`. The renderer realm is shared
// with plugin bundles, so the renderer's choice of origin grants nothing by
// itself: main asks the user in its own native dialog before installing
// anything the user did not pick in main's picker, and before replacing any
// installed plugin. It asks after extracting and validating the zip, and
// installs exactly what it showed.
export interface PluginMgmtInstallArgs {
  zipPath: string;
  // "picker": zipPath must be a path main itself returned from dialog:openFile
  // this session (allow-list, checked before any filesystem access).
  // "drop": zipPath is renderer-supplied (webUtils.getPathForFile on a dropped
  // File); main's native confirmation is the approval.
  origin: PluginMgmtInstallOrigin;
  // Client-minted token echoed on PLUGIN_MGMT_INSTALL_PROGRESS. Correlation only;
  // main never trusts it for anything else.
  installId: string;
  // Fingerprint main returned from inspection; install refuses a zip whose
  // bytes no longer match what the user previewed.
  fingerprint?: string;
}

// Read-only pre-check of a zip the user just added to the Add Plugin dialog.
// `origin` means the same as for install; the picker allow-list entry is not
// consumed, so the install that follows still passes.
export interface PluginMgmtInspectArgs {
  zipPath: string;
  origin: PluginMgmtInstallOrigin;
}

// A rejection (not "invalid") means the path itself was refused.
export type PluginMgmtInspectResult =
  | {
      status: "valid";
      pluginId: string;
      version: string;
      fingerprint: string;
      // Set when installing would replace an installed copy.
      existingVersion?: string;
    }
  | { status: "invalid"; error: string };

export type PluginMgmtInstallPhase =
  | "validating"
  | "extracting"
  | "checking"
  | "installing"
  | "activating"
  | "done"
  | "failed";

export interface PluginMgmtInstallProgressPayload {
  installId: string;
  phase: PluginMgmtInstallPhase;
  // Only during "extracting": bytes written / declared uncompressed total, 0–100.
  percent?: number;
  // Only with "failed": the bare error message, never a stack.
  message?: string;
}

export type PluginMgmtRevealResult = void;

// `pluginId` is the validated manifest id (@scope/name). On "installed" it
// lets the renderer select the plugin it just installed instead of diffing
// the list before and after, which mis-attributes any plugin that lands in
// between. "declined": the user cancelled main's confirmation.
export type PluginMgmtInstallResult =
  | { status: "installed"; pluginId: string }
  | { status: "declined"; pluginId: string };

// Markdown of the plugin's README, or null when it ships none.
export type PluginMgmtReadmeResult = string | null;

export type PluginRendererErrorStage = "import" | "brand-check" | "register";

// Sent on PLUGIN_RENDERER_ERROR by host renderer code, not by the plugin.
export interface PluginRendererErrorPayload {
  pluginId: string;
  stage: PluginRendererErrorStage;
  // The thrown error's message only; never a stack.
  message: string;
}

// Resolves PLUGIN_MGMT_LINK_DEV. On "canceled", the user dismissed main's
// folder dialog — nothing changed and no broadcast follows. pluginId is the
// validated manifest id so the renderer can select the plugin it just linked.
export type PluginMgmtLinkDevResult =
  | { status: "linked"; pluginId: string }
  | { status: "canceled" };

export type PluginRendererEntryAction = "load" | "unload" | "reload";

// Payload of the PLUGIN_RENDERER_ENTRY broadcast; sent by main after a
// post-boot (re)load or teardown of a plugin that declares manifest.renderer.
export interface PluginRendererEntryPayload {
  pluginId: string;
  action: PluginRendererEntryAction;
  // Manifest-relative renderer entry; present for load/reload.
  renderer?: string;
  // Absolute plugin dir; dev-server /@fs/ URLs only. Packaged builds ignore it.
  pluginPath?: string;
  // Per-plugin, strictly increasing. The renderer puts it in the import URL so
  // each generation evaluates a fresh module graph: a leading g<N> path
  // segment for urc-plugin:// (inherited by split chunks), ?v= for dev /@fs/.
  generation: number;
}

// Sent on PLUGIN_RENDERER_ENTRY_REGISTERED by host renderer code (the entry
// loader), not by the plugin, after register() succeeded for that generation.
export interface PluginRendererEntryRegisteredPayload {
  pluginId: string;
  generation: number;
}
