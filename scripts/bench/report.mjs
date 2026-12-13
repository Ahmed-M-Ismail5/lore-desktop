// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Journal timing report and compare tool; usage is in scripts/bench/README.md.

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const SUPPORTED_SCHEMA_VERSIONS = [1];
const COMMAND_PHASES = [
  "queueMs",
  "ipcMs",
  "policyMs",
  "dialogMs",
  "loreMs",
  "deliveryMs",
  "handlingMs",
];
const BUCKETS = ["files", "revisions", "branches"];
const STARTUP_MARKS = ["appReady", "windowShown", "firstUsable"];
const COMPARED_STATS = ["median", "p95"];
const BUDGETABLE_STATS = ["median", "p95", "max"];
const JOURNAL_FILE = /^diagnostics-.+\.jsonl$/;

// The app caps a journal at 10 MB, so these only stop runaway or hostile input.
const DEFAULT_LIMITS = {
  maxFileBytes: 64 * 1024 * 1024,
  maxLineBytes: 1024 * 1024,
  maxKeys: 500,
};

// Journals may come from other machines and reports may be shared publicly,
// so only names shaped like identifiers or size buckets ("<1k", ">10MB") are
// kept; anything else, such as a path or an email address, becomes OTHER.
const SAFE_NAME = /^[A-Za-z0-9<>][A-Za-z0-9._:<>+-]{0,63}$/;
const OTHER = "(other)";
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/;

// Journal names, commands and channels are untrusted keys: a null prototype
// keeps names like "__proto__" or "toString" from corrupting lookups.
const dict = () => Object.create(null);

const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
const isString = (value) => typeof value === "string" && value.length > 0;
const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const round = (value) => Math.round(value * 1000) / 1000;

const REQUIRED_SHAPE = {
  command: (r) =>
    isString(r.command) &&
    isString(r.lane) &&
    isObject(r.marks) &&
    isObject(r.phases),
  operation: (r) => isString(r.operationKind) && isObject(r.marks),
  startup: (r) => isObject(r.marks) && isNumber(r.marks.processStart),
  stateSaveSummary: (r) => isNumber(r.count),
  revisionHistoryBurst: (r) => isNumber(r.count),
  metaChangeCounts: (r) => isNumber(r.received),
  journalDrop: (r) => isNumber(r.dropped),
};
const isKnownKind = (kind) => Object.hasOwn(REQUIRED_SHAPE, kind);

class UsageError extends Error {}

function sortedKeys(object) {
  return Object.keys(object).sort();
}

function sortedDict(object, mapValue = (value) => value) {
  const out = dict();
  for (const key of sortedKeys(object)) out[key] = mapValue(object[key]);
  return out;
}

function increment(counts, key, by = 1) {
  counts[key] = (counts[key] ?? 0) + by;
}

function push(lists, key, value) {
  (lists[key] ??= []).push(value);
}

// Nearest-rank percentile: the smallest sample with at least p of the samples at or below it.
export function percentile(sortedValues, p) {
  if (sortedValues.length === 0) return null;
  const rank = Math.max(1, Math.ceil(p * sortedValues.length));
  return sortedValues[rank - 1];
}

export function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    median: round(percentile(sorted, 0.5)),
    p95: round(percentile(sorted, 0.95)),
    max: round(sorted[sorted.length - 1]),
  };
}

function summarizeAll(lists) {
  return sortedDict(lists, summarize);
}

// Node's filesystem messages contain the full path, which may name the user,
// so only the file name and the error code are reported.
function onFile(file, verb, action) {
  try {
    return action();
  } catch (error) {
    if (typeof error?.code !== "string") throw error;
    throw new UsageError(`Cannot ${verb} ${basename(file)}: ${error.code}`, {
      cause: error,
    });
  }
}

function listJournalFiles(inputPath) {
  if (!onFile(inputPath, "read", () => statSync(inputPath).isDirectory())) {
    return [inputPath];
  }
  return onFile(inputPath, "read", () => readdirSync(inputPath))
    .filter((name) => JOURNAL_FILE.test(name))
    .sort()
    .map((name) => join(inputPath, name))
    .filter((file) => onFile(file, "read", () => statSync(file).isFile()));
}

