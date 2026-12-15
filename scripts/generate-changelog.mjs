// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Generate the resources/CHANGELOG.json entry for a version from the
// conventional-commit history since the previous release.
//
// Source of truth is LORE (no git in CI/local checkouts), so commit subjects
// come from `lore revision history --oneline`. Only user-facing types (feat,
// fix) are surfaced; chore/deps/refactor/test/ci/docs/style are dropped.
//
// Range: from the branch head back to — but not including — the previous
// version's "bump version to <X>" commit. The current version's own bump
// commit (if already present) is skipped.
//
// Usage:
//   node scripts/generate-changelog.mjs                 # dry-run for package.json version
//   node scripts/generate-changelog.mjs --version 0.8.501 --dry-run
//   node scripts/generate-changelog.mjs --write         # upsert into resources/CHANGELOG.json
//   node scripts/generate-changelog.mjs --branch main --date 2026-07-22
//
// Conventional commits are parsed by a self-contained matcher: we only read
// subject lines (--oneline), so a full parser like conventional-commits-parser
// adds no value here (its body/footer/notes handling has no input to work on).

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USER_FACING_TYPES = new Set(["feat", "fix"]);
const BUMP_RE = /bump version to\s+(\S+)/i;
const CONVENTIONAL_RE = /^(\w+)(?:\(([^)]+)\))?(!)?:\s+(.+)$/;
const CHANGELOG_PATH = resolve("resources/CHANGELOG.json");

export function parseArgs(argv) {
  const args = { write: false, dryRun: false, branch: "main", limit: 400 };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--write") args.write = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--version") args.version = argv[++i];
    else if (a === "--date") args.date = argv[++i];
    else if (a === "--branch") args.branch = argv[++i];
    else if (a === "--limit") args.limit = Number(argv[++i]);
  }
  return args;
}

// One `{ rev, subject }` per commit, newest first.
export function parseOneline(text) {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^(\d+)\s+(.*)$/);
      return m ? { rev: m[1], subject: m[2] } : null;
    })
    .filter(Boolean);
}

function loreOneline(branch, limit) {
  const out = execFileSync(
    "lore",
    ["revision", "history", String(limit), "--oneline", "--branch", branch],
    { encoding: "utf8" }
  );
  return parseOneline(out);
}

// Header-only conventional-commit parse (type/scope/breaking/subject).
export function parseSubject(subject) {
  const m = subject.match(CONVENTIONAL_RE);
  if (!m) return null;
  return {
    type: m[1].toLowerCase(),
    scope: m[2] || null,
    breaking: Boolean(m[3]),
    subject: m[4],
  };
}

const TICKET = String.raw`ref\s+\d+`;
const TRAILING_TICKETS_RE = new RegExp(
  String.raw`\s*\(\s*(?:${TICKET})(?:\s*,\s*(?:${TICKET}))*\s*\)\s*$`,
  "i"
);

// Human-facing bullet: drop the type/scope prefix and any trailing ticket
// ref(s), capitalize the first letter. A commit subject can list several
// comma-separated `ref N` tickets in one trailing parenthetical; a
// parenthetical that isn't only ticket refs is left as-is.
export function humanize(subject) {
  const s = subject.replace(TRAILING_TICKETS_RE, "").trim();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Walk newest-first commits, collecting feat/fix items until the previous
// release's bump commit. The current version's own bump commit is skipped.
// Returns { version, date, features, fixes } — the legacy flat `items` field
// is only ever read, never written by this generator.
export function buildEntry(commits, version, date) {
  const features = [];
  const fixes = [];
  const seen = new Set();

  for (const { subject } of commits) {
    const bump = subject.match(BUMP_RE);
    if (bump) {
      if (bump[1] === version) continue; // current version's own bump
      break; // previous release boundary
    }
    const parsed = parseSubject(subject);
    if (!parsed || !USER_FACING_TYPES.has(parsed.type)) continue;

    const item = humanize(parsed.subject);
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    (parsed.type === "feat" ? features : fixes).push(item);
  }

  return { version, date, features, fixes };
}

// Upsert the entry at the top of the changelog array, replacing any existing
// entry for the same version.
export function upsertEntry(changelog, entry) {
  const rest = changelog.filter((e) => e.version !== entry.version);
  return [entry, ...rest];
}

function main() {
  const args = parseArgs(process.argv);
  const pkg = JSON.parse(readFileSync(resolve("package.json"), "utf8"));
  const version = args.version || pkg.version;
  const date = args.date || new Date().toISOString().slice(0, 10);

  const commits = loreOneline(args.branch, args.limit);
  const entry = buildEntry(commits, version, date);
  const total = entry.features.length + entry.fixes.length;

  if (!args.write) {
    console.log(JSON.stringify([entry], null, 2));
    console.error(
      `\n[dry-run] ${total} user-facing item(s) for ${version} ` +
        `(feat+fix since previous release). Use --write to update CHANGELOG.json.`
    );
    return;
  }

  let existing = [];
  try {
    existing = JSON.parse(readFileSync(CHANGELOG_PATH, "utf8"));
  } catch {
    existing = [];
  }
  writeFileSync(
    CHANGELOG_PATH,
    JSON.stringify(upsertEntry(existing, entry), null, 2) + "\n"
  );
  console.error(`Wrote ${total} item(s) for ${version} to ${CHANGELOG_PATH}`);
}

// Run only when invoked as the CLI, not when imported by tests.
if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main();
}
