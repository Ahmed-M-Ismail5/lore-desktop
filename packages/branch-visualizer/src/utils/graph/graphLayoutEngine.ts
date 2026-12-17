// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { compactTransferList, encodeLayout } from "./compactLayout";
import { buildGraphLayout } from "./graphLayout";

import type { ICompactLayout, ILayoutSummary } from "./compactLayout";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { ICurrentUser } from "../../state/selectors/selectUsers";
import type { IRevisionData } from "../../state/slices/revisionsSlice";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

export interface ILayoutBuildParams {
  currentUser: ICurrentUser | null;
  revealedArchivedBranchIds?: string[];
  syncedBranchId: string | null;
  currentRevisionId: string | null;
  reuseLanes: boolean;
  anchorNodeId?: string;
  labelInterval: number;
}

export interface IKeyedDelta {
  // [table index, record key, revision]; the key is the edge-only record key.
  upserts: [number, string, IRevisionData][];
  releases: number[];
  order: Int32Array;
}

export interface ILayoutBuildMessage {
  type: "build";
  id: number;
  // One engine per session: several visualizers can share a worker.
  session: number;
  generation: number;
  // A reset replaces the receiver's tables with exactly what this message holds.
  reset: boolean;
  revisions: IKeyedDelta;
  // null: the hook passed no edge-only record; the receiver drops its table.
  edgeOnlyRevisions: IKeyedDelta | null;
  // Present only when changed since the last message to this receiver.
  branches?: IBranchListEntry[];
  archivedBranches?: {
    value: Record<string, LoreBranchListEntryEventData> | undefined;
  };
  params: ILayoutBuildParams;
  previousPositions: { version: number } | { inline: Record<string, number> };
}

export interface ILayoutAppliedMessage {
  type: "applied";
  session: number;
  version: number;
}

export interface ILayoutDisposeMessage {
  type: "dispose";
  session: number;
}

export type TLayoutRequest =
  | ILayoutBuildMessage
  | ILayoutAppliedMessage
  | ILayoutDisposeMessage;

export type TLayoutResponse =
  | {
      type: "layout";
      id: number;
      generation: number;
      version: number;
      compact: ICompactLayout;
      summary: ILayoutSummary;
    }
  | { type: "superseded"; id: number }
  // The receiver lacks the state or position version the message builds on;
  // the sender resends a reset with inline positions.
  | { type: "resync"; id: number }
  | { type: "error"; id: number; error: string };

// Retained position versions beyond the applied one; bounds worker memory when
// the main thread stops applying (unmounted, stale generation).
export const MAX_RETAINED_POSITION_VERSIONS = 4;

interface IKeyedEntry {
  key: string;
  revision: IRevisionData;
}

interface IEngineState {
  generation: number;
  revisions: (IKeyedEntry | undefined)[];
  edgeOnly: (IKeyedEntry | undefined)[];
  revisionOrder: Int32Array;
  edgeOnlyOrder: Int32Array | null;
  branches: IBranchListEntry[];
  archivedBranches: Record<string, LoreBranchListEntryEventData> | undefined;
}

interface IRetainedPositions {
  version: number;
  ids: string[];
  x: Float64Array;
}

const applyKeyedDelta = (
  table: (IKeyedEntry | undefined)[],
  delta: IKeyedDelta
) => {
  for (const [index, key, revision] of delta.upserts) {
    table[index] = { key, revision };
  }
  for (const index of delta.releases) table[index] = undefined;
};

export interface IEngineResult {
  response: TLayoutResponse;
  transfer: ArrayBuffer[];
}

// Holds the layout inputs between builds so each request carries only what
// changed. Pure and synchronous: the worker host and the in-thread fallback
// both drive it.
export class GraphLayoutEngine {
  private state: IEngineState | null = null;
  private retained: IRetainedPositions[] = [];
  private appliedVersion = -1;
  private nextVersion = 0;

  retainedVersions(): number[] {
    return this.retained.map((entry) => entry.version);
  }

