// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
//
// Long-lived utilityProcess worker running cancellable Lore SDK calls (scan,
// clone, list, info). Each invoke streams events to the parent and synthesizes
// a terminal result. Cancel breaks the targeted command's stream via the async
// iterator's return(). On shutdown the worker calls lore.shutdown() and exits;
// the parent kills it only if that fails or the exit takes too long.

import { lore } from "@lore-vcs/sdk";
import { LoreEventTag, LoreLogLevel } from "@lore-vcs/sdk/types/enums";
import { buildLoreGlobalArgs } from "@shared/invoke";
import { stripLocationSuffix, stripVariantSuffix } from "@shared/loreErrors";

import { createWorkerEventBatcher } from "./workerEventBatcher";
import { isLoreCommandName } from "../lore-allowlist";

import type { InvokeArguments } from "@shared/invoke";
import type { WorkerInbound, WorkerOutbound } from "@shared/loreWorker";

// app is unavailable here; parent passes the logs path as an argv.
const logsPath = process.argv[2] ?? process.argv[1];

lore.logConfigure({
  file: true,
  fileMaxCount: 7,
  fileRolling: true,
  // Own prefix: sharing main's log breaks rotation (each process counts only its
  // own writes) and the SDK log has no per-instance tag to untangle the lines.
  filePrefix: "lore-worker",
  filePath: logsPath,
  level: LoreLogLevel.INFO,
  categories: 0,
  fileMaxSize: 0,
});

const post = (msg: WorkerOutbound) => process.parentPort.postMessage(msg);

// In-flight iterators keyed by commandId so cancel can target one command.
const inFlight: Record<string, AsyncIterator<unknown> | undefined> =
  Object.create(null);

// Commands whose stream was broken by a cancel, so run()'s terminal result can
// carry cancelled: true.
const cancelRequested = new Set<string>();

let shuttingDown = false;

function shutdownLore(): number {
  try {
    lore.shutdown();
    return 0;
  } catch (error) {
    const returnCode = (error as { returnCode?: unknown } | null)?.returnCode;
    return typeof returnCode === "number" && returnCode !== 0 ? returnCode : 1;
  }
}

async function run(args: InvokeArguments, correlationId: string) {
  const { commandId } = args;

  if (shuttingDown) {
    post({
      type: "result",
      commandId,
      status: 1,
      errorMessage: "Lore worker is shutting down",
    });
    return;
  }

  // Defence in depth: lore.ts refuses these before routing here, but the worker
  // must not turn an unchecked name into an SDK call if it ever gets one.
  if (!isLoreCommandName(args.loreLibCall)) {
    post({
      type: "result",
      commandId,
      status: 1,
      errorMessage: "Invalid lore method",
    });
    return;
  }

  let status = 1;
  let errorLogMessage: string | undefined;
  let completeErrorMessage: string | undefined;
  let thrownMessage: string | undefined;
  const batcher = createWorkerEventBatcher((events) =>
    post({ type: "events", commandId, events })
  );

  try {
    const iterable = lore[args.loreLibCall](
      buildLoreGlobalArgs(args, correlationId),
      {
        // @ts-expect-error loreLib methods that don't always have args
        ...args.loreLibArgs,
      }
    ).asyncIter();

    // Relies on asyncIter() being an `async *` generator: this is the same
    // iterator the for-await drains, so return() breaks it. A plain iterable
    // would break cancel silently. return() also waits on the pending next(),
    // so a cancel lands one event late.
    inFlight[commandId] = iterable[Symbol.asyncIterator]();

    for await (const event of iterable) {
      batcher.push(event);

      if (event.tag === LoreEventTag.COMPLETE) {
        status = event.data.status;
        completeErrorMessage = event.data.error?.message || undefined;
      } else if (
        event.tag === LoreEventTag.LOG &&
        event.data.level === LoreLogLevel.ERROR
      ) {
        errorLogMessage = stripLocationSuffix(
          stripVariantSuffix(event.data.message)
        );
      }
    }
  } catch (error) {
    thrownMessage = error instanceof Error ? error.message : String(error);
  } finally {
    delete inFlight[commandId];
    batcher.flush();
  }

  const cancelled = cancelRequested.delete(commandId);

  // A cancel that raced a natural COMPLETE still reports cancelled — the
  // caller decides which wins based on status (0 = the work finished anyway).
  post({
    type: "result",
    commandId,
    status,
    // COMPLETE alone can carry the error (e.g. no remote configured).
    errorMessage: errorLogMessage ?? completeErrorMessage ?? thrownMessage,
    ...(cancelled ? { cancelled } : {}),
  });
}

process.parentPort.on("message", (e) => {
  const msg = e.data as WorkerInbound;
  if (msg.type === "invoke") {
    void run(msg.args, msg.correlationId);
  } else if (msg.type === "cancel") {
    // Breaks the command's for-await; run()'s finally posts the result.
    // asyncIter's finally throws on a non-zero exit (normal for a cancel), and
    // unhandled that would kill the worker and every command it owns.
    if (inFlight[msg.commandId]) {
      cancelRequested.add(msg.commandId);
      void inFlight[msg.commandId]?.return?.(undefined)?.catch(() => {});
    }
  } else if (msg.type === "shutdown") {
    if (shuttingDown) return;
    shuttingDown = true;
    const status = shutdownLore();
    post({ type: "shutdown", status });
    if (status === 0) process.exit(0);
  }
});
