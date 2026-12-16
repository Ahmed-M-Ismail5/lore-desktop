// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The `create` command: prompts for a plugin id, shape and slot, then writes
// the scaffold. Every template is generated in process — nothing is read from
// disk, and no repository root is assumed.

import { existsSync } from "node:fs";
import path from "node:path";

import input from "@inquirer/input";
import select from "@inquirer/select";

import { CliCommandError } from "../args";
import { PUBLISHED_SDK_RANGE } from "../manifest";
import { planFiles } from "../plan";
import { parsePluginId, validatePluginId } from "../pluginName";
import { writeScaffold } from "../scaffold";
import {
  findWorkspaceRoot,
  isInsideRoot,
  resolveTarget,
  userPluginsDir,
  workspaceTsconfigBase,
} from "../target";
import { SHAPES, SLOT_TAGS } from "../templates";

import type { SlotTag } from "../../slots";
import type { CreateOptions } from "../args";
import type { Answers } from "../plan";
import type { PluginShape } from "../templates";

const WORKSPACE_SDK_RANGE = "workspace:^";

function assertInsideRoot(parentRoot: string, targetDir: string): void {
  if (isInsideRoot(parentRoot, targetDir)) return;

  throw new CliCommandError(
    `Refusing to scaffold outside ${path.resolve(parentRoot)}: ` +
      `resolved to ${path.resolve(targetDir)}`
  );
}

async function promptUser(): Promise<Answers> {
  const pluginId = await input({
    message: "Plugin id (@scope/name):",
    validate: (value: string): boolean | string => {
      const result = validatePluginId(value);
      return result.ok ? true : result.message;
    },
  });

  // Explicit type arguments rather than inference from the choices tuple, so a
  // widened element type is a compile error here instead of further downstream.
  const shape = await select<PluginShape>({
    message: "Plugin shape:",
    choices: SHAPES,
  });

  if (shape === "backend only") {
    return { pluginId, shape, slotTag: undefined };
  }

  const slotTag = await select<SlotTag>({
    message: "Slot tag:",
    choices: SLOT_TAGS,
  });

  return { pluginId, shape, slotTag };
}

// Pure so the text can be tested; the interactive flow around it cannot be.
export function nextSteps(
  targetDir: string,
  workspaceRoot: string | undefined
): string[] {
  const lines = [
    "",
    "Next steps:",
    `  1. cd ${targetDir}`,
    "  2. Edit src/contract.ts to define your data shape",
  ];

  if (workspaceRoot !== undefined) {
    lines.push(
      `  3. pnpm install   (from ${workspaceRoot})`,
      `  4. pnpm build:plugins   (from ${workspaceRoot})`,
      "  5. pnpm dev -- /path/to/repository",
      ""
    );
    return lines;
  }

  // The scaffold's scripts wrap the bin the SDK devDependency installs — no
  // global install, and the same SDK version the plugin builds against.
  lines.push(
    "  3. pnpm install",
    "  4. pnpm build",
    "  5. pnpm dev    (rebuild on save; link the folder in the app)",
    "  6. pnpm package    (zip for the Plugins screen)",
    "  7. See README.md for details",
    "",
    "pnpm build, pnpm dev and pnpm package run the SDK's bin:",
    "lore-plugin build, lore-plugin dev and lore-plugin pack.",
    "",
    "Install the packed zip from the app's Plugins screen (Add plugin → zip).",
    `Installed plugins live under ${userPluginsDir()}.`,
    ""
  );
  return lines;
}

function printNextSteps(
  targetDir: string,
  workspaceRoot: string | undefined
): void {
  for (const line of nextSteps(targetDir, workspaceRoot)) {
    console.log(line);
  }
}

export async function runCreate(options: CreateOptions): Promise<void> {
  console.log("\n✨ Lore Desktop — Plugin Scaffolding\n");

  const answers = await promptUser();
  const parsed = parsePluginId(answers.pluginId);
  if (!parsed) {
    throw new CliCommandError(`Invalid plugin id: ${answers.pluginId}`);
  }

  const { scope, name } = parsed;
  const { parentRoot, targetDir } = resolveTarget(options.outDir, scope, name);
  assertInsideRoot(parentRoot, targetDir);

  console.log(`Output directory: ${targetDir}`);

  if (existsSync(targetDir)) {
    throw new CliCommandError(
      `Directory already exists: ${targetDir}\n` +
        "    Refusing to overwrite an existing plugin."
    );
  }

  // `workspace:` is a pnpm-workspace-only protocol — it does not resolve
  // outside one, so a scaffold there must name a published range instead.
  const workspaceRoot = findWorkspaceRoot(targetDir);
  const inWorkspace = workspaceRoot !== undefined;
  const sdkDependency = inWorkspace ? WORKSPACE_SDK_RANGE : PUBLISHED_SDK_RANGE;

  const workspace =
    workspaceRoot === undefined
      ? undefined
      : { tsconfigBase: workspaceTsconfigBase(targetDir, workspaceRoot) };

  const written = writeScaffold(
    targetDir,
    planFiles(answers, name, sdkDependency, workspace)
  );

  console.log(`\n✅  Scaffolded ${answers.pluginId}`);
  console.log("");
  for (const relPath of written) {
    console.log(`   ${relPath}`);
  }
  printNextSteps(targetDir, workspaceRoot);
}