// A UTF-16 code unit is at most 3 UTF-8 bytes, so most lines skip the byte count.
function isOversized(line, maxLineBytes) {
  return (
    line.length * 3 > maxLineBytes && Buffer.byteLength(line) > maxLineBytes
  );
}

export function parseJournals(inputPaths, options = {}) {
  const { maxFileBytes, maxLineBytes } = { ...DEFAULT_LIMITS, ...options };
  // A file named directly and through its directory is read once.
  const files = [
    ...new Set(inputPaths.flatMap(listJournalFiles).map((f) => resolve(f))),
  ];
  const records = [];
  const skipped = {
    blank: 0,
    malformed: 0,
    oversized: 0,
    unknownSchemaVersion: 0,
    redactedNames: 0,
  };
  for (const file of files) {
    if (onFile(file, "read", () => statSync(file).size) > maxFileBytes) {
      throw new UsageError(
        `${basename(file)} is larger than ${maxFileBytes} bytes`
      );
    }
    const lines = onFile(file, "read", () => readFileSync(file, "utf8")).split(
      /\r?\n/
    );
    // The newline that ends the last record is not a blank line.
    if (lines.at(-1) === "") lines.pop();
    for (const line of lines) {
      if (line.trim() === "") {
        skipped.blank++;
        continue;
      }
      if (isOversized(line, maxLineBytes)) {
        skipped.oversized++;
        continue;
      }
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        skipped.malformed++;
        continue;
      }
      if (!isObject(record) || !isString(record.kind)) {
        skipped.malformed++;
        continue;
      }
      if (!SUPPORTED_SCHEMA_VERSIONS.includes(record.schemaVersion)) {
        skipped.unknownSchemaVersion++;
        continue;
      }
      if (isKnownKind(record.kind) && !REQUIRED_SHAPE[record.kind](record)) {
        skipped.malformed++;
        continue;
      }
      records.push(record);
    }
  }
  // A file given directly can have any name, such as one containing an email.
  const inputs = files.map((file) => {
    const name = basename(file);
    if (SAFE_NAME.test(name)) return name;
    skipped.redactedNames++;
    return OTHER;
  });
  return { inputs, records, skipped };
}

// Returns the key a journal-derived name is grouped under in one lookup.
function makeKeyer(counters, maxKeys) {
  return (lookup, name) => {
    if (!SAFE_NAME.test(name)) {
      counters.redactedNames++;
      return OTHER;
    }
    if (name in lookup) return name;
    const distinct = Object.keys(lookup).length - (OTHER in lookup ? 1 : 0);
    if (distinct >= maxKeys) {
      counters.overKeyCap++;
      return OTHER;
    }
    return name;
  };
}

function newCommandGroup() {
  return {
    count: 0,
    cancelled: 0,
    failed: 0,
    refused: 0,
    lockWaitWarned: 0,
    phases: dict(),
    buckets: { files: dict(), revisions: dict(), branches: dict() },
  };
}

function addCommand(group, record, keyOf) {
  group.count++;
  if (record.cancelled) group.cancelled++;
  else if (isNumber(record.status) && record.status !== 0) group.failed++;
  if (record.refused) group.refused++;
  if (record.lockWaitWarned) group.lockWaitWarned++;
  for (const phase of COMMAND_PHASES) {
    const value = record.phases[phase];
    if (isNumber(value)) push(group.phases, phase, value);
  }
  const { received, completed } = record.marks;
  if (isNumber(received) && isNumber(completed)) {
    push(group.phases, "totalMs", completed - received);
  }
  for (const bucket of BUCKETS) {
    const counts = group.buckets[bucket];
    if (isString(record[bucket]))
      increment(counts, keyOf(counts, record[bucket]));
  }
}

function finishCommandGroup(group) {
  return {
    ...group,
    phases: { totalMs: null, ...summarizeAll(group.phases) },
    buckets: {
      files: sortedDict(group.buckets.files),
      revisions: sortedDict(group.buckets.revisions),
      branches: sortedDict(group.buckets.branches),
    },
  };
}

function newOperationGroup() {
  return {
    count: 0,
    outcomes: dict(),
    firstVisibleMs: [],
    firstVisibleFallbacks: 0,
    settledMs: [],
    steps: dict(),
    ipc: dict(),
    ipcFailed: dict(),
  };
}

