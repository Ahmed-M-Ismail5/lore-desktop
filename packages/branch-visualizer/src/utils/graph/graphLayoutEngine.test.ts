// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";
import { describe, expect, it } from "vitest";

import {
  generateSyntheticHistory,
  streamingSteps,
} from "./__tests__/graphLayoutEquivalence.fixture";
import {
  GraphLayoutEngine,
  MAX_RETAINED_POSITION_VERSIONS,
} from "./graphLayoutEngine";
import { GraphLayoutSession } from "./graphLayoutSession";
import { createGraphView, materializeGraphView } from "./graphView";

import type { ILayoutBuildMessage } from "./graphLayoutEngine";
import type { ILayoutData } from "./graphLayoutSession";
import type { IRevisionMetadata } from "../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../state/selectors/selectBranches";
import type { IRevisionData } from "../../state/slices/revisionsSlice";

const ROOT = "0".repeat(64);
const main = {
  id: "main",
  name: "main",
  displayName: "main",
  location: LoreBranchLocation.REMOTE,
  category: "default",
  latest: "",
  stack: [],
  creator: "u",
  created: 1,
  isCurrent: true,
  archived: false,
} as IBranchListEntry;

const revision = (id: string, parent: string, timestamp: number) =>
  ({
    revision: id,
    revisionNumber: timestamp,
    parent: [parent, ROOT],
    metadata: { branch: "main", timestamp } as IRevisionMetadata,
  }) as IRevisionData;

const a = revision("a", ROOT, 1);
const b = revision("b", "a", 2);
const c = revision("c", "b", 3);

const params = {
  currentUser: null,
  syncedBranchId: null,
  currentRevisionId: null,
  reuseLanes: false,
  labelInterval: 1200,
};

const message = (
  session: GraphLayoutSession,
  data: ILayoutData,
  previousPositions: ILayoutBuildMessage["previousPositions"] = { inline: {} },
  sourceKey: unknown = "repo"
) => {
  const built = session.message(
    "worker",
    sourceKey,
    data,
    params,
    previousPositions
  );
  return { ...built, message: { ...built.message, id: 0 } };
};

const nodeIds = (
  engine: GraphLayoutEngine,
  built: ReturnType<typeof message>,
  data: ILayoutData
) => {
  const { response } = engine.build(built.message);
  if (response.type !== "layout") throw new Error(response.type);
  const view = createGraphView(
    response.compact,
    response.summary,
    data.branches,
    built.table,
    response.version,
    "worker"
  );
  return Object.keys(materializeGraphView(view).nodes).filter(
    (id) => !id.startsWith("label:")
  );
};

describe("GraphLayoutEngine", () => {
  it("caps the position versions it retains while none is applied", () => {
    const engine = new GraphLayoutEngine();
    const session = new GraphLayoutSession();
    for (let i = 0; i < MAX_RETAINED_POSITION_VERSIONS * 3; i++) {
      engine.build(
        message(session, { revisions: [a], branches: [main] }).message
      );
    }
    expect(engine.retainedVersions()).toHaveLength(
      MAX_RETAINED_POSITION_VERSIONS
    );
    expect(engine.retainedVersions().at(-1)).toBe(
      MAX_RETAINED_POSITION_VERSIONS * 3 - 1
    );
  });

  it("keeps the applied version and newer ones, and drops older ones when told", () => {
    const engine = new GraphLayoutEngine();
    const session = new GraphLayoutSession();
    for (let i = 0; i < 3; i++) {
      engine.build(
        message(session, { revisions: [a], branches: [main] }).message
      );
    }
    engine.markApplied(1);
    expect(engine.retainedVersions()).toEqual([1, 2]);
    for (let i = 0; i < MAX_RETAINED_POSITION_VERSIONS * 2; i++) {
      engine.build(
        message(session, { revisions: [a], branches: [main] }).message
      );
    }
    expect(engine.retainedVersions()[0]).toBe(1);
    expect(engine.retainedVersions()).toHaveLength(
      MAX_RETAINED_POSITION_VERSIONS + 1
    );
  });

  it("asks for a resync when the position version it builds on was dropped", () => {
    const engine = new GraphLayoutEngine();
    const session = new GraphLayoutSession();
    const data = { revisions: [a], branches: [main] };
    engine.build(message(session, data).message);
    for (let i = 0; i < MAX_RETAINED_POSITION_VERSIONS; i++) {
      engine.build(message(session, data).message);
    }
    expect(
      engine.build(message(session, data, { version: 0 }).message).response
    ).toEqual({ type: "resync", id: 0 });
  });

  it("asks for a resync when a delta's generation does not match its state", () => {
    const engine = new GraphLayoutEngine();
    const first = new GraphLayoutSession();
    const second = new GraphLayoutSession();
    const data = { revisions: [a], branches: [main] };
    message(first, data);
    engine.build(message(second, data).message);
    expect(engine.build(message(first, data).message).response.type).toBe(
      "resync"
    );
  });

  it("drops removed revisions from its copy and takes them back when they return", () => {
    const engine = new GraphLayoutEngine();
    const session = new GraphLayoutSession();
    const all = { revisions: [a, b, c], branches: [main] };
    const shrunk = { revisions: [a, c], branches: [main] };

    expect(nodeIds(engine, message(session, all), all)).toEqual([
      "a",
      "b",
      "c",
    ]);

    const removal = message(session, shrunk);
    expect(removal.message.revisions.upserts).toEqual([]);
    expect(removal.message.revisions.releases).toHaveLength(1);
    expect(nodeIds(engine, removal, shrunk)).toEqual(["a", "c"]);
    const held = (
      engine as unknown as {
        state: { revisions: ({ revision: IRevisionData } | undefined)[] };
      }
    ).state.revisions;
    expect(held.filter(Boolean).map((entry) => entry!.revision)).toEqual([
      a,
      c,
    ]);

    const back = message(session, all);
    expect(back.message.revisions.upserts.map(([, , rev]) => rev)).toEqual([b]);
    expect(nodeIds(engine, back, all)).toEqual(["a", "b", "c"]);
  });

  it("sends only new and replaced revisions, and the whole set after a source change", () => {
    const session = new GraphLayoutSession();
    const branches = [main];
    message(session, { revisions: [a, b], branches });
    const replaced = { ...b };
    const next = message(session, {
      revisions: [a, replaced, c],
      branches,
    });
    expect(next.message.reset).toBe(false);
    expect(next.message.branches).toBeUndefined();
    expect(next.message.revisions.upserts.map(([, , rev]) => rev)).toEqual([
      replaced,
      c,
    ]);
    const other = message(
      session,
      { revisions: [a, replaced, c], branches },
      { inline: {} },
      "other-repo"
    );
    expect(other.message.reset).toBe(true);
    expect(other.message.revisions.upserts).toHaveLength(3);
  });
});

