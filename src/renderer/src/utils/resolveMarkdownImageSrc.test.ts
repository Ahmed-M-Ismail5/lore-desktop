// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, it } from "vitest";

import { resolveRepositoryImageSrc } from "./resolveMarkdownImageSrc";

const decode = (url: string | null) => {
  if (!url) return null;
  const encoded = new URL(url).pathname.slice(1);
  const binary = atob(encoded.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder().decode(
    Uint8Array.from(binary, (c) => c.charCodeAt(0))
  );
};

const resolve = (src: string, file = "README.md") =>
  decode(resolveRepositoryImageSrc(src, file, "/repo"));

describe("resolveRepositoryImageSrc", () => {
  it.each([
    ["./img.png", "README.md", "/img.png"],
    ["img.png", "README.md", "/img.png"],
    ["docs/img.png", "README.md", "/docs/img.png"],
    ["/docs/img.png", "pkg/README.md", "/docs/img.png"],
    ["img.png", "pkg/sub/README.md", "/pkg/sub/img.png"],
    ["../img.png", "pkg/sub/README.md", "/pkg/img.png"],
    ["img.png?raw=true", "README.md", "/img.png"],
    ["img.png#frag", "README.md", "/img.png"],
    ["my%20img.png", "README.md", "/my img.png"],
    ["画像.png", "README.md", "/画像.png"],
    ["img.png", "文書/README.md", "/文書/img.png"],
    ["%E7%94%BB%E5%83%8F.png", "文書/README.md", "/文書/画像.png"],
  ])("resolves %j from %j to %j", (src, file, expected) => {
    expect(resolve(src, file)).toBe(expected);
  });

  it.each([
    "//attacker/share/a.png",
    "///a.png",
    "\\\\attacker\\share\\a.png",
    "..\\a.png",
    "../a.png",
    "a/../../a.png",
    "/../a.png",
    "%2e%2e/a.png",
    "..%2fa.png",
    "%2F%2Fattacker/a.png",
    "javascript%3Aalert(1)",
    "https%3A//example.com/a.png",
    "file:///etc/passwd",
    "file://host/a.png",
    "javascript:alert(1)",
    "data:image/png;base64,AAAA",
    "https://example.com/a.png",
    "a%00.png",
    "%5C%5Cattacker%5Ca.png",
    "?a=1",
    "#frag",
    "",
    "/",
    ".",
  ])("rejects %j", (src) => {
    expect(resolveRepositoryImageSrc(src, "README.md", "/repo")).toBeNull();
  });

  it("scopes the URL to the repository", () => {
    const a = resolveRepositoryImageSrc("img.png", "README.md", "/repo/a");
    const b = resolveRepositoryImageSrc("img.png", "README.md", "/repo/b");
    expect(new URL(a!).searchParams.get("repo")).toBe("/repo/a");
    expect(a).not.toBe(b);
  });
});