function addOperation(group, record, keyOf) {
  group.count++;
  if (isString(record.outcome)) {
    increment(group.outcomes, keyOf(group.outcomes, record.outcome));
  }
  const { start, firstVisible, settled } = record.marks;
  if (isNumber(start) && isNumber(firstVisible)) {
    group.firstVisibleMs.push(firstVisible - start);
    if (record.firstVisibleFallback) group.firstVisibleFallbacks++;
  }
  // A superseded or cancelled operation is settled when it stops, not when its
  // work finishes, so only an "ok" one measures how long the work took.
  if (record.outcome === "ok" && isNumber(start) && isNumber(settled)) {
    group.settledMs.push(settled - start);
  }
  for (const step of Array.isArray(record.steps) ? record.steps : []) {
    if (!isObject(step) || !isNumber(step.durationMs)) continue;
    if (step.type === "step" && isString(step.name)) {
      push(group.steps, keyOf(group.steps, step.name), step.durationMs);
    } else if (step.type === "ipc" && isString(step.channel)) {
      const channel = keyOf(group.ipc, step.channel);
      push(group.ipc, channel, step.durationMs);
      if (step.ok === false) increment(group.ipcFailed, channel);
    }
  }
}

function finishOperationGroup(group) {
  const ipc = dict();
  for (const channel of sortedKeys(group.ipc)) {
    ipc[channel] = {
      ...summarize(group.ipc[channel]),
      failed: group.ipcFailed[channel] ?? 0,
    };
  }
  return {
    count: group.count,
    outcomes: sortedDict(group.outcomes),
    firstVisibleMs: group.firstVisibleMs.length
      ? summarize(group.firstVisibleMs)
      : null,
    firstVisibleFallbacks: group.firstVisibleFallbacks,
    settledMs: group.settledMs.length ? summarize(group.settledMs) : null,
    steps: summarizeAll(group.steps),
    ipc,
  };
}

function newBurstGroup() {
  return {
    runs: 0,
    count: [],
    durationMs: [],
    peakConcurrency: [],
    errors: 0,
    cancelled: 0,
    phases: dict(),
  };
}

// Main writes no command record per revisionHistory call, only one burst record
// per batch with its own per-phase p50 and p95, so those are what can be
// summarised. Phase names come from COMMAND_PHASES, never from the record.
// Untrusted values: counts must be non-negative safe integers and times
// non-negative, and running totals stay safe integers instead of overflowing.
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isDuration = (value) => isNumber(value) && value >= 0;
const addCount = (total, value) =>
  isCount(value) ? Math.min(Number.MAX_SAFE_INTEGER, total + value) : total;

function addBurst(group, record) {
  group.runs++;
  if (isCount(record.count)) group.count.push(record.count);
  if (isDuration(record.durationMs)) group.durationMs.push(record.durationMs);
  if (isCount(record.peakConcurrency)) {
    group.peakConcurrency.push(record.peakConcurrency);
  }
  group.errors = addCount(group.errors, record.errors);
  group.cancelled = addCount(group.cancelled, record.cancelled);
  const phases = isObject(record.phases) ? record.phases : {};
  for (const phase of COMMAND_PHASES) {
    const stats = phases[phase];
    if (!isObject(stats)) continue;
    for (const stat of ["p50", "p95"]) {
      if (isDuration(stats[stat])) {
        push(group.phases, `${phase}.${stat}`, stats[stat]);
      }
    }
  }
}

function finishBurstGroup(group) {
  const orNull = (values) => (values.length ? summarize(values) : null);
  return {
    runs: group.runs,
    errors: group.errors,
    cancelled: group.cancelled,
    count: orNull(group.count),
    durationMs: orNull(group.durationMs),
    peakConcurrency: orNull(group.peakConcurrency),
    phases: summarizeAll(group.phases),
  };
}

