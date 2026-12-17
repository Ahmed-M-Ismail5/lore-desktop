// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import {
  formatLoreError,
  formatLoreThrow,
  redactUrls,
  isErrorEvent,
  MAX_ARGS_SUMMARY_LENGTH,
  summarizeArgs,
} from "./loreErrorLog";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

const logErrorEvent = {
  tag: LoreEventTag.LOG,
  tagName: "log",
  data: {
    level: LoreLogLevel.ERROR,
    category: 0,
    timestamp: 0,
    location: "branch.rs:42",
    message: "merge aborted",
  },
} as unknown as LoreEvent;

const logInfoEvent = {
  tag: LoreEventTag.LOG,
  tagName: "log",
  data: {
    level: LoreLogLevel.INFO,
    category: 0,
    timestamp: 0,
    location: "branch.rs:10",
    message: "merging",
  },
} as unknown as LoreEvent;

const completeFailEvent = {
  tag: LoreEventTag.COMPLETE,
  tagName: "complete",
  data: { status: 1 },
} as unknown as LoreEvent;

const completeOkEvent = {
  tag: LoreEventTag.COMPLETE,
  tagName: "complete",
  data: { status: 0 },
} as unknown as LoreEvent;

const progressEvent = {
  tag: LoreEventTag.PROGRESS,
  tagName: "progress",
  data: { unused: 0 },
} as unknown as LoreEvent;

describe("isErrorEvent", () => {
  it("returns true for a LOG event at ERROR level", () => {
    expect(isErrorEvent(logErrorEvent)).toBe(true);
  });

  it("returns false for a LOG event below ERROR level", () => {
    expect(isErrorEvent(logInfoEvent)).toBe(false);
  });

  it("returns true for a COMPLETE event with non-zero status", () => {
    expect(isErrorEvent(completeFailEvent)).toBe(true);
  });

  it("returns false for a COMPLETE event with zero status", () => {
    expect(isErrorEvent(completeOkEvent)).toBe(false);
  });

  it("returns false for unrelated events", () => {
    expect(isErrorEvent(progressEvent)).toBe(false);
  });
});

describe("summarizeArgs", () => {
  it("serializes args to JSON", () => {
    expect(summarizeArgs({ branchId: "main", force: true })).toBe(
      '{"branchId":"main","force":true}'
    );
  });

  it("renders undefined args as an empty object", () => {
    expect(summarizeArgs(undefined)).toBe("{}");
  });

  it("redacts the token passed to authLoginWithToken", () => {
    const summary = summarizeArgs({
      token: "lore_live_secret",
      tokenType: "api-key",
    });
    expect(summary).toBe('{"token":"[redacted]","tokenType":"api-key"}');
    expect(summary).not.toContain("lore_live_secret");
  });

  it("redacts credential keys in any casing or separator style, at any depth", () => {
    const summary = summarizeArgs({
      accessToken: "a",
      identity_token: "b",
      "api-key": "c",
      apiKey: "d",
      nested: { clientSecret: "e", password: "f", credentials: ["g"] },
      list: [{ Authorization: "h" }],
      branchId: "main",
    });
    for (const secret of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
      expect(summary).not.toContain(`"${secret}"`);
    }
    expect(summary).toContain('"branchId":"main"');
  });

  it("keeps non-credential keys that merely contain a credential word", () => {
    expect(summarizeArgs({ tokenType: "eg1", passwordHint: "x" })).toBe(
      '{"tokenType":"eg1","passwordHint":"x"}'
    );
  });

  it("truncates oversized args and marks the cut", () => {
    const big = { blob: "x".repeat(5000) };
    const summary = summarizeArgs(big);
    expect(summary.length).toBeLessThanOrEqual(MAX_ARGS_SUMMARY_LENGTH + 16);
    expect(summary).toContain("…(truncated)");
  });

  it("survives values that cannot be JSON-serialized", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => summarizeArgs(circular)).not.toThrow();
  });
});

describe("formatLoreError", () => {
  const context = {
    commandId: "cmd-1",
    loreLibCall: "branchMerge",
    argsSummary: '{"branchId":"main"}',
  };

  it("includes command, commandId, and params", () => {
    const line = formatLoreError(context, completeFailEvent);
    expect(line).toContain("branchMerge");
    expect(line).toContain("cmd-1");
    expect(line).toContain('{"branchId":"main"}');
  });

  it("renders LOG detail with location and message", () => {
    const line = formatLoreError(context, logErrorEvent);
    expect(line).toContain("branch.rs:42");
    expect(line).toContain("merge aborted");
  });

  it("renders COMPLETE detail with the failing status", () => {
    const line = formatLoreError(context, completeFailEvent);
    expect(line).toContain("status");
    expect(line).toContain("1");
  });
});