describe("optional inputs that disappear and return", () => {
  const history = generateSyntheticHistory({
    branchCount: 300,
    revisionsPerBranch: 6,
    seed: 11,
  });
  const [, , , full] = streamingSteps(history, 4);
  const revealable = history.revealableArchivedIds;
  const revealedRevisions = (ids: string[]) =>
    [
      ...full.revisions,
      ...ids.flatMap((id) => history.revisionsByBranch[id]),
    ].sort((x, y) => x.metadata.timestamp - y.metadata.timestamp);
  // A replacement holds fresh objects and a different subset of entries.
  const replacedEdgeOnly = () => {
    const record: Record<string, IRevisionData> = Object.create(null);
    Object.entries(full.edgeOnlyRevisions).forEach(([key, value], i) => {
      if (i % 3 !== 0) record[key] = { ...value };
    });
    return record;
  };
  const replacedArchived = () => {
    const record: typeof full.archivedBranches = Object.create(null);
    Object.entries(full.archivedBranches).forEach(([key, value], i) => {
      if (i % 2 === 0) record[key] = { ...value };
    });
    return record;
  };

  interface IStep {
    data: ILayoutData;
    revealedArchivedBranchIds?: string[];
  }
  const base = (): ILayoutData => ({
    revisions: full.revisions,
    branches: full.branches,
    edgeOnlyRevisions: full.edgeOnlyRevisions,
    archivedBranches: full.archivedBranches,
  });

  const render = (
    session: GraphLayoutSession,
    engine: GraphLayoutEngine,
    step: IStep
  ) => {
    const { message: built, table } = session.message(
      "worker",
      "repo",
      step.data,
      {
        ...params,
        syncedBranchId: "main-id",
        revealedArchivedBranchIds: step.revealedArchivedBranchIds,
      },
      { inline: {} }
    );
    const { response } = engine.build(structuredClone({ ...built, id: 0 }));
    if (response.type !== "layout") throw new Error(response.type);
    const view = createGraphView(
      response.compact,
      response.summary,
      step.data.branches,
      table,
      response.version,
      "worker"
    );
    return { whole: materializeGraphView(view), summary: view.summary };
  };

  const expectMatchesFreshBuild = (steps: IStep[]) => {
    const session = new GraphLayoutSession();
    const engine = new GraphLayoutEngine();
    const graphs = steps.map((step, index) => {
      const incremental = render(session, engine, step);
      const fresh = render(
        new GraphLayoutSession(),
        new GraphLayoutEngine(),
        step
      );
      expect(incremental.whole, `step ${index}`).toStrictEqual(fresh.whole);
      expect(incremental.summary, `step ${index}`).toEqual(fresh.summary);
      return incremental.whole;
    });
    // Each transition changes the graph, so a stale table would show.
    for (let i = 1; i < graphs.length; i++) {
      expect(graphs[i], `step ${i}`).not.toEqual(graphs[i - 1]);
    }
  };

  it("edge-only revisions: present, absent, present, replaced", () => {
    expectMatchesFreshBuild([
      { data: base() },
      { data: { ...base(), edgeOnlyRevisions: undefined } },
      { data: base() },
      { data: { ...base(), edgeOnlyRevisions: replacedEdgeOnly() } },
    ]);
  });

  it("archived branches: present, absent, present, replaced", () => {
    const revealed = [revealable[0]];
    const step = (
      archivedBranches: ILayoutData["archivedBranches"]
    ): IStep => ({
      data: {
        ...base(),
        revisions: revealedRevisions(revealed),
        archivedBranches,
      },
      revealedArchivedBranchIds: revealed,
    });
    expectMatchesFreshBuild([
      step(full.archivedBranches),
      step(undefined),
      step(full.archivedBranches),
      step(replacedArchived()),
    ]);
  });

  it("revealed archived branches: present, absent, present, replaced", () => {
    const step = (ids: string[] | undefined): IStep => ({
      data: { ...base(), revisions: revealedRevisions(ids ?? []) },
      revealedArchivedBranchIds: ids,
    });
    expectMatchesFreshBuild([
      step([revealable[0]]),
      step(undefined),
      step([revealable[0]]),
      step([revealable[1]]),
    ]);
  });
});
