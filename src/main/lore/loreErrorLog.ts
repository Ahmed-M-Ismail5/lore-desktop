// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";

import { isCredentialKey, REDACTED_VALUE } from "../utils/credentialKey";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";

// Context shared by every error line for a single Lore invocation.
export type LoreErrorContext = {
  commandId: string;
  // Matches the command's diagnostics record, so its log lines can be found.
  correlationId?: string;
  loreLibCall: string;
  argsSummary: string;
};

const correlationOf = (context: LoreErrorContext) =>
  context.correlationId ? ` correlationId=${context.correlationId}` : "";

const SCHEME_CHAR = /[a-z0-9+.-]/i;
const WHITESPACE = /\s/;
// file: is excluded: its third slash starts the path, so "@" there is not userinfo.
const SLASH_SKIPPING_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp"]);
const EMBEDDED_URL_IN_PATH = /:(?:\/|\\|%2f|%5c)/i;

// URL parsing also strips tab/CR/LF right before the colon. Manual trim keeps it linear.
function stripBeforeDelimiter(text: string): string {
  const parts = text.split("://");
  for (let i = 0; i < parts.length - 1; i++) {
    let n = parts[i].length;
    while (n > 0 && "\t\r\n".includes(parts[i][n - 1])) n--;
    parts[i] = parts[i].slice(0, n);
  }
  return parts.join("://");
}