describe("formatLoreThrow", () => {
  const context = {
    commandId: "cmd-2",
    loreLibCall: "repositoryClone",
    argsSummary: '{"url":"x"}',
  };

  it("includes command, params, and the thrown error message", () => {
    const line = formatLoreThrow(context, new Error("boom"));
    expect(line).toContain("repositoryClone");
    expect(line).toContain('{"url":"x"}');
    expect(line).toContain("boom");
  });

  it("does not throw on a non-string stack", () => {
    const err = new Error("boom https://u:pw@h.example/p?t=zzz9");
    Object.defineProperty(err, "stack", { value: { a: 1 } });
    const line = formatLoreThrow(context, err);
    expect(line).toContain("boom");
    expect(line).not.toContain("zzz9");
    expect(line).not.toContain("pw");
  });

  it("handles non-Error throwables", () => {
    const line = formatLoreThrow(context, "string failure");
    expect(line).toContain("string failure");
  });
});

describe("URL redaction", () => {
  const raw =
    "lores://alice:s3cret@host.example:8443/org/repo?token=abc123&x=1#frag";
  const clean = "lores://host.example:8443/org/repo";

  it("strips userinfo, query and fragment, keeping scheme, host, port, path", () => {
    expect(redactUrls(raw)).toBe(clean);
    expect(redactUrls("https://u:p@h.example/a/b?k=v")).toBe(
      "https://h.example/a/b"
    );
  });

  it("keeps redacting after an apostrophe in the path", () => {
    expect(redactUrls("https://h.example/o'brien/repo?token=abc123")).toBe(
      "https://h.example/o'brien/repo"
    );
    expect(
      redactUrls("failed 'https://h.example/o'b/r?token=abc123' now")
    ).toBe("failed 'https://h.example/o'b/r");
    expect(
      summarizeArgs({ remoteUrl: "https://h.example/o'b/r?token=abc123" })
    ).toBe('{"remoteUrl":"https://h.example/o\'b/r"}');
  });

  it("fails closed on a double quote inside the query", () => {
    expect(redactUrls('x https://h.example/r?a="b"&token=abc123 y')).toBe(
      "x https://h.example/r"
    );
    const line = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      new Error('bad https://h.example/r?a="b"&token=abc123')
    );
    expect(line).not.toContain("abc123");
  });

  it("drops the rest of the line after a query containing spaces", () => {
    expect(
      redactUrls("bad https://h.example/r?a=b c&token=abc123 end\nnext line")
    ).toBe("bad https://h.example/r\nnext line");
    const line = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      new Error("bad https://h.example/r?a=b c&token=abc123")
    );
    expect(line).not.toContain("abc123");
  });

  it("drops a query that follows a space in the URL path", () => {
    expect(
      redactUrls("bad https://h.example/my repo?token=abc123 end\nnext")
    ).toBe("bad https://h.example/my\nnext");
    const line = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      new Error("bad https://u:p@h.example/my repo?token=abc123")
    );
    expect(line).not.toContain("abc123");
    expect(line).not.toContain("u:p");
  });

  it("handles long URL-free strings in linear time", () => {
    const start = Date.now();
    redactUrls("a-".repeat(200000));
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("redacts a second URL in the same run without whitespace", () => {
    const line = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      new Error('urls ["https://h.example/a","https://u:s3cret@h2.example/b"]')
    );
    expect(line).not.toContain("s3cret");
  });

  it("handles repeated scheme-less separators in linear time", () => {
    const start = Date.now();
    expect(redactUrls("1://".repeat(100000))).toBe("1://".repeat(100000));
    expect(redactUrls("://".repeat(200000))).toBe("://".repeat(200000));
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("leaves URLs without secrets and plain text unchanged", () => {
    expect(redactUrls("see https://h.example/a and file:///tmp/x")).toBe(
      "see https://h.example/a and file:///tmp/x"
    );
  });

  it("summarizeArgs logs nested remote URLs without secrets", () => {
    const summary = summarizeArgs({ remoteConfig: { remoteUrl: raw } });
    expect(summary).toBe(`{"remoteConfig":{"remoteUrl":"${clean}"}}`);
    expect(summary).not.toMatch(/alice|s3cret|abc123/);
  });

  it("redacts a remoteUrl whose path embeds another URL", () => {
    const summary = summarizeArgs({
      remoteUrl:
        "lores://gateway.example/https://user:placeholder@up.example/r",
    });
    expect(summary).toBe('{"remoteUrl":"[redacted]"}');
  });

  it("keeps file:/// stack frame paths containing @", () => {
    const frame =
      "at run (file:///app/node_modules/@lore-vcs/sdk/index.js:42:7)";
    expect(redactUrls(frame)).toBe(frame);
  });

  it("leaves escaped Windows drive paths unchanged", () => {
    const lines = [
      "lock failed C:\\Users\\dev\\repo\\node_modules\\@lore-vcs\\sdk\\x.node",
      "lock failed C:\\work\\C#\\repo: denied",
      "lock failed C:\\Users\\dev",
    ];
    for (const line of lines) expect(redactUrls(line)).toBe(line);
  });

  it("redacts a hostless single-slash remoteUrl in full", () => {
    const summary = summarizeArgs({
      remoteUrl: "lores:/user:placeholder@h.example/p?token=abc123",
    });
    expect(summary).toBe('{"remoteUrl":"[redacted]"}');
  });

  it("redacts a remoteUrl whole when its path contains a space", () => {
    const summary = summarizeArgs({
      remoteConfig: {
        remoteUrl: "https://u:p@h.example/my repo/x?token=abc123#f",
      },
    });
    expect(summary).toBe(
      '{"remoteConfig":{"remoteUrl":"https://h.example/my%20repo/x"}}'
    );
    expect(summarizeArgs({ remoteUrl: "not a url?token=abc123" })).toBe(
      '{"remoteUrl":"[redacted]"}'
    );
  });

  it("error messages echoing a URL are redacted", () => {
    const context = {
      commandId: "c",
      loreLibCall: "storageOpen",
      argsSummary: "{}",
    };
    const logEvent = {
      tag: LoreEventTag.LOG,
      data: {
        level: LoreLogLevel.ERROR,
        location: "s.rs:1",
        message: `cannot open ${raw} refused`,
      },
    } as unknown as LoreEvent;
    const line = formatLoreError(context, logEvent);
    expect(line).toContain(`cannot open ${clean}`);
    expect(line).not.toContain("refused");
    expect(line).not.toMatch(/alice|s3cret|abc123/);
    const nested = formatLoreThrow(
      context,
      new Error(
        "failed https://h.example/p?next=https://x.example/a b&token=zzz9"
      )
    );
    expect(nested).not.toContain("zzz9");
    const thrown = formatLoreThrow(context, new Error(`failed ${raw}`));
    expect(thrown).toContain(clean);
    expect(thrown).not.toMatch(/alice|s3cret|abc123/);
  });

  it("fails closed on whitespace inside userinfo", () => {
    const error = new Error("bad https://alice:pa ss@h.example/r?x=1");
    error.stack = `Error: ${error.message}`;
    const line = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      error
    );
    expect(line).not.toContain("pa ");
    expect(line).not.toContain("alice");
    expect(redactUrls("see https://alice:pa ss@h.example/r")).toBe(
      "see https://[redacted]"
    );
  });

  it("fails closed on a line break inside a URL", () => {
    const query = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      Object.assign(new Error("x"), {
        stack: "bad https://h.example/r\n?token=zzz9 end",
      })
    );
    expect(query).not.toContain("zzz9");
    const userinfo = redactUrls("bad https://alice:pw\n@h.example/r");
    expect(userinfo).not.toMatch(/alice|pw/);
  });

  it("drops the continuation when a line break falls inside a query value", () => {
    const out = redactUrls("bad https://h.example/r?token=abc\ndef123 end");
    expect(out).not.toMatch(/abc|def123/);
  });

  it("drops a query value spread over several lines", () => {
    const out = redactUrls(
      "bad https://h.example/r?token=abc\ndef\nghi123 end"
    );
    expect(out).not.toMatch(/abc|def|ghi123/);
  });

  it("keeps the first stack frame after a query-bearing message", () => {
    const error = new Error("failed https://h.example/p?token=zzz9");
    error.stack = `Error: ${error.message}\n    at frame1 (file.js:1:1)`;
    const line = formatLoreThrow(
      { commandId: "c", loreLibCall: "x", argsSummary: "{}" },
      error
    );
    expect(line).toContain("https://h.example/p");
    expect(line).toContain("at frame1");
    expect(line).not.toContain("zzz9");
  });

  it("stays linear on a line with many query-free URLs", () => {
    const text = "https://h.example/a ".repeat(50000);
    const t0 = Date.now();
    expect(redactUrls(text)).toBe(text);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("redacts a URL with a tab inside the scheme delimiter", () => {
    const out = redactUrls(
      "cannot open lores:/\t/user:pw@h.example/p?token=zzz9"
    );
    expect(out).toContain("h.example/p");
    expect(out).not.toContain("pw");
    expect(out).not.toContain("zzz9");
  });

  it("redacts a URL with a tab before the scheme colon", () => {
    const out = redactUrls(
      "cannot open lores\t://user:pw@h.example/p?token=zzz9"
    );
    expect(out).toContain("h.example/p");
    expect(out).not.toContain("pw");
    expect(out).not.toContain("zzz9");
  });

  it("redacts userinfo behind an extra slash after the scheme", () => {
    const out = redactUrls(
      "cannot open https:///user:placeholder@host.example/repo"
    );
    expect(out).not.toContain("placeholder");
    expect(out).not.toContain("user:");
  });

  it("redacts https URLs with backslash or mixed separators", () => {
    for (const sep of ["\\\\", "/\\", "\\/"]) {
      const out = redactUrls(
        `cannot open https:${sep}user:placeholder@host.example/repo?token=zzz9`
      );
      expect(out).toContain("host.example/repo");
      expect(out).not.toContain("placeholder");
      expect(out).not.toContain("zzz9");
    }
  });
});