// Only the documented fields are copied, and names are checked, so nothing
// unexpected in a journal line (such as a path) reaches the report.
function pickStateSave(record, safeName) {
  const out = {
    timestamp: ISO_TIMESTAMP.test(record.timestamp) ? record.timestamp : null,
    count: record.count,
    sizeBucket: isString(record.sizeBucket)
      ? safeName(record.sizeBucket)
      : null,
    reason: isString(record.reason) ? safeName(record.reason) : null,
  };
  for (const field of ["sendMs", "stringifyMs", "writeMs"]) {
    const stats = record[field];
    if (isObject(stats)) {
      out[field] = dict();
      for (const stat of ["p50", "p95", "max"]) {
        out[field][stat] = isNumber(stats[stat]) ? stats[stat] : null;
      }
    }
  }
  return out;
}

export function buildReport(parsed, options = {}) {
  const { label = null, generatedAt } = options;
  const { maxKeys } = { ...DEFAULT_LIMITS, ...options };
  const counters = {
    redactedNames: parsed.skipped.redactedNames ?? 0,
    overKeyCap: 0,
  };
  const keyOf = makeKeyer(counters, maxKeys);
  // State saves are a list, not a grouping, so only the name check applies.
  const safeName = (name) => keyOf(dict(), name);
  const kinds = dict();
  const byCommand = dict();
  const byLane = dict();
  const operations = dict();
  const startupMarks = dict();
  const stateSaves = [];
  const bursts = newBurstGroup();
  let startupRuns = 0;
  let journalDropped = 0;

  for (const record of parsed.records) {
    increment(kinds, keyOf(kinds, record.kind));
    switch (record.kind) {
      case "command": {
        const name = keyOf(byCommand, record.command);
        addCommand((byCommand[name] ??= newCommandGroup()), record, keyOf);
        const lane = keyOf(byLane, record.lane);
        addCommand((byLane[lane] ??= newCommandGroup()), record, keyOf);
        break;
      }
      case "operation": {
        const kind = keyOf(operations, record.operationKind);
        addOperation((operations[kind] ??= newOperationGroup()), record, keyOf);
        break;
      }
      case "startup": {
        const { marks } = record;
        startupRuns++;
        for (const mark of STARTUP_MARKS) {
          if (isNumber(marks[mark])) {
            push(startupMarks, `${mark}Ms`, marks[mark] - marks.processStart);
          }
        }
        break;
      }
      case "stateSaveSummary":
        stateSaves.push(pickStateSave(record, safeName));
        break;
      case "revisionHistoryBurst":
        addBurst(bursts, record);
        break;
      case "journalDrop":
        journalDropped += record.dropped;
        break;
    }
  }

  const unknownKinds = dict();
  for (const kind of sortedKeys(kinds)) {
    if (!isKnownKind(kind)) unknownKinds[kind] = kinds[kind];
  }

  return {
    label,
    generatedAt: generatedAt ?? new Date().toISOString(),
    inputs: parsed.inputs,
    skipped: { ...parsed.skipped, ...counters },
    kinds: sortedDict(kinds),
    unknownKinds,
    journalDropped,
    commands: {
      byCommand: sortedDict(byCommand, finishCommandGroup),
      byLane: sortedDict(byLane, finishCommandGroup),
    },
    operations: sortedDict(operations, finishOperationGroup),
    startup: { runs: startupRuns, marks: summarizeAll(startupMarks) },
    revisionHistoryBursts: finishBurstGroup(bursts),
    stateSaves,
  };
}

