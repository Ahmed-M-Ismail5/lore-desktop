// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  addScriptSrcSources,
  DEV_CSP_NONCE,
  devInlineScriptCsp,
  scriptHashSource,
} from "../vitePluginCsp";

const RENDERER_HTML = resolve(__dirname, "../../src/renderer/index.html");

function cspDirectives(html: string): Record<string, string[]> {
  const meta =
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/.exec(
      html
    );
  if (meta === null) throw new Error("no CSP meta");
  const directives: Record<string, string[]> = Object.create(null);
  for (const part of meta[1].split(";")) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) directives[name] = sources;
  }
  return directives;
}

const PAGE =
  "<html><head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'self';\n      script-src 'self' urc-plugin:;\n      style-src 'self';\" /></head></html>";

describe("renderer index.html Content-Security-Policy", () => {
  // Any new script-src source must be justified in the comment above the
  // policy and added here on purpose; 'unsafe-inline' must never return.
  it("pins script-src to self and urc-plugin:", () => {
    const directives = cspDirectives(readFileSync(RENDERER_HTML, "utf8"));
    expect(directives["script-src"]).toEqual(["'self'", "urc-plugin:"]);
    expect(directives["script-src"]).not.toContain("'unsafe-eval'");
  });

  // The Branch Explorer layout worker starts from a blob: URL, since its
  // urc-plugin: script is cross-origin with the page; Monaco needs 'self'.
  it("allows workers from self and blob: only", () => {
    const directives = cspDirectives(readFileSync(RENDERER_HTML, "utf8"));
    expect(directives["worker-src"]).toEqual(["'self'", "blob:"]);
  });

  // The packaged page is a file:// URL, where 'self' matches every local file.
  it("blocks frames", () => {
    const directives = cspDirectives(readFileSync(RENDERER_HTML, "utf8"));
    expect(directives["frame-src"]).toEqual(["'none'"]);
  });
});

describe("scriptHashSource", () => {
  it("returns the quoted base64 sha256 of the exact content", () => {
    const content = '{"imports":{"react":"./a.js"}}';
    const digest = createHash("sha256").update(content).digest("base64");
    expect(scriptHashSource(content)).toBe(`'sha256-${digest}'`);
  });
});

describe("addScriptSrcSources", () => {
  it("appends the sources to script-src only", () => {
    const directives = cspDirectives(
      addScriptSrcSources(PAGE, ["'sha256-abc='", "'nonce-x'"])
    );
    expect(directives["script-src"]).toEqual([
      "'self'",
      "urc-plugin:",
      "'sha256-abc='",
      "'nonce-x'",
    ]);
    expect(directives["default-src"]).toEqual(["'self'"]);
    expect(directives["style-src"]).toEqual(["'self'"]);
  });

  it("matches script-src as a whole directive name", () => {
    const html = PAGE.replace(
      "default-src 'self';",
      "default-src 'self'; script-src-elem 'self';"
    );
    const directives = cspDirectives(addScriptSrcSources(html, ["'x'"]));
    expect(directives["script-src-elem"]).toEqual(["'self'"]);
    expect(directives["script-src"]).toEqual(["'self'", "urc-plugin:", "'x'"]);
  });

  it("throws when the page has no CSP meta", () => {
    expect(() => addScriptSrcSources("<html></html>", ["'x'"])).toThrow(
      /no Content-Security-Policy/
    );
  });

  it("throws when the policy has no script-src", () => {
    const html = PAGE.replace(/script-src[^;]*;/, "");
    expect(() => addScriptSrcSources(html, ["'x'"])).toThrow(/no script-src/);
  });
});

describe("devInlineScriptCsp", () => {
  it("runs only on the dev server", () => {
    expect(devInlineScriptCsp().apply).toBe("serve");
  });

  it("allows Vite's own scripts by nonce, never 'unsafe-inline'", () => {
    const plugin = devInlineScriptCsp();
    const hook = plugin.transformIndexHtml as (html: string) => string;
    const config = plugin.config as () => { html: { cspNonce: string } };
    expect(config().html.cspNonce).toBe(DEV_CSP_NONCE);
    expect(cspDirectives(hook(PAGE))["script-src"]).toEqual([
      "'self'",
      "urc-plugin:",
      `'nonce-${DEV_CSP_NONCE}'`,
    ]);
  });
});
