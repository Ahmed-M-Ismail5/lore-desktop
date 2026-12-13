// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildReport,
  compareReports,
  flattenReport,
  markdownText,
  parseJournals,
  percentile,
  renderCompareMarkdown,
  renderMarkdown,
  summarize,
} from "../bench/report.mjs";

const SCRIPT = path.resolve(__dirname, "../bench/report.mjs");
const T0 = 1_700_000_000_000;

function command(
  name: string,
  lane: string,
  phases: Record<string, number>,
  extra: Record<string, unknown> = {}
) {
  return {
    kind: "command",
    schemaVersion: 1,
    timestamp: "2026-12-01T00:00:00.000Z",
    command: name,
    lane,
    marks: { received: T0, completed: T0 + (phases.loreMs ?? 0) + 10 },
    phases,
    writePhases: [],
    files: "<1k",
    revisions: "<1k",
    branches: "<10",
    status: 0,
    cancelled: false,
    ...extra,
  };
}

function operation(
  kind: string,
  firstVisible: number | undefined,
  settled: number | undefined,
  extra: Record<string, unknown> = {}
) {
  return {
    kind: "operation",
    schemaVersion: 1,
    timestamp: "2026-12-01T00:00:00.000Z",
    operationKind: kind,
    trigger: "user",
    marks: {
      start: T0,
      ...(firstVisible === undefined
        ? {}
        : { firstVisible: T0 + firstVisible }),
      ...(settled === undefined ? {} : { settled: T0 + settled }),
    },
    outcome: "ok",
    steps: [],
    ...extra,
  };
}

function burst(extra: Record<string, unknown> = {}) {
  return {
    kind: "revisionHistoryBurst",
    schemaVersion: 1,
    timestamp: "2026-12-01T00:00:00.000Z",
    count: 40,
    peakConcurrency: 6,
    durationMs: 2000,
    phases: {
      queueMs: { p50: 5, p95: 20, max: 30 },
      loreMs: { p50: 50, p95: 300, max: 400 },
    },
    files: "<1k",
    revisions: "<1k",
    branches: ">1k",
    errors: 1,
    cancelled: 2,
    ...extra,
  };
}

const lines = (records: unknown[]) =>
  records
    .map((r) => (typeof r === "string" ? r : JSON.stringify(r)))
    .join("\n") + "\n";