// Flattens a report into "<scope>:<name>:<metric>:<stat>" keys, the same
// format budgets use. Names from the journal are URI-encoded so a ":" in one
// (such as the channel "lore:invoke") cannot shift the other parts.
export function flattenReport(report) {
  const flat = dict();
  const enc = encodeURIComponent;
  const addStats = (prefix, stats) => {
    if (!isObject(stats)) return;
    for (const stat of BUDGETABLE_STATS) {
      if (isNumber(stats[stat])) flat[`${prefix}:${stat}`] = stats[stat];
    }
  };
  for (const [scope, groups] of [
    ["command", report.commands.byCommand],
    ["lane", report.commands.byLane],
  ]) {
    for (const name of Object.keys(groups)) {
      const { phases } = groups[name];
      for (const phase of Object.keys(phases)) {
        addStats(`${scope}:${enc(name)}:${enc(phase)}`, phases[phase]);
      }
    }
  }
  for (const kind of Object.keys(report.operations)) {
    const group = report.operations[kind];
    const prefix = `operation:${enc(kind)}`;
    addStats(`${prefix}:firstVisibleMs`, group.firstVisibleMs);
    addStats(`${prefix}:settledMs`, group.settledMs);
    for (const step of Object.keys(group.steps)) {
      addStats(`${prefix}:step.${enc(step)}`, group.steps[step]);
    }
    for (const channel of Object.keys(group.ipc)) {
      addStats(`${prefix}:ipc.${enc(channel)}`, group.ipc[channel]);
    }
  }
  const startupMarks = report.startup.marks;
  for (const mark of Object.keys(startupMarks)) {
    addStats(`startup:${enc(mark)}`, startupMarks[mark]);
  }
  const bursts = report.revisionHistoryBursts;
  if (bursts) {
    const prefix = "burst:revisionHistory";
    for (const metric of ["count", "durationMs", "peakConcurrency"]) {
      addStats(`${prefix}:${metric}`, bursts[metric]);
    }
    for (const metric of Object.keys(bursts.phases)) {
      addStats(`${prefix}:${enc(metric)}`, bursts.phases[metric]);
    }
  }
  return flat;
}

const isDictOf = (value, isEntry) =>
  isObject(value) && Object.values(value).every(isEntry);
const isSummary = (value) =>
  isObject(value) &&
  ["count", "median", "p95", "max"].every((stat) => isNumber(value[stat]));
const isSummaryOrNull = (value) => value === null || isSummary(value);
const COMMAND_COUNTS = [
  "count",
  "cancelled",
  "failed",
  "refused",
  "lockWaitWarned",
];

// The shape buildReport emits; a report from elsewhere may not have it, and a
// stat that is silently dropped could hide a regression.
function isReportShape(report) {
  return (
    isObject(report) &&
    isObject(report.commands) &&
    ["byCommand", "byLane"].every((scope) =>
      isDictOf(
        report.commands[scope],
        (group) =>
          isObject(group) &&
          COMMAND_COUNTS.every((field) => isNumber(group[field])) &&
          isDictOf(group.phases, isSummaryOrNull)
      )
    ) &&
    isDictOf(
      report.operations,
      (group) =>
        isObject(group) &&
        isNumber(group.count) &&
        isNumber(group.firstVisibleFallbacks) &&
        isDictOf(group.outcomes, isNumber) &&
        isSummaryOrNull(group.firstVisibleMs) &&
        isSummaryOrNull(group.settledMs) &&
        isDictOf(group.steps, isSummary) &&
        isDictOf(group.ipc, (ipc) => isSummary(ipc) && isNumber(ipc.failed))
    ) &&
    isObject(report.startup) &&
    isNumber(report.startup.runs) &&
    isDictOf(report.startup.marks, isSummary) &&
    // Absent in reports made before bursts were summarised.
    (report.revisionHistoryBursts === undefined ||
      isBurstGroup(report.revisionHistoryBursts))
  );
}

function isBurstGroup(group) {
  return (
    isObject(group) &&
    ["runs", "errors", "cancelled"].every((field) => isNumber(group[field])) &&
    ["count", "durationMs", "peakConcurrency"].every((field) =>
      isSummaryOrNull(group[field])
    ) &&
    isDictOf(group.phases, isSummary)
  );
}

