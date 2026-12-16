// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { installedProvider } from "./installedProvider";
import { OBSERVABILITY_SCHEMA_VERSION } from "./types";

import type { ObservabilityProvider } from "./provider";
import type { JournalSink, ObservabilityRecord } from "./types";

const WARN_THROTTLE_MS = 60_000;

const KNOWN_KINDS: Record<string, true> = Object.assign(Object.create(null), {
  command: true,
  revisionHistoryBurst: true,
  journalDrop: true,
  operation: true,
  startup: true,
  stateSaveSummary: true,
  metaChangeCounts: true,
  workerLifecycle: true,
  processSample: true,
  mainStall: true,
  windowUnresponsive: true,
  rendererLongTasks: true,
  stuckCommand: true,
  unfinishedCommand: true,
  abandonedCommand: true,
  processGone: true,
});

// Never sent, whatever the provider or consent: the first two carry process
// IDs, and freeze, stuck-command and process-gone records stay local until
// their remote reporting is designed.
const LOCAL_ONLY_KINDS: Record<string, true> = Object.assign(
  Object.create(null),
  {
    workerLifecycle: true,
    processSample: true,
    mainStall: true,
    windowUnresponsive: true,
    rendererLongTasks: true,
    stuckCommand: true,
    unfinishedCommand: true,
    abandonedCommand: true,
    processGone: true,
  }
);

type WarnLog = { warn(...a: unknown[]): void };

function isValidRecord(r: unknown): r is ObservabilityRecord {
  if (typeof r !== "object" || r === null || Array.isArray(r)) return false;
  const { kind, schemaVersion } = r as Record<string, unknown>;
  return (
    typeof kind === "string" &&
    kind in KNOWN_KINDS &&
    schemaVersion === OBSERVABILITY_SCHEMA_VERSION
  );
}

function throttledWarner(
  log: WarnLog
): (message: string, err?: unknown) => void {
  let lastWarnAt = -Infinity;
  return (message, err) => {
    const now = Date.now();
    if (now - lastWarnAt < WARN_THROTTLE_MS) return;
    lastWarnAt = now;
    if (err === undefined) log.warn(message);
    else log.warn(message, err);
  };
}

export function createObservability(opts: {
  journal: JournalSink;
  provider?: ObservabilityProvider;
  isConsentGranted: () => boolean;
  log?: WarnLog;
}) {
  const { journal, isConsentGranted } = opts;
  const provider = opts.provider ?? installedProvider;
  const log = opts.log ?? console;
  // Read once: the LEP has capabilities fixed at startup, so a provider that
  // flips `remote` later cannot open the gate behind the consent UI's back.
  const capabilities = { ...provider.capabilities };

  const warnInvalid = throttledWarner(log);
  const warnJournal = throttledWarner(log);
  const warnProvider = throttledWarner(log);

  function record(r: ObservabilityRecord): void {
    if (!isValidRecord(r)) {
      warnInvalid("[observability] dropping malformed record");
      return;
    }
    try {
      journal.append(r);
    } catch (err) {
      warnJournal("[observability] journal append failed", err);
    }
    if (r.kind in LOCAL_ONLY_KINDS) return;
    if (!capabilities.remote || !isConsentGranted()) return;
    try {
      provider.record(r);
    } catch (err) {
      warnProvider("[observability] provider.record threw", err);
    }
  }

  function setConsent(granted: boolean): void {
    try {
      provider.setEnabled(granted);
    } catch (err) {
      warnProvider("[observability] provider.setEnabled threw", err);
    }
  }

  async function flush(deadlineMs: number): Promise<void> {
    try {
      await provider.flush(deadlineMs);
    } catch (err) {
      warnProvider("[observability] provider.flush failed", err);
    }
  }

  async function shutdown(deadlineMs: number): Promise<void> {
    try {
      await provider.shutdown(deadlineMs);
    } catch (err) {
      warnProvider("[observability] provider.shutdown failed", err);
    }
  }

  return { capabilities, record, setConsent, flush, shutdown };
}
