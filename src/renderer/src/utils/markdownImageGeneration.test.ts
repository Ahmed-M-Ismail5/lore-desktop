// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it, vi } from "vitest";

type FsChange = (
  event: unknown,
  change: { added: string[]; modified: string[]; deleted: string[] }
) => void;

describe("getMarkdownImageGeneration", () => {
  let emit: FsChange;

  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("window", {
      api: {
        onRepositoryFsChange: (cb: FsChange) => {
          emit = cb;
        },
        onRepositoryFsOverflow: () => {},
      },
    });
  });

  it("changes descendant image URLs when only the parent directory is deleted", async () => {
    const { getMarkdownImageGeneration } = await import(
      "./markdownImageGeneration"
    );
    const before = getMarkdownImageGeneration("/repo", "docs/logo.png");
    const other = getMarkdownImageGeneration("/repo", "img/a.png");
    emit(null, { added: [], modified: [], deleted: ["/repo/docs"] });
    expect(getMarkdownImageGeneration("/repo", "docs/logo.png")).not.toBe(
      before
    );
    expect(getMarkdownImageGeneration("/repo", "img/a.png")).toBe(other);
  });

  it("matches watcher events to image lookups on Windows regardless of casing", async () => {
    vi.stubGlobal("navigator", { platform: "Win32" });
    const { getMarkdownImageGeneration } = await import(
      "./markdownImageGeneration"
    );
    const before = getMarkdownImageGeneration("C:\\Repo", "docs/logo.png");
    emit(null, {
      added: [],
      modified: ["C:\\Repo\\docs\\logo.png"],
      deleted: [],
    });
    expect(getMarkdownImageGeneration("C:\\Repo", "docs/logo.png")).not.toBe(
      before
    );
    vi.unstubAllGlobals();
  });

  it("changes image URLs on each repository activation", async () => {
    const { getMarkdownImageGeneration, markMarkdownImageRepositoryActivated } =
      await import("./markdownImageGeneration");
    const before = getMarkdownImageGeneration("/repo", "logo.png");
    markMarkdownImageRepositoryActivated("/repo");
    expect(getMarkdownImageGeneration("/repo", "logo.png")).not.toBe(before);
  });

  it("keeps image URLs on a same-repository refresh, changes them after close/reopen", async () => {
    const {
      getMarkdownImageGeneration,
      markMarkdownImageRepositoryActivated,
      markMarkdownImageRepositoryClosed,
    } = await import("./markdownImageGeneration");
    markMarkdownImageRepositoryActivated("/repo");
    const before = getMarkdownImageGeneration("/repo", "logo.png");
    markMarkdownImageRepositoryActivated("/repo");
    expect(getMarkdownImageGeneration("/repo", "logo.png")).toBe(before);
    markMarkdownImageRepositoryClosed();
    markMarkdownImageRepositoryActivated("/repo");
    expect(getMarkdownImageGeneration("/repo", "logo.png")).not.toBe(before);
  });

  it("advances the epoch when the tracked-path table is bounded", async () => {
    const { getMarkdownImageGeneration } = await import(
      "./markdownImageGeneration"
    );
    const before = getMarkdownImageGeneration("/repo", "logo.png");
    const added = Array.from({ length: 5001 }, (_, i) => `/repo/other/${i}`);
    emit(null, { added, modified: [], deleted: [] });
    expect(getMarkdownImageGeneration("/repo", "logo.png")).not.toBe(before);
  });
});