export function compareReports(
  current,
  baseline,
  { budgets = {}, tolerance = 0.2, minDeltaMs = 50 } = {}
) {
  const currentFlat = flattenReport(current);
  const baselineFlat = flattenReport(baseline);
  const isCompared = (key) => COMPARED_STATS.some((s) => key.endsWith(`:${s}`));
  const deltas = [];
  const regressions = [];
  const onlyInCurrent = [];
  const onlyInBaseline = [];

  const keys = new Set([
    ...Object.keys(currentFlat),
    ...Object.keys(baselineFlat),
  ]);
  for (const key of [...keys].sort()) {
    if (!isCompared(key)) continue;
    const now = currentFlat[key];
    const before = baselineFlat[key];
    if (now === undefined) {
      onlyInBaseline.push(key);
      continue;
    }
    if (before === undefined) {
      onlyInCurrent.push(key);
      continue;
    }
    const deltaMs = round(now - before);
    const relative =
      before === 0 ? (deltaMs > 0 ? Infinity : 0) : round(deltaMs / before);
    deltas.push({ key, baseline: before, current: now, deltaMs, relative });
    if (relative > tolerance && deltaMs > minDeltaMs) {
      regressions.push({
        key,
        reason: "baseline",
        baseline: before,
        current: now,
        deltaMs,
        relative,
      });
    }
  }

  for (const key of sortedKeys(budgets)) {
    const limit = budgets[key];
    const now = currentFlat[key];
    // A budgeted key with no value means the run did not measure it (a crashed
    // scenario, a renamed command), which must not pass as "no regressions".
    if (now === undefined) {
      regressions.push({ key, reason: "missing", budget: limit });
    } else if (now > limit) {
      regressions.push({
        key,
        reason: "budget",
        budget: limit,
        current: now,
        deltaMs: round(now - limit),
      });
    }
  }

  return {
    current: current.label ?? null,
    baseline: baseline.label ?? null,
    tolerance,
    minDeltaMs,
    deltas,
    regressions,
    onlyInCurrent,
    onlyInBaseline,
  };
}

// Every dynamic value in the Markdown goes through this, so a name from a
// journal or a report cannot add links, HTML, table columns or lines.
export function markdownText(value) {
  return String(value)
    .replace(/[\p{Cc}\u2028\u2029]/gu, " ")
    .replace(/[\\|[\]<>&`]/g, "\\$&");
}

const ms = (value) => (isNumber(value) ? String(value) : "–");

function table(headers, rows) {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(markdownText).join(" | ")} |`),
  ].join("\n");
}

function statsRows(entries) {
  return entries.map(([name, s]) => [
    name,
    s.count,
    ms(s.median),
    ms(s.p95),
    ms(s.max),
  ]);
}

const STATS_HEADERS = ["count", "median ms", "p95 ms", "max ms"];

function renderCommandGroups(title, groups) {
  const names = Object.keys(groups);
  if (names.length === 0) return [];
  const out = [`## ${title}`, ""];
  out.push(
    table(
      ["name", "count", "cancelled", "failed", "refused", "lock wait warned"],
      names.map((name) => {
        const g = groups[name];
        return [
          name,
          g.count,
          g.cancelled,
          g.failed,
          g.refused,
          g.lockWaitWarned,
        ];
      })
    ),
    ""
  );
  const rows = [];
  for (const name of names) {
    for (const [phase, stats] of Object.entries(groups[name].phases)) {
      if (stats) rows.push([name, ...statsRows([[phase, stats]])[0]]);
    }
  }
  if (rows.length)
    out.push(table(["name", "phase", ...STATS_HEADERS], rows), "");
  return out;
}