  markApplied(version: number): void {
    if (version <= this.appliedVersion) return;
    this.appliedVersion = version;
    this.retained = this.retained.filter((entry) => entry.version >= version);
  }

  // Applies the message's inputs; false when it builds on state this engine
  // does not hold.
  applyDelta(message: ILayoutBuildMessage): boolean {
    if (message.reset) {
      this.state = {
        generation: message.generation,
        revisions: [],
        edgeOnly: [],
        revisionOrder: new Int32Array(0),
        edgeOnlyOrder: null,
        branches: [],
        archivedBranches: undefined,
      };
    }
    const state = this.state;
    if (!state || state.generation !== message.generation) return false;
    applyKeyedDelta(state.revisions, message.revisions);
    state.revisionOrder = message.revisions.order;
    if (message.edgeOnlyRevisions) {
      applyKeyedDelta(state.edgeOnly, message.edgeOnlyRevisions);
      state.edgeOnlyOrder = message.edgeOnlyRevisions.order;
    } else {
      state.edgeOnly = [];
      state.edgeOnlyOrder = null;
    }
    if (message.branches) state.branches = message.branches;
    if (message.archivedBranches) {
      state.archivedBranches = message.archivedBranches.value;
    }
    return true;
  }

  build(message: ILayoutBuildMessage): IEngineResult {
    const { id } = message;
    const resync = { response: { type: "resync" as const, id }, transfer: [] };
    if (!this.applyDelta(message)) return resync;
    const state = this.state as IEngineState;
    const positions = this.positionsFor(message.previousPositions);
    if (!positions) return resync;

    const indexOf = new Map<IRevisionData, number>();
    const revisions: IRevisionData[] = new Array(state.revisionOrder.length);
    state.revisionOrder.forEach((index, i) => {
      const entry = state.revisions[index] as IKeyedEntry;
      revisions[i] = entry.revision;
      indexOf.set(entry.revision, index);
    });
    let edgeOnly: Record<string, IRevisionData> | undefined;
    if (state.edgeOnlyOrder) {
      edgeOnly = Object.create(null) as Record<string, IRevisionData>;
      for (const index of state.edgeOnlyOrder) {
        const entry = state.edgeOnly[index] as IKeyedEntry;
        edgeOnly[entry.key] = entry.revision;
      }
    }

    const { params } = message;
    const layout = buildGraphLayout(
      revisions,
      state.branches,
      params.currentUser,
      edgeOnly,
      positions,
      state.archivedBranches,
      params.revealedArchivedBranchIds,
      params.syncedBranchId,
      params.currentRevisionId,
      { reuseLanes: params.reuseLanes, anchorNodeId: params.anchorNodeId }
    );
    const encoded = encodeLayout(
      layout,
      (revision) => indexOf.get(revision) as number,
      state.branches.length,
      params.labelInterval
    );
    const version = this.nextVersion++;
    this.retain({ version, ...encoded.positions });
    return {
      response: {
        type: "layout",
        id,
        generation: message.generation,
        version,
        compact: encoded.compact,
        summary: encoded.summary,
      },
      transfer: compactTransferList(encoded.compact),
    };
  }

  private retain(entry: IRetainedPositions) {
    this.retained.push(entry);
    const unapplied = this.retained.filter(
      (retained) => retained.version > this.appliedVersion
    );
    if (unapplied.length > MAX_RETAINED_POSITION_VERSIONS) {
      const oldest = unapplied[0];
      this.retained = this.retained.filter((retained) => retained !== oldest);
    }
  }

  private positionsFor(
    previous: ILayoutBuildMessage["previousPositions"]
  ): Record<string, number> | null {
    if ("inline" in previous) return previous.inline;
    const entry = this.retained.find(
      (retained) => retained.version === previous.version
    );
    if (!entry) return null;
    // Keys are revision ids or `label:`-prefixed ids, never prototype names.
    const positions: Record<string, number> = Object.create(null);
    entry.ids.forEach((nodeId, slot) => {
      positions[nodeId] = entry.x[slot];
    });
    return positions;
  }
}
