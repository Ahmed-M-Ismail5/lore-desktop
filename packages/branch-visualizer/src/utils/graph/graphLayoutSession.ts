// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import type {
  IKeyedDelta,
  ILayoutBuildMessage,
  ILayoutBuildParams,
} from "./graphLayoutEngine";
import type { IRevisionTable } from "./graphView";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

export interface ILayoutData {
  revisions: IRevisionData[];
  branches: IBranchListEntry[];
  edgeOnlyRevisions?: Record<string, IRevisionData>;
  archivedBranches?: Record<string, LoreBranchListEntryEventData>;
}

// Tables are rebuilt once dead entries outnumber live ones by this margin.
const COMPACTION_SLACK = 4096;

// Indexed by object identity, not id: a replaced revision object gets a new
// index, so an index always denotes exactly the object a build used.
class InternTable implements IRevisionTable {
  keys: string[] = [];
  revisions: IRevisionData[] = [];
  latestIndexById: Record<string, number> = Object.create(null);
  previousIndex: number[] = [];
  private indexByRevision = new Map<IRevisionData, number>();

  intern(key: string, revision: IRevisionData): number {
    const known = this.indexByRevision.get(revision);
    if (known !== undefined && this.keys[known] === key) return known;
    const index = this.keys.push(key) - 1;
    this.revisions.push(revision);
    this.indexByRevision.set(revision, index);
    this.previousIndex.push(this.latestIndexById[key] ?? -1);
    this.latestIndexById[key] = index;
    return index;
  }
}

interface IReceiverState {
  generation: number;
  heldRevisions: Uint8Array;
  heldEdgeOnly: Uint8Array;
  branches?: IBranchListEntry[];
  archivedBranches?: Record<string, LoreBranchListEntryEventData>;
}

const grown = (held: Uint8Array, length: number) => {
  if (held.length >= length) return held;
  const next = new Uint8Array(Math.max(length, held.length * 2));
  next.set(held);
  return next;
};

const keyedDelta = (
  table: InternTable,
  entries: [string, IRevisionData][],
  heldBefore: Uint8Array
): { delta: IKeyedDelta; held: Uint8Array; live: number } => {
  const order = new Int32Array(entries.length);
  entries.forEach(([key, revision], i) => {
    order[i] = table.intern(key, revision);
  });
  const held = grown(heldBefore, table.keys.length);
  const isLive = new Uint8Array(held.length);
  const upserts: IKeyedDelta["upserts"] = [];
  let live = 0;
  for (const index of order) {
    if (isLive[index]) continue;
    isLive[index] = 1;
    live++;
    if (held[index]) continue;
    held[index] = 1;
    upserts.push([index, table.keys[index], table.revisions[index]]);
  }
  const releases: number[] = [];
  for (let index = 0; index < held.length; index++) {
    if (held[index] && !isLive[index]) {
      held[index] = 0;
      releases.push(index);
    }
  }
  return { delta: { upserts, releases, order }, held, live };
};

let nextGeneration = 0;
let nextSessionId = 0;

// Main-thread half of the delta protocol. Each receiver (the worker, the
// in-thread engine) has its own baseline, so either can be (re)seeded alone.
export class GraphLayoutSession {
  readonly id = nextSessionId++;
  private generation = nextGeneration++;
  private sourceKey: unknown = undefined;
  private hasSource = false;
  private revisionTable = new InternTable();
  private edgeOnlyTable = new InternTable();
  private compactPending = false;
  private receivers: Record<string, IReceiverState | undefined> =
    Object.create(null);

  private resetTables() {
    this.revisionTable = new InternTable();
    this.edgeOnlyTable = new InternTable();
    this.receivers = Object.create(null);
  }

  forceReset(receiver: string): void {
    this.receivers[receiver] = undefined;
  }

  // False until a message to the receiver has seeded it, and after forceReset.
  isSeeded(receiver: string): boolean {
    return this.receivers[receiver] !== undefined;
  }

  message(
    receiver: string,
    sourceKey: unknown,
    data: ILayoutData,
    params: ILayoutBuildParams,
    previousPositions: ILayoutBuildMessage["previousPositions"]
  ): { message: Omit<ILayoutBuildMessage, "id">; table: IRevisionTable } {
    if (!this.hasSource || !Object.is(this.sourceKey, sourceKey)) {
      this.hasSource = true;
      this.sourceKey = sourceKey;
      this.generation = nextGeneration++;
      this.resetTables();
    } else if (this.compactPending) {
      this.resetTables();
    }
    this.compactPending = false;

    const previous = this.receivers[receiver];
    const reset = previous?.generation !== this.generation;
    const state: IReceiverState = reset
      ? {
          generation: this.generation,
          heldRevisions: new Uint8Array(0),
          heldEdgeOnly: new Uint8Array(0),
        }
      : (previous as IReceiverState);

    const revisionTable = this.revisionTable;
    const revisions = keyedDelta(
      revisionTable,
      data.revisions.map((revision) => [revision.revision, revision]),
      state.heldRevisions
    );
    state.heldRevisions = revisions.held;
    let edgeOnly: ReturnType<typeof keyedDelta> | null = null;
    if (data.edgeOnlyRevisions) {
      edgeOnly = keyedDelta(
        this.edgeOnlyTable,
        Object.entries(data.edgeOnlyRevisions),
        state.heldEdgeOnly
      );
      state.heldEdgeOnly = edgeOnly.held;
    } else {
      // The receiver drops its edge-only table on null, so a record that
      // returns later is sent whole.
      state.heldEdgeOnly = new Uint8Array(0);
    }
    const message: Omit<ILayoutBuildMessage, "id"> = {
      type: "build",
      session: this.id,
      generation: this.generation,
      reset,
      revisions: revisions.delta,
      edgeOnlyRevisions: edgeOnly?.delta ?? null,
      params,
      previousPositions,
    };
    if (reset || state.branches !== data.branches) {
      message.branches = data.branches;
      state.branches = data.branches;
    }
    if (reset || state.archivedBranches !== data.archivedBranches) {
      message.archivedBranches = { value: data.archivedBranches };
      state.archivedBranches = data.archivedBranches;
    }
    this.receivers[receiver] = state;

    const tooSparse = (table: InternTable, live: number) =>
      table.keys.length > 2 * live + COMPACTION_SLACK;
    this.compactPending =
      tooSparse(revisionTable, revisions.live) ||
      (edgeOnly !== null && tooSparse(this.edgeOnlyTable, edgeOnly.live));
    return { message, table: revisionTable };
  }
}
