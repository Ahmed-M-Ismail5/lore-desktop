// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { lowlight } from "@renderer/utils/highlight/lowlight";
import { act, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FilesTreeMarkdownFile,
  MAX_AUTO_HIGHLIGHT_CHARS,
  MAX_MARKDOWN_PREVIEW_CHARS,
  MAX_MARKDOWN_PREVIEW_IMAGES,
} from "../FilesTreeMarkdownFile";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("FilesTreeMarkdownFile", () => {
  it("renders ordinary Markdown", () => {
    render(<FilesTreeMarkdownFile content={"# Title\n\nBody"} />);

    expect(screen.getByRole("heading", { name: "Title" })).toBeTruthy();
  });

  it("does not parse a document over the preview limit", () => {
    const huge = `# Title\n\n${"x".repeat(MAX_MARKDOWN_PREVIEW_CHARS)}`;

    render(<FilesTreeMarkdownFile content={huge} />);

    expect(screen.getByRole("status").textContent).toBe(
      "filesTree.files.markdownTooLarge"
    );
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("does not auto-detect the language of a large unlabelled block", () => {
    const highlightAuto = vi.spyOn(lowlight, "highlightAuto");
    const block = "a = 1\n".repeat(MAX_AUTO_HIGHLIGHT_CHARS / 6 + 1);

    const { container } = render(
      <FilesTreeMarkdownFile content={"```\n" + block + "```\n"} />
    );

    expect(highlightAuto).not.toHaveBeenCalled();
    expect(container.querySelector("pre code")?.textContent).toContain("a = 1");
  });

  it("does not auto-detect many small unlabelled blocks that add up past the limit", () => {
    const highlightAuto = vi.spyOn(lowlight, "highlightAuto");
    const blockCount = 25;
    const block = "```\n" + "a = 1\n".repeat(200) + "```\n\n";
    expect(block.length).toBeLessThan(MAX_AUTO_HIGHLIGHT_CHARS);
    expect(block.length * blockCount).toBeGreaterThan(MAX_AUTO_HIGHLIGHT_CHARS);

    const { container } = render(
      <FilesTreeMarkdownFile content={block.repeat(blockCount)} />
    );

    expect(highlightAuto).not.toHaveBeenCalled();
    expect(container.querySelectorAll("pre code")).toHaveLength(blockCount);
  });

  it("still highlights labelled blocks in a document past the limit", () => {
    const highlight = vi.spyOn(lowlight, "highlight");
    const filler = "x".repeat(MAX_AUTO_HIGHLIGHT_CHARS);

    render(
      <FilesTreeMarkdownFile
        content={`${filler}\n\n\`\`\`javascript\nconst a = 1;\n\`\`\`\n`}
      />
    );

    expect(highlight).toHaveBeenCalledWith("javascript", "const a = 1;");
  });

  it("still auto-detects a small unlabelled block", () => {
    const highlightAuto = vi.spyOn(lowlight, "highlightAuto");

    render(<FilesTreeMarkdownFile content={"```\nconst a = 1;\n```\n"} />);

    expect(highlightAuto).toHaveBeenCalledTimes(1);
  });
});

const renderHtml = (markdown: string) =>
  renderToStaticMarkup(<FilesTreeMarkdownFile content={markdown} />);

describe("FilesTreeMarkdownFile images", () => {
  it.each([
    "//attacker/share/a.png",
    "\\\\attacker\\share\\a.png",
    "file://attacker/share/a.png",
    "file:///C:/Users/Public/a.png",
    "./docs/a.png",
    "/docs/a.png",
    "javascript:alert(1)",
  ])("renders %j as its alt text, with no <img>", (src) => {
    const html = renderHtml(`![diagram](<${src}>)`);

    expect(html).not.toContain("<img");
    expect(html).toContain("diagram");
  });

  it("keeps an absolute https image", () => {
    const html = renderHtml("![logo](https://example.com/logo.png)");

    expect(html).toContain('src="https://example.com/logo.png"');
    expect(html).toContain('referrerPolicy="no-referrer"');
  });

  it.each(["./docs/a.png", "/docs/a.png", "docs/a.png"])(
    "loads %j through the repository protocol when the file path is known",
    (src) => {
      const { container } = render(
        <FilesTreeMarkdownFile content={`![d](${src})`} filePath="README.md" />
      );

      expect(container.querySelector("img")?.getAttribute("src")).toMatch(
        /^lore-file:\/\/image\//
      );
    }
  );

  it.each([
    "//attacker/share/a.png",
    "../a.png",
    "file:///C:/a.png",
    "javascript:alert(1)",
  ])("still renders %j as alt text when the file path is known", (src) => {
    const { container } = render(
      <FilesTreeMarkdownFile content={`![d](<${src}>)`} filePath="README.md" />
    );

    expect(container.querySelector("img")).toBeNull();
  });

  describe("image budget", () => {
    const md = (names: string[]) =>
      names.map((n) => `![d](docs/${n}.png)`).join(" ");
    const distinct = (count: number) =>
      Array.from({ length: count }, (_, i) => `i${i}`);
    const renderImages = (content: string) =>
      render(<FilesTreeMarkdownFile content={content} filePath="README.md" />);

    it("loads exactly the budget of distinct images", () => {
      const { container } = renderImages(
        md(distinct(MAX_MARKDOWN_PREVIEW_IMAGES))
      );

      expect(container.querySelectorAll("img")).toHaveLength(
        MAX_MARKDOWN_PREVIEW_IMAGES
      );
    });

    it("drops the image past the budget", () => {
      const { container } = renderImages(
        md(distinct(MAX_MARKDOWN_PREVIEW_IMAGES + 1))
      );

      expect(container.querySelectorAll("img")).toHaveLength(
        MAX_MARKDOWN_PREVIEW_IMAGES
      );
    });

    it("does not spend extra slots on duplicate URLs", () => {
      const names = [
        ...distinct(MAX_MARKDOWN_PREVIEW_IMAGES),
        ...distinct(MAX_MARKDOWN_PREVIEW_IMAGES),
      ];
      const { container } = renderImages(md(names));

      expect(container.querySelectorAll("img")).toHaveLength(names.length);
    });

    it("resets the budget when the content changes", () => {
      const { container, rerender } = renderImages(
        md(distinct(MAX_MARKDOWN_PREVIEW_IMAGES + 1))
      );
      const next = md(distinct(MAX_MARKDOWN_PREVIEW_IMAGES).reverse());

      rerender(<FilesTreeMarkdownFile content={next} filePath="README.md" />);

      expect(container.querySelectorAll("img")).toHaveLength(
        MAX_MARKDOWN_PREVIEW_IMAGES
      );
    });
  });

  it("changes the image URL when the file changes while the Markdown stays the same", () => {
    let emitChange: ((event: unknown, set: unknown) => void) | undefined;
    (window as unknown as { api: unknown }).api = {
      onRepositoryFsChange: (cb: typeof emitChange) => {
        emitChange = cb;
        return () => {};
      },
      onRepositoryFsOverflow: () => () => {},
    };
    const { container } = render(
      <FilesTreeMarkdownFile
        content="![d](docs/a.png) ![o](docs/b.png)"
        filePath="README.md"
        repositoryPath="/repo"
      />
    );
    const srcs = () =>
      Array.from(container.querySelectorAll("img")).map((img) =>
        img.getAttribute("src")
      );
    const before = srcs();

    act(() => {
      emitChange?.(
        {},
        { added: [], deleted: [], modified: ["/repo/docs/a.png"] }
      );
    });

    const after = srcs();
    expect(after[0]).not.toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    delete (window as unknown as { api?: unknown }).api;
  });
});