export function renderMarkdown(report) {
  const out = [
    `# Benchmark report${report.label ? `: ${markdownText(report.label)}` : ""}`,
    "",
  ];
  out.push(`Generated ${markdownText(report.generatedAt)}.`, "");
  out.push(`Inputs: ${markdownText(report.inputs.join(", ") || "none")}.`, "");
  const skipped = Object.entries(report.skipped)
    .map(([reason, count]) => `${reason} ${count}`)
    .join(", ");
  out.push(`Skipped: ${markdownText(skipped)}.`, "");
  if (report.journalDropped) {
    out.push(
      `Records the app dropped: ${markdownText(report.journalDropped)}.`,
      ""
    );
  }
  out.push("## Records by kind", "");
  out.push(
    table(
      ["kind", "count", "known"],
      Object.entries(report.kinds).map(([kind, count]) => [
        kind,
        count,
        kind in report.unknownKinds ? "no" : "yes",
      ])
    ),
    ""
  );
  out.push(...renderCommandGroups("Commands", report.commands.byCommand));
  out.push(...renderCommandGroups("Lanes", report.commands.byLane));

  const kinds = Object.keys(report.operations);
  if (kinds.length) {
    out.push("## Operations", "");
    out.push(
      table(
        ["kind", "count", "outcomes", "first visible fallbacks"],
        kinds.map((kind) => {
          const op = report.operations[kind];
          const outcomes = Object.entries(op.outcomes)
            .map(([outcome, count]) => `${outcome} ${count}`)
            .join(", ");
          return [kind, op.count, outcomes || "–", op.firstVisibleFallbacks];
        })
      ),
      ""
    );
    const rows = [];
    for (const kind of kinds) {
      const op = report.operations[kind];
      const metrics = [
        ["firstVisibleMs", op.firstVisibleMs],
        ["settledMs", op.settledMs],
        ...Object.entries(op.steps).map(([n, s]) => [`step ${n}`, s]),
        ...Object.entries(op.ipc).map(([c, s]) => [`ipc ${c}`, s]),
      ].filter(([, stats]) => stats);
      for (const row of statsRows(metrics)) rows.push([kind, ...row]);
    }
    if (rows.length) {
      out.push(table(["kind", "metric", ...STATS_HEADERS], rows), "");
    }
  }

  const startupMarks = Object.entries(report.startup.marks);
  if (startupMarks.length) {
    out.push(
      "## Startup",
      "",
      `Runs: ${markdownText(report.startup.runs)}.`,
      ""
    );
    out.push(
      table(
        ["mark from process start", ...STATS_HEADERS],
        statsRows(startupMarks)
      ),
      ""
    );
  }

  const bursts = report.revisionHistoryBursts;
  if (bursts?.runs) {
    out.push(
      "## Revision history bursts",
      "",
      `Bursts: ${markdownText(bursts.runs)}; errors ${markdownText(bursts.errors)}; cancelled ${markdownText(bursts.cancelled)}.`,
      ""
    );
    const metrics = [
      ["calls per burst", bursts.count],
      ["durationMs", bursts.durationMs],
      ["peak concurrency", bursts.peakConcurrency],
      ...Object.entries(bursts.phases),
    ].filter(([, stats]) => stats);
    out.push(table(["metric", ...STATS_HEADERS], statsRows(metrics)), "");
  }

  if (report.stateSaves.length) {
    out.push("## State saves", "");
    const p95 = (stats) => (stats ? ms(stats.p95) : "–");
    out.push(
      table(
        [
          "reason",
          "count",
          "size",
          "send p95 ms",
          "stringify p95 ms",
          "write p95 ms",
        ],
        report.stateSaves.map((s) => [
          s.reason ?? "–",
          s.count ?? "–",
          s.sizeBucket ?? "–",
          p95(s.sendMs),
          p95(s.stringifyMs),
          p95(s.writeMs),
        ])
      ),
      ""
    );
  }
  return out.join("\n");
}

const percent = (relative) =>
  relative === Infinity ? "new" : `${round(relative * 100)}%`;

export function renderCompareMarkdown(comparison) {
  const current = markdownText(comparison.current ?? "current");
  const baseline = markdownText(comparison.baseline ?? "baseline");
  const tolerance = markdownText(percent(comparison.tolerance));
  const minDeltaMs = markdownText(comparison.minDeltaMs);
  const out = [
    `# Benchmark comparison: ${current} vs ${baseline}`,
    "",
    `A key regresses when it is over its budget, has a budget but is missing from the current report, or is slower than the baseline by more than ${tolerance} and more than ${minDeltaMs} ms.`,
    "",
  ];
  if (comparison.regressions.length === 0) {
    out.push("No regressions.", "");
  } else {
    out.push(
      `## Regressions (${markdownText(comparison.regressions.length)})`,
      ""
    );
    out.push(
      table(
        [
          "key",
          "reason",
          "limit or baseline ms",
          "current ms",
          "delta ms",
          "delta %",
        ],
        comparison.regressions.map((r) => [
          r.key,
          r.reason,
          ms(r.reason === "baseline" ? r.baseline : r.budget),
          ms(r.current),
          ms(r.deltaMs),
          r.reason === "baseline" ? percent(r.relative) : "–",
        ])
      ),
      ""
    );
  }
  if (comparison.deltas.length) {
    out.push("## All compared keys", "");
    out.push(
      table(
        ["key", "baseline ms", "current ms", "delta ms", "delta %"],
        comparison.deltas.map((d) => [
          d.key,
          ms(d.baseline),
          ms(d.current),
          ms(d.deltaMs),
          percent(d.relative),
        ])
      ),
      ""
    );
  }
  for (const [title, keys] of [
    ["Only in the current report", comparison.onlyInCurrent],
    ["Only in the baseline report", comparison.onlyInBaseline],
  ]) {
    if (keys.length) {
      out.push(
        `## ${title}`,
        "",
        ...keys.map((k) => `- ${markdownText(k)}`),
        ""
      );
    }
  }
  return out.join("\n");
}