// Single linear pass: locate each "://", walk back over the scheme and forward
// over the non-whitespace run. Fails closed: userinfo is dropped, and from the
// first "?" or "#" to the end of the run is dropped, whatever quotes it holds,
// since a quote inside a raw query cannot be told from a delimiter.
export function redactUrls(input: string): string {
  // URL parsing strips tab/CR/LF and, for special schemes like https, treats
  // "\" as "/" in the separator, so accept both inside "://". A one-letter
  // scheme is a Windows drive, so its backslashes are left alone.
  const text = stripBeforeDelimiter(
    input.replace(
      /:[\t\r\n]*\/[\t\r\n]*\/|(?<=[a-z][a-z0-9+.-][\t\r\n]*):[\t\r\n]*[/\\][\t\r\n]*[/\\]/gi,
      "://"
    )
  );
  let out = "";
  let copied = 0;
  let from = 0;
  // Per-line marker cache keeps the scan linear on lines with many URLs.
  let lineEnd = -1;
  let lastMark = -1;
  let lastAt = -1;
  for (;;) {
    const sep = text.indexOf("://", from);
    if (sep < 0) break;
    let start = sep;
    while (start > copied && SCHEME_CHAR.test(text[start - 1])) start--;
    while (start < sep && !/[a-z]/i.test(text[start])) start++;
    if (start === sep) {
      from = sep + 3;
      continue;
    }
    let end = sep + 3;
    while (end < text.length && !WHITESPACE.test(text[end])) end++;
    const runEnd = end;
    const rest = text.slice(sep + 3, end);
    const cut = rest.search(/[?#]/);
    if (sep + 3 > lineEnd) {
      lineEnd = sep + 3;
      lastMark = -1;
      lastAt = -1;
      while (
        lineEnd < text.length &&
        text[lineEnd] !== "\n" &&
        text[lineEnd] !== "\r"
      ) {
        const ch = text[lineEnd];
        if (ch === "?" || ch === "#") lastMark = lineEnd;
        else if (ch === "@") lastAt = lineEnd;
        lineEnd++;
      }
    }
    // A raw path/query may hold spaces, and so may userinfo (no "/" ends the
    // authority), so a later marker on the line is ambiguous: drop the line rest.
    // CR/LF inside a raw URL are stripped by URL parsing but not by the SDK, so
    // a run ending a line may continue on the next; absorb a marker-bearing line,
    // or any next line once the URL already holds a query or fragment.
    let wrapped = false;
    while (runEnd === lineEnd && lineEnd < text.length) {
      let next = lineEnd;
      while (next < text.length && (text[next] === "\n" || text[next] === "\r"))
        next++;
      let stop = next;
      let marked = false;
      while (stop < text.length && text[stop] !== "\n" && text[stop] !== "\r") {
        if ("?#@".includes(text[stop])) marked = true;
        stop++;
      }
      if (!marked && cut < 0) break;
      // A query may wrap over any number of lines; its end is unknowable.
      lineEnd = cut >= 0 ? text.length : stop;
      wrapped = true;
      break;
    }
    const userinfoSplit = !rest.includes("/") && cut < 0 && lastAt >= end;
    if (wrapped || userinfoSplit || cut >= 0 || lastMark >= end) {
      end = Math.max(end, lineEnd);
    }
    if (wrapped || userinfoSplit || rest.includes("://")) {
      // Another URL in the same run (e.g. a compact JSON list) has no
      // knowable boundary; drop the whole remainder.
      out += text.slice(copied, sep + 3) + REDACTED_VALUE;
      copied = end;
      from = end;
      continue;
    }
    const kept = cut < 0 ? rest : rest.slice(0, cut);
    const authorityEnd = kept.search(/\//);
    // URL parsing skips extra slashes for special schemes, so "https:///u:p@h"
    // has userinfo even though the authority looks empty here.
    if (
      authorityEnd === 0 &&
      kept.includes("@") &&
      SLASH_SKIPPING_SCHEMES.has(text.slice(start, sep).toLowerCase())
    ) {
      out += text.slice(copied, sep + 3) + REDACTED_VALUE;
      copied = end;
      from = end;
      continue;
    }
    const authority = authorityEnd < 0 ? kept : kept.slice(0, authorityEnd);
    const hostPart = authority.slice(authority.lastIndexOf("@") + 1);
    const clean = hostPart + (authorityEnd < 0 ? "" : kept.slice(authorityEnd));
    out += text.slice(copied, sep + 3) + clean;
    copied = end;
    from = end;
  }
  return out + text.slice(copied);
}

// Parses the whole value so a path with characters the free-text matcher stops
// at (e.g. a space) cannot leave the query behind; unparseable values are hidden.
function redactUrlField(value: string): string {
  try {
    const url = new URL(value);
    // A single-slash value parses with the intended userinfo in `pathname`.
    if (!url.hostname) return REDACTED_VALUE;
    // A URL nested in the path may carry userinfo the parser leaves in `pathname`.
    if (EMBEDDED_URL_IN_PATH.test(url.pathname)) return REDACTED_VALUE;
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch {
    return REDACTED_VALUE;
  }
}

// Cap the serialized params so a single log line never blows up, even if a
// caller passes unexpectedly large args.
export const MAX_ARGS_SUMMARY_LENGTH = 2000;

// Hot-path gate: runs for every streamed event, so it must stay cheap. Only the
// rare error tags do any work beyond a tag comparison.
export function isErrorEvent(event: LoreEvent): boolean {
  switch (event.tag) {
    case LoreEventTag.COMPLETE:
      return event.data.status !== 0;
    case LoreEventTag.LOG:
      return event.data.level === LoreLogLevel.ERROR;
    default:
      return false;
  }
}

// Serialize loreLibArgs once per invocation (memoize at the call site) and cap
// the length. Never throws — unserializable args fall back to a marker. The
// summary lands in the on-disk app log that users attach to bug reports, so
// credential values (authLoginWithToken's `token`) are redacted at any depth.
export function summarizeArgs(
  loreLibArgs: unknown,
  maxLength = MAX_ARGS_SUMMARY_LENGTH
): string {
  let serialized: string;
  try {
    serialized =
      JSON.stringify(loreLibArgs ?? {}, (key, value) => {
        if (key !== "" && isCredentialKey(key)) return REDACTED_VALUE;
        if (typeof value !== "string") return value;
        if (key === "remoteUrl") return redactUrlField(value);
        return redactUrls(value);
      }) ?? "undefined";
  } catch {
    serialized = "[unserializable]";
  }

  if (serialized.length > maxLength) {
    return `${serialized.slice(0, maxLength)}…(truncated)`;
  }
  return serialized;
}

function errorDetail(event: LoreEvent): string {
  switch (event.tag) {
    case LoreEventTag.LOG:
      return `LOG ${event.data.location}: ${redactUrls(event.data.message)}`;
    case LoreEventTag.COMPLETE:
      return `COMPLETE failed status=${event.data.status}`;
    default:
      return `tag=${event.tag}`;
  }
}

// Build the enriched log line for an intercepted error event. Only called on the
// rare error path.
export function formatLoreError(
  context: LoreErrorContext,
  event: LoreEvent
): string {
  return (
    `Lore SDK error [${context.loreLibCall}] commandId=${context.commandId}${correlationOf(context)} ` +
    `args=${context.argsSummary} | ${errorDetail(event)}`
  );
}

// The message and the stack frames are redacted apart, so the newline that
// ends a query-bearing message is not read as a URL line wrap.
function redactThrown(error: unknown): string {
  if (!(error instanceof Error)) return redactUrls(String(error));
  const stack = error.stack;
  if (typeof stack !== "string" || !stack)
    return redactUrls(String(error.message));
  const header = `${error.name}: ${error.message}`;
  const next = stack.charAt(header.length);
  if (
    !error.message ||
    !stack.startsWith(header) ||
    (next !== "" && next !== "\n")
  ) {
    return redactUrls(stack);
  }
  return redactUrls(header) + redactUrls(stack.slice(header.length));
}

// Build the log line for an abnormally terminated stream (the SDK rejecting
// rather than emitting an error event, before COMPLETE).
export function formatLoreThrow(
  context: LoreErrorContext,
  error: unknown
): string {
  const message = redactThrown(error);
  return (
    `Lore command stream terminated abnormally [${context.loreLibCall}] ` +
    `commandId=${context.commandId}${correlationOf(context)} ` +
    `args=${context.argsSummary} | ${message}`
  );
}