describe("bench report", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "bench-report-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function journal(name: string, records: unknown[]): string {
    const file = path.join(dir, name);
    writeFileSync(file, lines(records));
    return file;
  }

  function reportOf(records: unknown[]) {
    return buildReport(
      parseJournals([journal("diagnostics-1.jsonl", records)]),
      {
        label: "test",
        generatedAt: "2026-12-01T00:00:00.000Z",
      }
    );
  }

  it("bench: nearest-rank percentiles on a known series", () => {
    const series = Array.from({ length: 20 }, (_, i) => i + 1);
    expect(percentile(series, 0.5)).toBe(10);
    expect(percentile(series, 0.95)).toBe(19);
    expect(percentile([7], 0.95)).toBe(7);
    expect(percentile([], 0.5)).toBeNull();
    expect(summarize([5, 1, 3, 2, 4])).toEqual({
      count: 5,
      median: 3,
      p95: 5,
      max: 5,
    });
  });

  it("bench: groups commands by name and lane with counts and phase stats", () => {
    const report = reportOf([
      command("branchList", "shared-worker", { queueMs: 1, loreMs: 100 }),
      command("branchList", "shared-worker", { queueMs: 3, loreMs: 300 }),
      command(
        "branchList",
        "in-process",
        { loreMs: 200 },
        { cancelled: true, status: 1 }
      ),
      command(
        "status",
        "in-process",
        { loreMs: 50 },
        { status: 2, refused: true }
      ),
      command(
        "status",
        "in-process",
        { loreMs: 60 },
        {
          lockWaitWarned: { atMs: 5000, lockKind: "repository" },
        }
      ),
    ]);
    const branchList = report.commands.byCommand.branchList;
    expect(branchList).toMatchObject({ count: 3, cancelled: 1, failed: 0 });
    expect(branchList.phases.loreMs).toEqual({
      count: 3,
      median: 200,
      p95: 300,
      max: 300,
    });
    expect(branchList.phases.queueMs.count).toBe(2);
    expect(branchList.buckets.files).toEqual({ "<1k": 3 });
    expect(report.commands.byCommand.status).toMatchObject({
      count: 2,
      failed: 1,
      refused: 1,
      lockWaitWarned: 1,
    });
    expect(report.commands.byLane["in-process"].count).toBe(3);
    expect(report.commands.byLane["shared-worker"].count).toBe(2);
  });

  it("bench: derives totalMs from received and completed only when both are set", () => {
    const report = reportOf([
      command("log", "in-process", { loreMs: 40 }),
      {
        ...command("log", "in-process", { loreMs: 40 }),
        marks: { received: T0 },
      },
    ]);
    expect(report.commands.byCommand.log.phases.totalMs).toEqual({
      count: 1,
      median: 50,
      p95: 50,
      max: 50,
    });
  });

  it("bench: summarises operations, derived marks, fallbacks, steps and ipc", () => {
    const report = reportOf([
      operation("selectFile", 100, 400, {
        steps: [
          { type: "step", name: "render", durationMs: 30, startOffsetMs: 0 },
          {
            type: "ipc",
            channel: "lore:invoke",
            durationMs: 80,
            startOffsetMs: 0,
            ok: true,
          },
        ],
      }),
      operation("selectFile", 200, undefined, {
        firstVisibleFallback: true,
        outcome: "superseded",
        steps: [
          {
            type: "ipc",
            channel: "lore:invoke",
            durationMs: 120,
            startOffsetMs: 0,
            ok: false,
          },
        ],
      }),
      operation("selectFile", undefined, undefined, { outcome: "failed" }),
    ]);
    const op = report.operations.selectFile;
    expect(op.count).toBe(3);
    expect(op.outcomes).toEqual({
      failed: 1,
      ok: 1,
      superseded: 1,
    });
    expect(op.firstVisibleMs).toEqual({
      count: 2,
      median: 100,
      p95: 200,
      max: 200,
    });
    expect(op.firstVisibleFallbacks).toBe(1);
    expect(op.settledMs).toEqual({ count: 1, median: 400, p95: 400, max: 400 });
    expect(op.steps.render.count).toBe(1);
    expect(op.ipc["lore:invoke"]).toEqual({
      count: 2,
      median: 80,
      p95: 120,
      max: 120,
      failed: 1,
    });
  });

  it("bench: settledMs counts only operations that ended ok", () => {
    const report = reportOf([
      ...Array.from({ length: 10 }, () => operation("selectFile", 100, 400)),
      ...Array.from({ length: 10 }, () =>
        operation("selectFile", undefined, 20, { outcome: "superseded" })
      ),
      operation("selectFile", undefined, 5, { outcome: "cancelled" }),
    ]);
    const op = report.operations.selectFile;
    expect(op.count).toBe(21);
    expect(op.settledMs).toEqual({
      count: 10,
      median: 400,
      p95: 400,
      max: 400,
    });
  });

  it("bench: summarises revisionHistory bursts with their count, duration and per-phase p50 and p95", () => {
    const report = reportOf([
      burst(),
      burst({
        count: 10,
        durationMs: 500,
        peakConcurrency: 2,
        errors: 0,
        cancelled: 0,
        phases: {
          loreMs: { p50: 30, p95: 100, max: 120 },
          ["__proto__"]: { p50: 1, p95: 1 },
          notAPhase: { p50: 1, p95: 1 },
        },
      }),
    ]);
    const bursts = report.revisionHistoryBursts;
    expect(bursts.runs).toBe(2);
    expect(bursts.errors).toBe(1);
    expect(bursts.cancelled).toBe(2);
    expect(bursts.count).toEqual({ count: 2, median: 10, p95: 40, max: 40 });
    expect(bursts.durationMs).toEqual({
      count: 2,
      median: 500,
      p95: 2000,
      max: 2000,
    });
    expect(bursts.peakConcurrency).toEqual({
      count: 2,
      median: 2,
      p95: 6,
      max: 6,
    });
    expect(Object.keys(bursts.phases)).toEqual([
      "loreMs.p50",
      "loreMs.p95",
      "queueMs.p50",
      "queueMs.p95",
    ]);
    expect(bursts.phases["loreMs.p95"]).toEqual({
      count: 2,
      median: 100,
      p95: 300,
      max: 300,
    });
    const flat = flattenReport(report);
    expect(flat["burst:revisionHistory:durationMs:p95"]).toBe(2000);
    expect(flat["burst:revisionHistory:loreMs.p95:p95"]).toBe(300);
    expect(flat["burst:revisionHistory:count:median"]).toBe(10);
    expect(flat["burst:revisionHistory:peakConcurrency:p95"]).toBe(6);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("## Revision history bursts");
    expect(markdown).toContain("| loreMs.p95 | 2 | 100 | 300 | 300 |");
  });

  it("bench: ignores burst values outside their range and keeps totals finite", () => {
    const report = reportOf([
      burst({
        count: -3,
        durationMs: -1,
        peakConcurrency: 2.5,
        errors: Number.MAX_SAFE_INTEGER,
        cancelled: -4,
        phases: { loreMs: { p50: -5, p95: 1e300 } },
      }),
      burst({
        count: 1.5,
        durationMs: 100,
        peakConcurrency: 1e300,
        errors: Number.MAX_SAFE_INTEGER,
        cancelled: 3,
        phases: {},
      }),
    ]);
    const bursts = report.revisionHistoryBursts;
    expect(bursts.runs).toBe(2);
    expect(bursts.count).toBeNull();
    expect(bursts.peakConcurrency).toBeNull();
    expect(bursts.durationMs).toEqual({
      count: 1,
      median: 100,
      p95: 100,
      max: 100,
    });
    expect(bursts.errors).toBe(Number.MAX_SAFE_INTEGER);
    expect(bursts.cancelled).toBe(3);
    expect(Object.keys(bursts.phases)).toEqual(["loreMs.p95"]);
  });

  it("bench: a report without bursts has an empty burst summary and no burst keys", () => {
    const report = reportOf([command("status", "in-process", { loreMs: 1 })]);
    expect(report.revisionHistoryBursts).toEqual({
      runs: 0,
      errors: 0,
      cancelled: 0,
      count: null,
      durationMs: null,
      peakConcurrency: null,
      phases: {},
    });
    expect(
      Object.keys(flattenReport(report)).filter((k) => k.startsWith("burst:"))
    ).toEqual([]);
    expect(renderMarkdown(report)).not.toContain("Revision history bursts");
  });

  it("bench: startup marks become offsets from process start", () => {
    const startup = (appReady: number, firstUsable?: number) => ({
      kind: "startup",
      schemaVersion: 1,
      timestamp: "2026-12-01T00:00:00.000Z",
      marks: {
        processStart: T0,
        appReady: T0 + appReady,
        ...(firstUsable === undefined ? {} : { firstUsable: T0 + firstUsable }),
      },
    });
    const report = reportOf([startup(100, 900), startup(300)]);
    expect(report.startup.runs).toBe(2);
    expect(report.startup.marks.appReadyMs).toEqual({
      count: 2,
      median: 100,
      p95: 300,
      max: 300,
    });
    expect(report.startup.marks.firstUsableMs.count).toBe(1);
  });

  it("bench: counts malformed lines, unknown schema versions and unknown kinds without failing", () => {
    const report = reportOf([
      "not json",
      "",
      "[1,2]",
      '{"schemaVersion":1}',
      { ...command("status", "in-process", { loreMs: 1 }), schemaVersion: 2 },
      { kind: "processSample", schemaVersion: 1, timestamp: "x" },
      { kind: "__proto__", schemaVersion: 1, timestamp: "x" },
      command("status", "in-process", { loreMs: 1 }),
      { kind: "journalDrop", schemaVersion: 1, timestamp: "x", dropped: 4 },
    ]);
    expect(report.skipped).toEqual({
      blank: 1,
      malformed: 3,
      oversized: 0,
      unknownSchemaVersion: 1,
      redactedNames: 1,
      overKeyCap: 0,
    });
    expect(report.kinds).toEqual({
      "(other)": 1,
      command: 1,
      journalDrop: 1,
      processSample: 1,
    });
    expect(Object.keys(report.unknownKinds)).toEqual([
      "(other)",
      "processSample",
    ]);
    expect(report.journalDropped).toBe(4);
    expect(report.commands.byCommand.status.count).toBe(1);
    expect(renderMarkdown(report)).toContain("| processSample | 1 | no |");
  });

  it("bench: reads every diagnostics journal in a directory, including rotated ones", () => {
    journal("diagnostics-42.jsonl", [
      command("status", "in-process", { loreMs: 1 }),
    ]);
    journal("diagnostics-42.old.jsonl", [
      command("status", "in-process", { loreMs: 2 }),
    ]);
    journal("other.jsonl", [command("status", "in-process", { loreMs: 3 })]);
    mkdirSync(path.join(dir, "diagnostics-sub.jsonl"));
    const parsed = parseJournals([dir]);
    expect(parsed.inputs).toEqual([
      "diagnostics-42.jsonl",
      "diagnostics-42.old.jsonl",
    ]);
    expect(buildReport(parsed).commands.byCommand.status.count).toBe(2);
  });

  it("bench: the JSON report has no absolute path", () => {
    const file = journal("diagnostics-7.jsonl", [
      command("status", "in-process", { loreMs: 1 }),
      {
        kind: "stateSaveSummary",
        schemaVersion: 1,
        timestamp: "2026-12-01T00:00:00.000Z",
        count: 3,
        writeMs: { p50: 1, p95: 2, max: 3 },
        sizeBucket: "<100KB",
        reason: "quit",
        path: dir,
      },
    ]);
    const report = buildReport(parseJournals([file, dir]), { label: "x" });
    const json = JSON.stringify(report);
    expect(report.inputs).toEqual(["diagnostics-7.jsonl"]);
    expect(report.stateSaves).toEqual([
      {
        timestamp: "2026-12-01T00:00:00.000Z",
        count: 3,
        sizeBucket: "<100KB",
        reason: "quit",
        writeMs: { p50: 1, p95: 2, max: 3 },
      },
    ]);
    expect(json).not.toContain(dir);
    expect(json).not.toContain(os.tmpdir());
  });

  it("bench: a known kind without its required fields is malformed; unknown kinds are still counted", () => {
    const report = reportOf([
      { kind: "command", schemaVersion: 1 },
      { kind: "command", schemaVersion: 1, command: "status", lane: "x" },
      { kind: "operation", schemaVersion: 1, marks: { start: T0 } },
      { kind: "operation", schemaVersion: 1, operationKind: "selectFile" },
      { kind: "startup", schemaVersion: 1, marks: {} },
      { kind: "journalDrop", schemaVersion: 1 },
      { kind: "stateSaveSummary", schemaVersion: 1, reason: "quit" },
      { kind: "processSample", schemaVersion: 1 },
      command("status", "in-process", { loreMs: 1 }),
    ]);
    expect(report.skipped.malformed).toBe(7);
    expect(report.kinds).toEqual({ command: 1, processSample: 1 });
    expect(report.unknownKinds).toEqual({ processSample: 1 });
    expect(Object.keys(report.commands.byCommand)).toEqual(["status"]);
    expect(report.operations).toEqual({});
    expect(report.startup.runs).toBe(0);
  });

  it("bench: missing derived marks give null stats without changing counts", () => {
    const report = reportOf([
      { ...command("log", "in-process", { loreMs: 5 }), marks: {} },
      { ...operation("selectFile", undefined, undefined), marks: {} },
    ]);
    const log = report.commands.byCommand.log;
    expect(log.count).toBe(1);
    expect(log.phases.totalMs).toBeNull();
    expect(log.phases.loreMs.count).toBe(1);
    expect(report.operations.selectFile).toMatchObject({
      count: 1,
      firstVisibleMs: null,
      settledMs: null,
      outcomes: { ok: 1 },
    });
    expect(flattenReport(report)["command:log:totalMs:p95"]).toBeUndefined();
    expect(renderMarkdown(report)).toContain(
      "| log | loreMs | 1 | 5 | 5 | 5 |"
    );
  });

  it("bench: a cancelled command is not also counted as failed", () => {
    const report = reportOf([
      command(
        "sync",
        "in-process",
        { loreMs: 1 },
        { cancelled: true, status: 1 }
      ),
      command("sync", "in-process", { loreMs: 1 }, { status: 1 }),
    ]);
    expect(report.commands.byCommand.sync).toMatchObject({
      count: 2,
      cancelled: 1,
      failed: 1,
    });
  });

  it("bench: a file given directly and through its directory is read once", () => {
    const file = journal("diagnostics-5.jsonl", [
      command("status", "in-process", { loreMs: 1 }),
    ]);
    const parsed = parseJournals([
      file,
      dir,
      path.join(dir, ".", "diagnostics-5.jsonl"),
    ]);
    expect(parsed.inputs).toEqual(["diagnostics-5.jsonl"]);
    expect(buildReport(parsed).commands.byCommand.status.count).toBe(1);
  });

  it("bench: an empty journal and a directory without journals give an empty report", () => {
    const empty = path.join(dir, "empty");
    mkdirSync(empty);
    writeFileSync(path.join(dir, "diagnostics-0.jsonl"), "");
    for (const input of [empty, path.join(dir, "diagnostics-0.jsonl")]) {
      const report = buildReport(parseJournals([input]));
      expect(report.kinds).toEqual({});
      expect(report.commands).toEqual({ byCommand: {}, byLane: {} });
      expect(report.operations).toEqual({});
      expect(report.startup).toEqual({ runs: 0, marks: {} });
      expect(Object.values(report.skipped).every((n) => n === 0)).toBe(true);
      expect(renderMarkdown(report)).toContain("## Records by kind");
    }
    expect(buildReport(parseJournals([empty])).inputs).toEqual([]);
  });

  it("bench: a CRLF journal parses the same as LF", () => {
    const records = [
      command("status", "in-process", { loreMs: 3 }),
      operation("selectFile", 10, 20),
      "",
      "not json",
    ];
    const lf = journal("diagnostics-1.jsonl", records);
    const crlf = path.join(dir, "diagnostics-2.jsonl");
    writeFileSync(crlf, lines(records).replaceAll("\n", "\r\n"));
    const build = (file: string) => {
      const report = buildReport(parseJournals([file]), { generatedAt: "t" });
      return { ...report, inputs: [] };
    };
    expect(build(crlf)).toEqual(build(lf));
    expect(build(crlf).skipped).toMatchObject({ blank: 1, malformed: 1 });
  });

  it("bench: names that are not identifiers are grouped under (other) and never reach the output", () => {
    const secrets = [
      "/Users/alice/repo",
      "C:\\Users\\bob",
      "carol@example.com",
    ];
    const [unixPath, windowsPath, email] = secrets;
    const report = reportOf([
      command(unixPath, windowsPath, { loreMs: 1 }, { files: email }),
      operation(email, 10, 20, {
        outcome: unixPath,
        steps: [
          { type: "step", name: windowsPath, durationMs: 1, startOffsetMs: 0 },
          {
            type: "ipc",
            channel: unixPath,
            durationMs: 1,
            startOffsetMs: 0,
            ok: true,
          },
        ],
      }),
      { kind: email, schemaVersion: 1 },
      {
        kind: "stateSaveSummary",
        schemaVersion: 1,
        timestamp: unixPath,
        count: 1,
        sizeBucket: windowsPath,
        reason: email,
      },
      command("status", "in-process", { loreMs: 1 }),
    ]);
    // The bucket is checked once for the command group and once for the lane.
    expect(report.skipped.redactedNames).toBe(11);
    expect(report.commands.byCommand["(other)"].count).toBe(1);
    expect(report.commands.byLane["(other)"].count).toBe(1);
    expect(report.commands.byCommand["(other)"].buckets.files).toEqual({
      "(other)": 1,
    });
    expect(report.operations["(other)"].outcomes).toEqual({ "(other)": 1 });
    expect(report.kinds["(other)"]).toBe(1);
    expect(report.stateSaves[0]).toMatchObject({
      timestamp: null,
      sizeBucket: "(other)",
      reason: "(other)",
    });
    expect(report.commands.byCommand.status.buckets).toEqual({
      files: { "<1k": 1 },
      revisions: { "<1k": 1 },
      branches: { "<10": 1 },
    });
    const outputs = [JSON.stringify(report), renderMarkdown(report)];
    for (const output of outputs) {
      for (const needle of ["alice", "bob", "carol", "example.com", "Users"]) {
        expect(output).not.toContain(needle);
      }
    }
  });

  it("bench: an input file name that is not an identifier is listed as (other)", () => {
    const file = journal("carol@example.com.jsonl", [
      command("status", "in-process", { loreMs: 1 }),
    ]);
    const report = buildReport(parseJournals([file]));
    expect(report.inputs).toEqual(["(other)"]);
    expect(report.skipped.redactedNames).toBe(1);
    expect(report.commands.byCommand.status.count).toBe(1);
    for (const output of [JSON.stringify(report), renderMarkdown(report)]) {
      expect(output).not.toContain("carol");
    }
  });

  it("bench: skips oversized lines and folds keys past the cap into (other)", () => {
    const file = journal("diagnostics-1.jsonl", [
      command("a", "in-process", { loreMs: 1 }),
      {
        ...command("b", "in-process", { loreMs: 1 }),
        padding: "x".repeat(2000),
      },
      command("c", "in-process", { loreMs: 1 }),
      command("d", "in-process", { loreMs: 1 }),
      command("a", "in-process", { loreMs: 1 }),
    ]);
    const parsed = parseJournals([file], { maxLineBytes: 1000 });
    expect(parsed.skipped.oversized).toBe(1);
    expect(parsed.records).toHaveLength(4);
    const report = buildReport(parsed, { maxKeys: 2 });
    expect(Object.keys(report.commands.byCommand)).toEqual([
      "(other)",
      "a",
      "c",
    ]);
    expect(report.commands.byCommand.a.count).toBe(2);
    expect(report.commands.byCommand["(other)"].count).toBe(1);
    expect(report.skipped.overKeyCap).toBe(1);
    expect(() => parseJournals([file], { maxFileBytes: 100 })).toThrow(
      "diagnostics-1.jsonl is larger than 100 bytes"
    );
  });

  it("bench: Markdown escapes every dynamic value", () => {
    const hostile = "a\nb|c<img src=x>[link](http://e.test)`&\\";
    const escaped = "a b\\|c\\<img src=x\\>\\[link\\](http://e.test)\\`\\&\\\\";
    expect(markdownText(hostile)).toBe(escaped);
    const fromJournal = reportOf([
      command("x<b>", "in-process", { loreMs: 1 }),
      operation("op<i>", 10, 20),
    ]);
    const journalMd = renderMarkdown(fromJournal);
    expect(journalMd).toContain("| x\\<b\\> | 1 |");
    expect(journalMd).toContain("| op\\<i\\> | 1 |");
    expect(journalMd).not.toMatch(/<[bi]>/);

    // A report given to compare may be hand-edited, so its names are not checked.
    const report = reportOf([]);
    report.label = hostile;
    report.commands.byCommand[hostile] = fromJournal.commands.byCommand["x<b>"];
    report.operations[hostile] = fromJournal.operations["op<i>"];
    const md = renderMarkdown(report);
    expect(md).toContain(`# Benchmark report: ${escaped}`);
    expect(md).toContain(`| ${escaped} | 1 | 0 | 0 | 0 | 0 |`);
    expect(md).toContain(`| ${escaped} | firstVisibleMs | 1 |`);
    const comparison = compareReports(report, reportOf([]));
    comparison.current = hostile;
    const compareMd = renderCompareMarkdown(comparison);
    expect(compareMd).toContain(`# Benchmark comparison: ${escaped} vs test`);
    expect(compareMd).toContain("- command:a%0Ab%7Cc%3Cimg%20src%3Dx%3E");
    const hostileSettings = renderCompareMarkdown({
      ...comparison,
      tolerance: hostile,
      minDeltaMs: hostile,
    });
    expect(hostileSettings).toContain(
      `slower than the baseline by more than NaN% and more than ${escaped} ms.`
    );
    expect(hostileSettings).not.toMatch(/(^|[^\\])<img/m);
    for (const output of [md, compareMd]) {
      expect(output).not.toMatch(/(^|[^\\])<img/m);
      expect(output).not.toMatch(/(^|[^\\])\[link/m);
      expect(output).not.toMatch(/\nb\|/);
    }
  });

  describe("compare", () => {
    const withLore = (values: number[], firstVisible: number[] = [100]) =>
      reportOf([
        ...values.map((v) =>
          command("branchList", "shared-worker", { loreMs: v })
        ),
        ...firstVisible.map((v) => operation("selectFile", v, undefined)),
      ]);

    it("bench: flags a budget breach", () => {
      const result = compareReports(withLore([100]), withLore([100]), {
        budgets: {
          "command:branchList:loreMs:p95": 50,
          "operation:selectFile:firstVisibleMs:p95": 1000,
          "command:missing:loreMs:p95": 10,
        },
      });
      expect(result.regressions).toEqual([
        expect.objectContaining({
          key: "command:branchList:loreMs:p95",
          reason: "budget",
          budget: 50,
          current: 100,
        }),
        { key: "command:missing:loreMs:p95", reason: "missing", budget: 10 },
      ]);
    });

    it("bench: flags a relative regression against the baseline", () => {
      const result = compareReports(withLore([400]), withLore([200]));
      const keys = result.regressions.map((r) => r.key);
      expect(keys).toContain("command:branchList:loreMs:p95");
      expect(keys).toContain("command:branchList:loreMs:median");
      expect(keys).toContain("lane:shared-worker:loreMs:p95");
      const p95 = result.regressions.find(
        (r) => r.key === "command:branchList:loreMs:p95"
      );
      expect(p95).toMatchObject({
        reason: "baseline",
        deltaMs: 200,
        relative: 1,
      });
      expect(renderCompareMarkdown(result)).toContain(
        "command:branchList:loreMs:p95"
      );
    });

    it("bench: does not flag a relative slowdown under the minimum delta", () => {
      const result = compareReports(withLore([20]), withLore([10]), {
        minDeltaMs: 50,
      });
      expect(result.regressions).toEqual([]);
      expect(
        result.deltas.find((d) => d.key === "command:branchList:loreMs:p95")
      ).toMatchObject({
        deltaMs: 10,
        relative: 1,
      });
    });

    it("bench: encodes a ':' in a name so keys stay unambiguous", () => {
      const withChannel = (durationMs: number) =>
        reportOf([
          operation("selectFile", 100, undefined, {
            steps: [
              {
                type: "ipc",
                channel: "lore:invoke",
                durationMs,
                startOffsetMs: 0,
                ok: true,
              },
            ],
          }),
        ]);
      const key = "operation:selectFile:ipc.lore%3Ainvoke:p95";
      expect(flattenReport(withChannel(80))[key]).toBe(80);
      expect(
        Object.keys(flattenReport(withChannel(80))).filter((k) =>
          k.includes("ipc.")
        )
      ).toEqual([
        "operation:selectFile:ipc.lore%3Ainvoke:median",
        "operation:selectFile:ipc.lore%3Ainvoke:p95",
        "operation:selectFile:ipc.lore%3Ainvoke:max",
      ]);
      const budget = compareReports(withChannel(80), withChannel(80), {
        budgets: { [key]: 50 },
      });
      expect(budget.regressions).toEqual([
        expect.objectContaining({ key, reason: "budget", current: 80 }),
      ]);
      const slower = compareReports(withChannel(400), withChannel(80));
      expect(slower.regressions).toContainEqual(
        expect.objectContaining({ key, reason: "baseline", deltaMs: 320 })
      );
    });

    it("bench: a zero baseline regresses on a positive current, not on zero", () => {
      const grew = compareReports(withLore([100]), withLore([0]));
      expect(grew.regressions).toContainEqual(
        expect.objectContaining({
          key: "command:branchList:loreMs:p95",
          reason: "baseline",
          relative: Infinity,
          deltaMs: 100,
        })
      );
      expect(renderCompareMarkdown(grew)).toContain("| 0 | 100 | 100 | new |");
      const flat = compareReports(withLore([0]), withLore([0]));
      expect(flat.regressions).toEqual([]);
      expect(
        flat.deltas.find((d) => d.key === "command:branchList:loreMs:p95")
      ).toMatchObject({ deltaMs: 0, relative: 0 });
    });

    it("bench: a budget key missing from the current report is a regression", () => {
      const empty = reportOf([]);
      const result = compareReports(empty, empty, {
        budgets: {
          "command:branchList:loreMs:p95": 1000,
          "operation:selectFile:settledMs:p95": 1000,
        },
      });
      expect(result.regressions).toEqual([
        {
          key: "command:branchList:loreMs:p95",
          reason: "missing",
          budget: 1000,
        },
        {
          key: "operation:selectFile:settledMs:p95",
          reason: "missing",
          budget: 1000,
        },
      ]);
      const markdown = renderCompareMarkdown(result);
      expect(markdown).toContain("## Regressions (2)");
      expect(markdown).toContain(
        "| command:branchList:loreMs:p95 | missing | 1000 | – | – | – |"
      );
      expect(markdown).not.toContain("No regressions.");
    });

    it("bench: a budget on a burst key is checked like any other", () => {
      const result = compareReports(reportOf([burst()]), reportOf([burst()]), {
        budgets: { "burst:revisionHistory:loreMs.p95:p95": 250 },
      });
      expect(result.regressions).toEqual([
        expect.objectContaining({
          key: "burst:revisionHistory:loreMs.p95:p95",
          reason: "budget",
          budget: 250,
          current: 300,
        }),
      ]);
    });

    it("bench: lists keys missing on one side without failing", () => {
      const current = reportOf([
        command("status", "in-process", { loreMs: 1 }),
      ]);
      const baseline = reportOf([
        command("branchList", "in-process", { loreMs: 1 }),
      ]);
      const result = compareReports(current, baseline);
      expect(result.regressions).toEqual([]);
      expect(result.onlyInCurrent).toContain("command:status:loreMs:p95");
      expect(result.onlyInBaseline).toContain("command:branchList:loreMs:p95");
    });
  });

  describe("CLI", () => {
    const run = (args: string[], env: Record<string, string> = {}) =>
      spawnSync(process.execPath, [SCRIPT, ...args], {
        encoding: "utf8",
        env: { ...process.env, ...env },
      });

    function expectUsageError(result: ReturnType<typeof run>, message: string) {
      expect(result.status).toBe(2);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
      expect(result.stderr).not.toMatch(/\n\s+at /);
    }

    function reportFile(name: string, loreMs: number): string {
      const journalDir = path.join(dir, name);
      mkdirSync(journalDir);
      writeFileSync(
        path.join(journalDir, "diagnostics-1.jsonl"),
        lines([command("branchList", "shared-worker", { loreMs })])
      );
      const out = path.join(dir, `${name}.json`);
      const result = run([
        journalDir,
        "--label",
        name,
        "--out",
        out,
        "--md",
        path.join(dir, `${name}.md`),
      ]);
      expect(result.status).toBe(0);
      return out;
    }

    it("bench: writes JSON and Markdown, and compare exits 1 only on a regression", () => {
      const baseline = reportFile("baseline", 100);
      const same = reportFile("same", 110);
      const slow = reportFile("slow", 500);
      expect(JSON.parse(readFileSync(baseline, "utf8")).label).toBe("baseline");
      expect(readFileSync(path.join(dir, "baseline.md"), "utf8")).toContain(
        "# Benchmark report: baseline"
      );

      const ok = run(["compare", same, "--baseline", baseline]);
      expect(ok.status).toBe(0);
      expect(ok.stderr).toBe("");
      expect(ok.stdout).toContain("No regressions.");

      const mdOut = path.join(dir, "compare.md");
      const bad = run(["compare", slow, "--baseline", baseline, "--md", mdOut]);
      expect(bad.status).toBe(1);
      expect(bad.stderr).toBe("");
      expect(bad.stdout).toContain("## Regressions (");
      expect(bad.stdout).toContain("command:branchList:loreMs:p95");
      expect(readFileSync(mdOut, "utf8")).toBe(bad.stdout);

      const budgets = path.join(dir, "budgets.json");
      writeFileSync(
        budgets,
        JSON.stringify({ "command:branchList:loreMs:p95": 50 })
      );
      const overBudget = run([
        "compare",
        same,
        "--baseline",
        baseline,
        "--budgets",
        budgets,
      ]);
      expect(overBudget.status).toBe(1);
      expect(overBudget.stderr).toBe("");
      expect(overBudget.stdout).toContain("## Regressions (1)");
      expect(overBudget.stdout).toContain(
        "| command:branchList:loreMs:p95 | budget | 50 | 110 | 60 | – |"
      );
    });

    it("bench: prints the report to stdout without --out and exits 2 on bad usage", () => {
      const file = journal("diagnostics-3.jsonl", [
        command("status", "in-process", { loreMs: 1 }),
      ]);
      const result = run([file]);
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout).commands.byCommand.status.count).toBe(1);
      expectUsageError(run([]), "Give at least one journal file or directory");
      expectUsageError(
        run(["compare", file]),
        "compare needs <current.json> and --baseline <baseline.json>"
      );
      expectUsageError(run([file, "--bogus"]), "Unknown option '--bogus'");
    });

    it("bench: BENCH_DEBUG=1 prints no stack for a usage error from argument parsing", () => {
      const file = journal("diagnostics-3.jsonl", []);
      const debug = { BENCH_DEBUG: "1" };
      expectUsageError(
        run([file, "--bogus"], debug),
        "Unknown option '--bogus'"
      );
      expectUsageError(
        run(
          ["compare", file, "--baseline", file, "--min-delta-ms", "-1"],
          debug
        ),
        "argument is ambiguous"
      );
    });

    it("bench: a --label outside the identifier rule is a usage error", () => {
      const file = journal("diagnostics-3.jsonl", []);
      for (const label of ["/Users/alice", "two words", "a\nb", ""]) {
        expectUsageError(
          run([file, "--label", label]),
          "--label must be 1 to 64 characters of letters, digits and . _ : < > + -"
        );
      }
      const ok = run([file, "--label", "v1.2.3+nightly"]);
      expect(ok.status).toBe(0);
      expect(JSON.parse(ok.stdout).label).toBe("v1.2.3+nightly");
    });

    it("bench: a missing file is named by its file name and error code only", () => {
      const hidden = path.join(dir, "private-folder");
      const missing = path.join(hidden, "diagnostics-404.jsonl");
      const report = reportFile("report", 100);
      for (const [args, message] of [
        [[missing], "Cannot read diagnostics-404.jsonl: ENOENT"],
        [[hidden], "Cannot read private-folder: ENOENT"],
        [
          ["compare", report, "--baseline", missing],
          "Cannot read diagnostics-404.jsonl: ENOENT",
        ],
        [
          ["compare", report, "--baseline", report, "--budgets", missing],
          "Cannot read diagnostics-404.jsonl: ENOENT",
        ],
      ] as const) {
        const result = run([...args], { BENCH_DEBUG: "1" });
        expectUsageError(result, message);
        expect(result.stderr).not.toContain(dir);
      }
    });

    it("bench: --min-delta-ms decides whether a relative slowdown fails the CLI", () => {
      const baseline = reportFile("baseline", 100);
      const small = reportFile("small", 150);
      const large = reportFile("large", 300);
      const flags = ["--baseline", baseline, "--min-delta-ms", "100"];
      const under = run(["compare", small, ...flags]);
      expect(under.status).toBe(0);
      expect(under.stderr).toBe("");
      expect(under.stdout).toContain("No regressions.");
      expect(under.stdout).toContain("more than 100 ms");
      const over = run(["compare", large, ...flags]);
      expect(over.status).toBe(1);
      expect(over.stderr).toBe("");
      expect(over.stdout).toContain(
        "| command:branchList:loreMs:p95 | baseline | 100 | 300 | 200 | 200% |"
      );
    });

    it("bench: invalid flag values are usage errors", () => {
      const report = reportFile("report", 100);
      const compare = ["compare", report, "--baseline", report];
      expectUsageError(
        run([...compare, "--tolerance", "nope"]),
        "--tolerance must be a non-negative number"
      );
      expectUsageError(
        run([...compare, "--min-delta-ms=-1"]),
        "--min-delta-ms must be a non-negative number"
      );
      expectUsageError(
        run([...compare, "--min-delta-ms", "-1"]),
        "--min-delta-ms"
      );
    });

    it("bench: compare on a malformed report is a usage error naming only the file", () => {
      const baseline = reportFile("baseline", 100);
      const parsed = JSON.parse(readFileSync(baseline, "utf8"));
      const stats = { count: 1, median: 1, p95: 1, max: 1 };
      const operationGroup = {
        count: 1,
        outcomes: { ok: 1 },
        firstVisibleMs: stats,
        firstVisibleFallbacks: 0,
        settledMs: null,
        steps: { render: stats },
        ipc: { "lore:invoke": { ...stats, failed: 0 } },
      };
      const valid = path.join(dir, "valid.json");
      writeFileSync(
        valid,
        JSON.stringify({
          ...parsed,
          operations: { selectFile: operationGroup },
          startup: { runs: 1, marks: { appReadyMs: stats } },
        })
      );
      const accepted = run(["compare", valid, "--baseline", baseline]);
      expect(accepted.status).toBe(0);
      expect(accepted.stderr).toBe("");
      const variants = {
        "commands-string.json": { ...parsed, commands: "nope" },
        "phases-array.json": {
          ...parsed,
          commands: {
            ...parsed.commands,
            byCommand: {
              branchList: {
                ...parsed.commands.byCommand.branchList,
                phases: [],
              },
            },
          },
        },
        "array.json": [],
        "phase-stat.json": {
          ...parsed,
          commands: {
            ...parsed.commands,
            byCommand: {
              branchList: {
                ...parsed.commands.byCommand.branchList,
                phases: { loreMs: { count: 1, median: 1, p95: "bad", max: 1 } },
              },
            },
          },
        },
        "step-stat.json": {
          ...parsed,
          operations: {
            selectFile: { ...operationGroup, steps: { render: {} } },
          },
        },
        "ipc-stat.json": {
          ...parsed,
          operations: {
            selectFile: {
              ...operationGroup,
              ipc: { "lore:invoke": { ...stats, failed: "x" } },
            },
          },
        },
        "startup-stat.json": {
          ...parsed,
          startup: { runs: 1, marks: { appReadyMs: { ...stats, max: null } } },
        },
      };
      for (const [name, content] of Object.entries(variants)) {
        const file = path.join(dir, name);
        writeFileSync(file, JSON.stringify(content));
        const result = run(["compare", file, "--baseline", baseline]);
        expectUsageError(
          result,
          `The report ${name} is not a benchmark report`
        );
        expect(result.stderr).not.toContain(dir);
      }
    });

    it("bench: compare exits 1 when a run measured nothing that has a budget", () => {
      const report = path.join(dir, "empty.json");
      const empty = run([journal("diagnostics-4.jsonl", []), "--out", report]);
      expect(empty.status).toBe(0);
      const budgets = path.join(dir, "budgets.json");
      writeFileSync(
        budgets,
        JSON.stringify({
          "command:branchList:loreMs:p95": 1000,
          "operation:selectFile:firstVisibleMs:p95": 1000,
        })
      );
      const result = run([
        "compare",
        report,
        "--baseline",
        report,
        "--budgets",
        budgets,
      ]);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("");
      expect(result.stdout).toContain("## Regressions (2)");
      expect(result.stdout).not.toContain("No regressions.");
    });

    it("bench: compare accepts a baseline made before bursts were summarised, and rejects a malformed burst summary", () => {
      const current = path.join(dir, "current.json");
      expect(
        run([journal("diagnostics-6.jsonl", [burst()]), "--out", current])
          .status
      ).toBe(0);
      const parsed = JSON.parse(readFileSync(current, "utf8"));
      const old = path.join(dir, "old.json");
      const { revisionHistoryBursts: _omitted, ...withoutBursts } = parsed;
      writeFileSync(old, JSON.stringify(withoutBursts));
      const accepted = run(["compare", current, "--baseline", old]);
      expect(accepted.status).toBe(0);
      expect(accepted.stderr).toBe("");

      const bad = path.join(dir, "bad-burst.json");
      writeFileSync(
        bad,
        JSON.stringify({
          ...parsed,
          revisionHistoryBursts: {
            ...parsed.revisionHistoryBursts,
            phases: { "loreMs.p95": { count: 1, median: "x", p95: 1, max: 1 } },
          },
        })
      );
      expectUsageError(
        run(["compare", bad, "--baseline", current]),
        "bad-burst.json is not a benchmark report"
      );
    });

    it("bench: refuses a journal over the size limit", () => {
      const file = journal("diagnostics-9.jsonl", []);
      writeFileSync(file, Buffer.alloc(64 * 1024 * 1024 + 1, 0x20));
      expectUsageError(
        run([file]),
        "diagnostics-9.jsonl is larger than 67108864 bytes"
      );
    });
  });
});