function readJson(file, what) {
  const text = onFile(file, "read", () => readFileSync(file, "utf8"));
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(
      `Cannot parse ${what} ${basename(file)}: ${error.message}`
    );
  }
}

function readReport(file, what) {
  const report = readJson(file, what);
  if (!isReportShape(report)) {
    throw new UsageError(
      `The ${what} ${basename(file)} is not a benchmark report`
    );
  }
  return report;
}

function parseNumberFlag(value, name, fallback) {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (value.trim() === "" || !Number.isFinite(parsed) || parsed < 0) {
    throw new UsageError(`--${name} must be a non-negative number`);
  }
  return parsed;
}

function readBudgets(file) {
  const budgets = readJson(file, "budgets");
  if (!isObject(budgets)) {
    throw new UsageError(
      "Budgets must be a JSON object of key to milliseconds"
    );
  }
  const out = dict();
  for (const [key, limit] of Object.entries(budgets)) {
    if (!isNumber(limit)) {
      throw new UsageError(`Budget ${markdownText(key)} is not a number`);
    }
    out[key] = limit;
  }
  return out;
}

function writeOutput(file, text) {
  onFile(file, "write", () => writeFileSync(file, text));
}

// parseArgs rejects unknown flags and dash-led values with a plain Error;
// those are usage errors, so they print without a stack even under BENCH_DEBUG.
function parseCli(config) {
  try {
    return parseArgs(config);
  } catch (error) {
    throw new UsageError(error.message);
  }
}

function runCompare(args, stdout) {
  const { values, positionals } = parseCli({
    args,
    allowPositionals: true,
    options: {
      baseline: { type: "string" },
      budgets: { type: "string" },
      tolerance: { type: "string" },
      "min-delta-ms": { type: "string" },
      md: { type: "string" },
    },
  });
  if (positionals.length !== 1 || !values.baseline) {
    throw new UsageError(
      "compare needs <current.json> and --baseline <baseline.json>"
    );
  }
  const options = {
    tolerance: parseNumberFlag(values.tolerance, "tolerance", 0.2),
    minDeltaMs: parseNumberFlag(values["min-delta-ms"], "min-delta-ms", 50),
    budgets: values.budgets ? readBudgets(values.budgets) : {},
  };
  const comparison = compareReports(
    readReport(positionals[0], "report"),
    readReport(values.baseline, "baseline"),
    options
  );
  const markdown = renderCompareMarkdown(comparison);
  if (values.md) writeOutput(values.md, markdown);
  stdout.write(markdown);
  return comparison.regressions.length > 0 ? 1 : 0;
}

function runReport(args, stdout) {
  const { values, positionals } = parseCli({
    args,
    allowPositionals: true,
    options: {
      label: { type: "string" },
      out: { type: "string" },
      md: { type: "string" },
    },
  });
  if (positionals.length === 0) {
    throw new UsageError("Give at least one journal file or directory");
  }
  // The label goes into a report that may be shared, so it follows the same
  // rule as journal names; it is refused, not rewritten, since a person typed it.
  if (values.label !== undefined && !SAFE_NAME.test(values.label)) {
    throw new UsageError(
      "--label must be 1 to 64 characters of letters, digits and . _ : < > + -, starting with a letter, a digit, < or >"
    );
  }
  const report = buildReport(parseJournals(positionals), {
    label: values.label ?? null,
  });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out) writeOutput(values.out, json);
  else stdout.write(json);
  if (values.md) writeOutput(values.md, renderMarkdown(report));
  return 0;
}

export function main(
  argv,
  { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}
) {
  try {
    return argv[0] === "compare"
      ? runCompare(argv.slice(1), stdout)
      : runReport(argv, stdout);
  } catch (error) {
    const showStack = !(error instanceof UsageError) && env.BENCH_DEBUG === "1";
    stderr.write(`${showStack ? error.stack : (error?.message ?? error)}\n`);
    return 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
