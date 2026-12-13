# Benchmark report

`report.mjs` turns Lore Desktop diagnostics journals into a timing report, and
compares two reports to find regressions.

The app writes its journal as JSON Lines to `diagnostics-<pid>.jsonl` in its
logs folder, and rotates it to `diagnostics-<pid>.old.jsonl`. The scenarios that
drive the app and produce journals for a benchmark run will be added later; for
now, point the tool at journals from any run.

## Make a report

```bash
pnpm bench:report <journal-or-dir>... [--label <text>] [--out <report.json>] [--md <report.md>]
```

- Give journal files, folders, or both. In a folder, every `diagnostics-*.jsonl`
  file is read, rotated `.old.jsonl` files included. Folders are not searched
  recursively.
- Blank lines, lines that are not JSON, lines over 1 MiB, records with an
  unknown `schemaVersion`, and records of a known kind that lack its required
  fields are skipped and counted under `skipped`. Record kinds the tool does not
  know are counted under `kinds` and `unknownKinds`.
- A journal file over 64 MiB is refused. The app keeps each journal under 10 MB.
- The JSON report goes to `--out`, or to standard output without it. `--md`
  writes the same report as Markdown tables.
- The report lists input file names only, never full paths.

Journals can come from other machines, and reports can be shared, so names from
a journal are checked before they are used: commands, lanes, operation kinds,
outcomes, step names, IPC channels, record kinds, size buckets, and state save
reasons and sizes. A name must be 1 to 64 characters of letters, digits and
`. _ : < > + -`, and start with a letter, a digit, `<` or `>`. Any other name,
such as a path or an email address, is grouped under `(other)` and counted in
`skipped.redactedNames`. Each grouping keeps at most 500 names; the rest are
grouped under `(other)` and counted in `skipped.overKeyCap`. Input file names
follow the same rule: one that does not fit is listed as `(other)` in `inputs`
and counted in `skipped.redactedNames`. `--label` must follow the rule too; a
label that does not fit is refused with exit code `2` rather than changed. In
the Markdown, every name is escaped so it cannot add links, HTML, lines or table
columns.

What the report contains:

- **Commands**, grouped by Lore command and by lane: how many ran, were
  cancelled, failed (non-zero status and not cancelled), were refused, or warned
  about a lock wait; the size buckets they ran against; and for each phase
  (`queueMs`, `ipcMs`, `policyMs`, `dialogMs`, `loreMs`, `deliveryMs`,
  `handlingMs`, and `totalMs` from received to completed) the count, median, p95
  and max.
- **Operations**, grouped by kind: count and outcomes; `firstVisibleMs` and
  `settledMs` from the operation start, with how many first-visible times were
  fallbacks; and the duration of each step and each IPC channel. `settledMs`
  counts only operations whose outcome is `ok`: a superseded or cancelled one is
  settled when it stops, not when its work is done.
- **Revision history bursts**: the app records no command per `revisionHistory`
  call (Branch Explorer makes one per branch), only one record per burst with
  its own per-phase p50 and p95. The report gives the number of bursts, errors
  and cancellations, and the count, median, p95 and max of the calls per burst,
  the burst duration, the peak concurrency, and each phase's p50 and p95.
- **Startup**: each mark as the time since process start, over all runs.
- **State saves**: the app's own save summaries, as recorded.

Median and p95 use the nearest-rank percentile: the smallest sample with at
least that share of samples at or below it.

## Compare two reports

```bash
pnpm bench:report compare <current.json> --baseline <baseline.json> \
  [--budgets <budgets.json>] [--tolerance <fraction>] [--min-delta-ms <ms>] [--md <compare.md>]
```

The median and p95 of every key found in both reports are compared. A key
regresses when:

- it is over its budget,
- it has a budget but is missing from the current report, which means the run
  did not measure it (for example a scenario that crashed or a renamed
  command), or
- it is slower than the baseline by more than `--tolerance` (default `0.2`, so
  20%) **and** by more than `--min-delta-ms` (default `50`). The second
  condition keeps noise on small numbers from being flagged.

The summary is printed as Markdown, and written to `--md` when given. It lists
every regression, every compared key, and keys found in only one report. Keys
in only one report are not regressions.

Exit codes: `0` no regression, `1` at least one regression, `2` bad arguments,
an unreadable input, or a file that is not a benchmark report. Errors print a
message only. A file that cannot be read or written is named by its file name
and the error code, such as `ENOENT`, never by its full path. Set
`BENCH_DEBUG=1` to also print the stack of an unexpected error.

## Budget keys

A budgets file is a JSON object of keys to limits in milliseconds:

```json
{
  "command:branchList:loreMs:p95": 1000,
  "operation:selectFile:firstVisibleMs:p95": 1000
}
```

Keys have the form `<scope>:<name>:<metric>:<stat>`, where `<stat>` is
`median`, `p95` or `max`:

| Key                                      | Measures                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `command:<command>:<phase>:<stat>`       | A command phase, or `totalMs`                                                                     |
| `lane:<lane>:<phase>:<stat>`             | A phase over all commands on a lane                                                               |
| `operation:<kind>:firstVisibleMs:<stat>` | Start to first visible result                                                                     |
| `operation:<kind>:settledMs:<stat>`      | Start to settled                                                                                  |
| `operation:<kind>:step.<step>:<stat>`    | One step of an operation                                                                          |
| `operation:<kind>:ipc.<channel>:<stat>`  | One IPC call made by an operation                                                                 |
| `startup:<mark>Ms:<stat>`                | `appReady`, `windowShown`, `firstUsable` from process start                                       |
| `burst:revisionHistory:<metric>:<stat>`  | `count`, `durationMs`, `peakConcurrency`, or a phase's per-burst `p50`/`p95` such as `loreMs.p95` |

The command, lane, operation kind, step and channel names in a key are encoded
with `encodeURIComponent`, so a `:` in a name cannot be read as a separator. The
scope, metric and stat words stay as they are. For example, the p95 of the IPC
channel `lore:invoke` in `selectFile` is
`operation:selectFile:ipc.lore%3Ainvoke:p95`.

A budget key that is not in the current report is a regression (reason
`missing`), so a run that measured nothing cannot pass.
