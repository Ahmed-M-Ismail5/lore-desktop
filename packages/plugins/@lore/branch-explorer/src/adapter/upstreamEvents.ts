// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Event-object builders for the visualizer bundle's IpcProvider channel.
// The bundle's reducer matches on `{tag, tagName, data}` envelopes; each
// function here returns a fully-formed envelope ready to be handed to the
// adapter's emit sink.
//
// Pure — no I/O, no state, no logging. Inputs are the host's typed DTOs
// (Branch, Revision), outputs are the bundle's expected payload shapes.

import {
  BRANCH_INFO_TAG,
  BRANCH_LIST_BEGIN_TAG,
  BRANCH_LIST_END_TAG,
  BRANCH_LIST_ENTRY_TAG,
  COMPLETE_TAG,
  METADATA_TAG,
  REVISION_HISTORY_ENTRY_TAG,
  type LocationCode,
} from "./upstreamTags";

import type { Branch, Revision } from "@lore-vcs/desktop-plugins-sdk";

export interface UpstreamEvent {
  tag: number;
  tagName: string;
  data: unknown;
}

export function branchListBegin(location: LocationCode): UpstreamEvent {
  return {
    tag: BRANCH_LIST_BEGIN_TAG,
    tagName: "branchListBegin",
    data: { location },
  };
}

export function branchListEntry(
  b: Branch,
  location: LocationCode
): UpstreamEvent {
  return {
    tag: BRANCH_LIST_ENTRY_TAG,
    tagName: "branchListEntry",
    data: {
      id: b.id,
      name: b.name,
      location,
      category: b.category ?? "personal",
      stack: b.stack ?? [],
      latest: b.latest ?? "",
      creator: b.creator ?? "",
      created: b.created ?? 0,
      isCurrent: b.isCurrent,
      archived: b.archived,
    },
  };
}

export function branchListEnd(
  location: LocationCode,
  count: number
): UpstreamEvent {
  return {
    tag: BRANCH_LIST_END_TAG,
    tagName: "branchListEnd",
    data: { location, count },
  };
}

// BRANCH_INFO envelope — mirrors the upstream LoreBranchInfoEventData
// shape: `parent`/`branchPoint` come from `stack[0]`, `latest`/
// `latestRemote` mirror based on the branch's location.
export function branchInfo(b: Branch): UpstreamEvent {
  const sp = b.stack && b.stack.length > 0 ? b.stack[0] : null;
  return {
    tag: BRANCH_INFO_TAG,
    tagName: "branchInfo",
    data: {
      id: b.id,
      name: b.name,
      category: b.category ?? "personal",
      latest: b.location === "local" ? (b.latest ?? "") : "",
      latestRemote: b.location === "remote" ? (b.latest ?? "") : "",
      parent: sp ? sp.branch : "",
      branchPoint: sp ? sp.revision : "",
      stack: b.stack ?? [],
      creator: b.creator ?? "",
      created: b.created ?? 0,
    },
  };
}

// Branch the host no longer lists, answered with the category it had when
// last listed; no heads, so no lane is drawn.
export function unlistedBranchInfo(
  id: string,
  category: string
): UpstreamEvent {
  return {
    tag: BRANCH_INFO_TAG,
    tagName: "branchInfo",
    data: {
      id,
      name: id,
      category,
      latest: "",
      latestRemote: "",
      parent: "",
      branchPoint: "",
      stack: [],
      creator: "",
      created: 0,
    },
  };
}

export interface RevisionEntryFields {
  revision: string;
  revisionNumber: number;
  parent: readonly [string, string];
}

export function revisionHistoryEntry(
  fields: RevisionEntryFields
): UpstreamEvent {
  return {
    tag: REVISION_HISTORY_ENTRY_TAG,
    tagName: "revisionHistoryEntry",
    data: {
      revision: fields.revision,
      revisionNumber: fields.revisionNumber,
      parent: fields.parent,
    },
  };
}

function revisionMetadata(key: string, value: unknown): UpstreamEvent {
  return {
    tag: METADATA_TAG,
    tagName: "metadata",
    data: { key, value: { data: value } },
  };
}

export function complete(status?: number): UpstreamEvent {
  return {
    tag: COMPLETE_TAG,
    tagName: "complete",
    data: status !== undefined ? { status } : {},
  };
}

// Verbatim passthrough of every metadata key on the Revision. Hand-
// picking a fixed key list under-emits: the bundle reads keys like
// `metadata["restored-from"]` and `metadata["promoted-from"]` to detect
// revert / cherry-pick revisions for dashed-edge rendering, so dropping
// them breaks that path. The bundle ignores keys it doesn't recognize,
// so over-emission is safe.
export function revisionMetadataSequence(
  r: Revision
): readonly UpstreamEvent[] {
  return Object.entries(r.metadata).map(([key, value]) =>
    revisionMetadata(key, value)
  );
}
