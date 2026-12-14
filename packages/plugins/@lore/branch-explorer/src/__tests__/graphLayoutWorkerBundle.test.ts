// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { buildOnce } from "../../../../../plugin-sdk/src/cli/commands/build";

const pluginDir = path.resolve(
  process.cwd(),
  "packages/plugins/@lore/branch-explorer"
);

describe("@lore/branch-explorer graph layout worker bundle", () => {
  it("emits a self-contained ESM worker at the URL resolved by the built page chunk", async () => {
    await buildOnce(pluginDir, {
      typecheck: false,
      minify: true,
      sourcemap: "linked",
    });

    const distDir = path.join(pluginDir, "dist");
    const chunksDir = path.join(distDir, "chunks");
    const pageChunkName = readdirSync(chunksDir).find(
      (name) => name.startsWith("branchExplorerPage-") && name.endsWith(".js")
    );
    expect(pageChunkName).toBeDefined();

    const pageChunkPath = path.join(chunksDir, pageChunkName!);
    const pageChunkSource = readFileSync(pageChunkPath, "utf8");
    const workerMatches = [
      ...pageChunkSource.matchAll(
        /new URL\("([^"]*graphLayoutWorker[^"]*)",import\.meta\.url\)/g
      ),
    ];
    expect(workerMatches.map((m) => m[1])).toContain(
      "../workers/graphLayoutWorker.js"
    );
    const workerSpecifier = "../workers/graphLayoutWorker.js";

    const resolvedFromChunk = fileURLToPath(
      new URL(workerSpecifier, pathToFileURL(pageChunkPath))
    );
    const resolvedFromFlatPage = fileURLToPath(
      new URL(
        workerSpecifier,
        pathToFileURL(path.join(distDir, "pages", "branchExplorerPage.js"))
      )
    );
    expect(resolvedFromChunk).toBe(resolvedFromFlatPage);
    expect(existsSync(resolvedFromChunk)).toBe(true);

    const urcPluginUrl = new URL(
      workerSpecifier,
      `urc-plugin://plugins/%40lore%2Fbranch-explorer/dist/chunks/${pageChunkName}`
    );
    expect(urcPluginUrl.href).toBe(
      "urc-plugin://plugins/%40lore%2Fbranch-explorer/dist/workers/graphLayoutWorker.js"
    );

    const workerSource = readFileSync(resolvedFromChunk, "utf8");
    expect(workerSource).not.toMatch(/\bimport\s*[({"'*a-zA-Z0-9_]/);
    expect(workerSource).not.toContain('from"react"');
    expect(workerSource).toContain("attachGraphLayoutWorkerHost");
  }, 30_000);
});
