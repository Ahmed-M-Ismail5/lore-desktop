// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation } from "@lore-vcs/sdk/types/enums";

import { BranchCategory } from "../../../types/types";
import { isPersonal } from "../../isPersonal";
import { collectRewoundRevisionIds } from "../collectRewoundRevisionIds";
import {
  CURRENT_PERSONAL_BRANCH_NODE_RADIUS,
  ELLIPSIS,
  NODE_DISTANCE,
  NODE_RADIUS,
  PERSONAL_BRANCH_NODE_RADIUS,
} from "../constants";
import {
  ARCHIVED_LINEAGE_HEX,
  PERSONAL_BRANCH_HEX,
  REWIND_EDGE_HEX,
  stringToColor,
} from "../getColorFromString";
import { getDashArray } from "../getDashArray";
import { buildGraphLayout, computeLabelPlacements } from "../graphLayout";
import { labelKey } from "./appearanceCache";

import type { IRevisionMetadata } from "../../../state/actions/revisionHistory";
import type { IBranchListEntry } from "../../../state/selectors/selectBranches";
import type { IRevisionData } from "../../../state/slices/revisionsSlice";
import type { IResolvedUser } from "../../../state/slices/usersSlice";
import type { HexColor } from "../getColorFromString";
import type { IRenderEdge, IRenderLabelPlacement } from "../renderTypes";
import type { IAppearanceLayout } from "./appearanceCache";
import type { LoreBranchListEntryEventData } from "@lore-vcs/sdk/types/events";

export type TTranslate = (key: string, options?: { name: string }) => string;

export interface IBranchColorEntry {
  branch: IBranchListEntry;
  color: HexColor;
}

export interface IAppearanceContext {
  branchesWithColorById: Record<string, IBranchColorEntry>;
  otherUsersPersonalBranchIds: Record<string, true>;
  trackedBranchId: string | null;
  currentBranchId: string | null;
  syncedBranchId: string | null;
  viewedBranchId: string | null;
  currentUserId: string | null;
  currentRevisionId: string | null;
  rewoundRevisionId: string | null;
  skippedRevisionIds: Set<string>;
  rewoundRevisionIds: Set<string>;
  pushedRevisionsMap: Record<string, boolean>;
  revisionUserDataById: Record<string, { initial: string; color: HexColor }>;
  revealedArchivedBranchIds: Record<string, true>;
  archivedBranches: Record<string, LoreBranchListEntryEventData>;
  users: Record<string, IResolvedUser>;
  menuEnabled: boolean;
  switchEnabled: boolean;
  selectEnabled: boolean;
  selectedRevisionId: string | null;
  t: TTranslate;
}

export interface IExpectedEdge {
  color: HexColor;
  thickness: number;
  dash: string | null;
  tooltip: string | string[] | null;
  interactive: boolean;
  clickable: boolean;
}

export interface IExpectedNode {
  color: HexColor;
  radius: number;
  text: string | undefined;
  innerColor: HexColor | undefined;
  isPushed: boolean | undefined;
  showDot: boolean;
  showRewindIcon: boolean;
  interactive: boolean;
  selected: boolean;
  shape: "circle" | "pill";
}

export interface IExpectedLabel {
  displayedName: string;
  color: HexColor;
  contrastText: boolean;
  isRevealedArchived: boolean;
  showSyncedCheck: boolean;
}

export const FIXTURE_LABEL_INTERVAL = NODE_DISTANCE;

const ME = "me";
const OTHER = "other2";
const GHOST = "ghost";

const MAIN_HEX = stringToColor("main");
const FEATURE_T_HEX = stringToColor("feature-t");
const FEATURE_U_HEX = stringToColor("feature-u");
const ME_HEX = stringToColor(ME);
const OTHER_HEX = stringToColor(OTHER);

const PERSONAL_ME_DISPLAY_NAME = "Me+pers";
const PERSONAL_OTHER_DISPLAY_NAME = "[Unknown user]+othr";

export const translate: TTranslate = (key, options) =>
  key === "archive.displayName" ? `archived_${options?.name ?? ""}` : key;

export const makeBranch = (
  overrides: Partial<IBranchListEntry> & { id: string; name: string }
): IBranchListEntry => ({
  location: LoreBranchLocation.LOCAL,
  category: "",
  latest: "",
  stack: [],
  creator: ME,
  created: 1000,
  isCurrent: false,
  displayName: overrides.name,
  archived: false,
  ...overrides,
});

export const makeRevision = (
  revision: string,
  branch: string,
  timestamp: number,
  parent: [string, string] = ["", ""],
  author = ME,
  extraMetadata: Partial<IRevisionMetadata> = {}
): IRevisionData =>
  ({
    revision,
    revisionNumber: timestamp,
    parent,
    metadata: {
      branch,
      timestamp,
      message: `rev ${revision}`,
      "committed-by": author,
      "created-by": author,
      "reviewed-by": "",
      "merged-by": "",
      "change-request": "",
      "status-checks": "",
      ...extraMetadata,
    } as IRevisionMetadata,
  }) as IRevisionData;

const archivedEntry = (
  overrides: Partial<LoreBranchListEntryEventData> & {
    id: string;
    name: string;
  }
): LoreBranchListEntryEventData => ({
  location: LoreBranchLocation.REMOTE,
  category: "",
  latest: "",
  stack: [],
  creator: ME,
  created: 1000,
  isCurrent: false,
  archived: true,
  ...overrides,
});

const buildBranches = (featureTCreated: number, featureUCreated: number) => [
  makeBranch({ id: "main", name: "main", latest: "r4", created: 1000 }),
  makeBranch({
    id: "feature-t",
    name: "feature-t",
    latest: "t3",
    stack: [{ branch: "main", revision: "r1" }],
    created: featureTCreated,
  }),
  makeBranch({
    id: "feature-u",
    name: "feature-u",
    latest: "u1",
    stack: [{ branch: "main", revision: "r2" }],
    created: featureUCreated,
  }),
  makeBranch({
    id: "personal-me",
    name: "personal-me",
    displayName: PERSONAL_ME_DISPLAY_NAME,
    category: BranchCategory.PERSONAL,
    latest: "pm2",
    stack: [{ branch: "main", revision: "r2" }],
    created: 4000,
    isCurrent: true,
  }),
  makeBranch({
    id: "personal-other",
    name: "personal-other",
    displayName: PERSONAL_OTHER_DISPLAY_NAME,
    category: BranchCategory.PERSONAL,
    latest: "po2",
    stack: [{ branch: "main", revision: "r1" }],
    created: 5000,
    creator: GHOST,
  }),
];

const archivedBranches: Record<string, LoreBranchListEntryEventData> = {
  "personal-archived-other": archivedEntry({
    id: "personal-archived-other",
    name: "personal-archived-other",
    category: BranchCategory.PERSONAL,
    latest: "pa3",
    stack: [{ branch: "main", revision: "r1" }],
    created: 6000,
    creator: OTHER,
  }),
  "old-archived": archivedEntry({
    id: "old-archived",
    name: "old-archived",
    latest: "oa3",
    stack: [{ branch: "main", revision: "r1" }],
    created: 7000,
  }),
  "hidden-x": archivedEntry({
    id: "hidden-x",
    name: "hidden-x",
    latest: "x1",
    stack: [{ branch: "main", revision: "r2" }],
    created: 8000,
  }),
};

const toLookup = (ids: string[]): Record<string, true> => {
  const lookup: Record<string, true> = Object.create(null);
  for (const id of ids) lookup[id] = true;
  return lookup;
};

const revealedArchivedBranchIdList = [
  "personal-archived-other",
  "old-archived",
];
const revealedArchivedBranchIds = toLookup(revealedArchivedBranchIdList);

const revisions: IRevisionData[] = [
  makeRevision("r1", "main", 1),
  makeRevision("po1", "personal-other", 2, ["r1", ""], GHOST),
  makeRevision("pa1", "personal-archived-other", 3, ["r1", ""], OTHER),
  makeRevision("oa1", "old-archived", 4, ["r1", ""]),
  makeRevision("t1", "feature-t", 5, ["r1", ""]),
  makeRevision("r2", "main", 6, ["r1", ""]),
  makeRevision("x1", "hidden-x", 7, ["r2", ""]),
  makeRevision("pm1", "personal-me", 8, ["r2", ""]),
  makeRevision("u1", "feature-u", 9, ["r2", ""]),
  makeRevision("pa2", "personal-archived-other", 10, ["pa1", ""], OTHER),
  makeRevision("oa2", "old-archived", 11, ["oa1", ""]),
  makeRevision("r3", "main", 12, ["r2", ""]),
  makeRevision("t2", "feature-t", 13, ["t1", "r3"]),
  makeRevision("pa3", "personal-archived-other", 14, ["pa2", ""], OTHER),
  makeRevision("oa3", "old-archived", 15, ["oa2", ""]),
  makeRevision("r4", "main", 16, ["r3", ""], ME, { "restored-from": "r2" }),
  makeRevision("pm2", "personal-me", 17, ["pm1", "r4"]),
  makeRevision("t3", "feature-t", 18, ["t2", "x1"]),
  makeRevision("po2", "personal-other", 19, ["po1", ""], GHOST),
];

const users: Record<string, IResolvedUser> = {
  [ME]: { name: "Me" },
  [OTHER]: { name: "Other Two" },
};

const currentUser = { id: ME, name: "Me" };

const buildLayout = (branches: IBranchListEntry[]) =>
  buildGraphLayout(
    revisions,
    branches,
    currentUser,
    undefined,
    undefined,
    archivedBranches,
    revealedArchivedBranchIdList,
    "main",
    "r4"
  );

const colorFor = (branch: IBranchListEntry): HexColor =>
  branch.id in revealedArchivedBranchIds
    ? ARCHIVED_LINEAGE_HEX
    : isPersonal(branch)
      ? PERSONAL_BRANCH_HEX
      : stringToColor(branch.id);

const buildBranchesWithColorById = (
  layoutBranches: IBranchListEntry[]
): Record<string, IBranchColorEntry> => {
  const result: Record<string, IBranchColorEntry> = Object.create(null);
  for (const branch of layoutBranches) {
    result[branch.id] = { branch, color: colorFor(branch) };
  }
  return result;
};

const revisionUserDataById: Record<
  string,
  { initial: string; color: HexColor }
> = Object.create(null);
for (const revision of revisions) {
  const author = revision.metadata["created-by"];
  if (author === ME) {
    revisionUserDataById[revision.revision] = { initial: "M", color: ME_HEX };
  } else if (author === OTHER) {
    revisionUserDataById[revision.revision] = {
      initial: "O",
      color: OTHER_HEX,
    };
  }
}

const revisionsById: Record<string, IRevisionData> = Object.create(null);
for (const revision of revisions) {
  revisionsById[revision.revision] = revision;
}

const labelKeyFor = (
  labels: IRenderLabelPlacement[],
  branchId: string
): string => {
  const label = labels.find((candidate) => candidate.branchId === branchId);
  return label
    ? `${label.branchId}:${label.leftNodeId}`
    : `${branchId}:missing`;
};

const solid = (
  color: HexColor,
  thickness: number,
  tooltip: string | string[] | null,
  interactive = true,
  clickable = interactive
): IExpectedEdge => ({
  color,
  thickness,
  dash: null,
  tooltip,
  interactive,
  clickable,
});

const dashed = (
  color: HexColor,
  thickness: number,
  tooltip: string | string[] | null,
  interactive = true,
  clickable = interactive
): IExpectedEdge => ({
  color,
  thickness,
  dash: getDashArray(thickness),
  tooltip,
  interactive,
  clickable,
});

const node = (
  color: HexColor,
  radius: number,
  overrides: Partial<IExpectedNode> = {}
): IExpectedNode => ({
  color,
  radius,
  text: undefined,
  innerColor: undefined,
  isPushed: undefined,
  showDot: false,
  showRewindIcon: false,
  interactive: true,
  selected: false,
  shape: "circle",
  ...overrides,
});

const label = (
  displayedName: string,
  color: HexColor,
  overrides: Partial<IExpectedLabel> = {}
): IExpectedLabel => ({
  displayedName,
  color,
  contrastText: false,
  isRevealedArchived: false,
  showSyncedCheck: false,
  ...overrides,
});

const buildAppearanceLayout = (
  nodes: IAppearanceLayout["nodes"],
  edges: IRenderEdge[],
  labels: IRenderLabelPlacement[]
): IAppearanceLayout => {
  const edgesById: Record<string, IRenderEdge> = Object.create(null);
  for (const edge of edges) edgesById[edge.id] = edge;
  const labelsByKey: Record<string, IRenderLabelPlacement> =
    Object.create(null);
  for (const label of labels) labelsByKey[labelKey(label)] = label;
  return { nodes, edgesById, labelsByKey };
};

export const buildAppearanceFixture = () => {
  const branches = buildBranches(2000, 3000);
  const branchesSwapped = buildBranches(3000, 2000);
  const layout = buildLayout(branches);
  const layoutSwapped = buildLayout(branchesSwapped);
  const labels = computeLabelPlacements(
    layout.nodes,
    layout.branchLanes,
    layout.branches,
    FIXTURE_LABEL_INTERVAL
  );
  const labelsSwapped = computeLabelPlacements(
    layoutSwapped.nodes,
    layoutSwapped.branchLanes,
    layoutSwapped.branches,
    FIXTURE_LABEL_INTERVAL
  );
  const appearanceLayout = buildAppearanceLayout(
    layout.nodes,
    layout.edges,
    labels
  );
  const appearanceLayoutSwapped = buildAppearanceLayout(
    layoutSwapped.nodes,
    layoutSwapped.edges,
    labelsSwapped
  );
  const branchesWithColorById = buildBranchesWithColorById(layout.branches);

  const shared = {
    branchesWithColorById,
    otherUsersPersonalBranchIds: toLookup([
      "personal-other",
      "personal-archived-other",
    ]),
    currentUserId: ME,
    skippedRevisionIds: new Set(["r3"]),
    pushedRevisionsMap: { pm1: true },
    revisionUserDataById,
    revealedArchivedBranchIds,
    archivedBranches,
    users,
    menuEnabled: true,
    switchEnabled: true,
    selectEnabled: false,
    selectedRevisionId: null,
    viewedBranchId: null,
    t: translate,
  };

  const ctx: IAppearanceContext = {
    ...shared,
    trackedBranchId: "main",
    currentBranchId: "personal-me",
    syncedBranchId: null,
    currentRevisionId: "r4",
    rewoundRevisionId: null,
    rewoundRevisionIds: new Set<string>(),
  };

  const ctxRewound: IAppearanceContext = {
    ...shared,
    trackedBranchId: "feature-t",
    currentBranchId: "feature-t",
    syncedBranchId: null,
    currentRevisionId: "t1",
    rewoundRevisionId: "t1",
    rewoundRevisionIds: collectRewoundRevisionIds(
      "t3",
      "t1",
      "feature-t",
      revisionsById
    ),
  };

  const ctxSelected: IAppearanceContext = {
    ...ctx,
    selectedRevisionId: "t1",
  };

  const ctxSelectedOtherPersonal: IAppearanceContext = {
    ...ctx,
    selectedRevisionId: "po1",
  };

  const ctxSyncedBranch: IAppearanceContext = {
    ...ctx,
    currentBranchId: "feature-t",
    syncedBranchId: "feature-t",
  };

  const ctxSyncedRoot: IAppearanceContext = {
    ...ctx,
    currentBranchId: "main",
    syncedBranchId: "main",
  };

  const cases = {
    edges: {
      trackedSolid: "r2-r1",
      trackedRestoredFrom: "r3-r2",
      trackedRestoredTo: "r4-r3",
      archivedChain: "t3-r2",
      syncIntoPersonal: "pm2-r4",
      otherPersonal: "po2-po1",
      mergeIntoFeature: "t2-r3",
      featureSpine: "t1-label:feature-t",
      featureOrigin: "label:feature-t-r1",
      feature: "t2-t1",
      featureTip: "t3-t2",
      myPersonal: "pm2-pm1",
      myPersonalSpine: "pm1-label:personal-me",
      revealedArchivedPersonal: "pa2-pa1",
      revealedArchivedRegular: "oa2-oa1",
      featureUOrigin: "label:feature-u-r2",
    },
    nodes: {
      currentPersonal: "pm2",
      currentPersonalPushed: "pm1",
      otherPersonal: "po1",
      trackedRegular: "r1",
      mainSynced: "r4",
      feature: "t1",
      revealedArchivedPersonal: "pa1",
      revealedArchivedRegular: "oa1",
    },
    labels: {
      main: labelKeyFor(labels, "main"),
      featureT: labelKeyFor(labels, "feature-t"),
      myPersonal: labelKeyFor(labels, "personal-me"),
      otherPersonal: labelKeyFor(labels, "personal-other"),
      revealedArchivedPersonal: labelKeyFor(labels, "personal-archived-other"),
      revealedArchivedRegular: labelKeyFor(labels, "old-archived"),
    },
    permanentLabel: "label:feature-t",
    permanentLabelArchived: "label:old-archived",
    permanentLabelPendingCreator: "label:personal-other",
  };

  const allFalse = (keys: string[]): Record<string, boolean> =>
    Object.fromEntries(keys.map((key) => [key, false]));

  const expected = {
    syncedCheckBranch: {
      floating: {
        ...allFalse(Object.values(cases.labels)),
        [cases.labels.featureT]: true,
      } as Record<string, boolean>,
      permanent: {
        ...allFalse([
          cases.permanentLabelArchived,
          cases.permanentLabelPendingCreator,
        ]),
        [cases.permanentLabel]: true,
      } as Record<string, boolean>,
    },
    edges: {
      [cases.edges.trackedSolid]: solid(MAIN_HEX, 4, "main"),
      [cases.edges.trackedRestoredFrom]: dashed(REWIND_EDGE_HEX, 4, "main"),
      [cases.edges.trackedRestoredTo]: dashed(REWIND_EDGE_HEX, 4, "main"),
      [cases.edges.archivedChain]: dashed(
        ARCHIVED_LINEAGE_HEX,
        1,
        ["archived_hidden-x"],
        false
      ),
      [cases.edges.syncIntoPersonal]: dashed(MAIN_HEX, 4, null),
      [cases.edges.otherPersonal]: solid(
        PERSONAL_BRANCH_HEX,
        1,
        PERSONAL_OTHER_DISPLAY_NAME,
        false
      ),
      [cases.edges.mergeIntoFeature]: solid(MAIN_HEX, 4, "main"),
      [cases.edges.featureSpine]: solid(FEATURE_T_HEX, 2, "feature-t"),
      [cases.edges.featureOrigin]: solid(FEATURE_T_HEX, 2, "feature-t"),
      [cases.edges.feature]: solid(FEATURE_T_HEX, 2, "feature-t"),
      [cases.edges.featureTip]: solid(FEATURE_T_HEX, 2, "feature-t"),
      [cases.edges.myPersonal]: solid(
        PERSONAL_BRANCH_HEX,
        1,
        PERSONAL_ME_DISPLAY_NAME
      ),
      [cases.edges.myPersonalSpine]: solid(
        PERSONAL_BRANCH_HEX,
        1,
        PERSONAL_ME_DISPLAY_NAME
      ),
      [cases.edges.revealedArchivedPersonal]: solid(
        ARCHIVED_LINEAGE_HEX,
        1,
        "archived_personal-archived-other",
        false
      ),
      [cases.edges.revealedArchivedRegular]: solid(
        ARCHIVED_LINEAGE_HEX,
        2,
        "archived_old-archived"
      ),
      [cases.edges.featureUOrigin]: solid(FEATURE_U_HEX, 2, "feature-u"),
    } as Record<string, IExpectedEdge>,
    edgesRewound: {
      [cases.edges.featureTip]: dashed(REWIND_EDGE_HEX, 4, "feature-t"),
      [cases.edges.feature]: dashed(REWIND_EDGE_HEX, 4, "feature-t"),
      [cases.edges.featureSpine]: solid(FEATURE_T_HEX, 4, "feature-t"),
      [cases.edges.trackedSolid]: solid(MAIN_HEX, 2, "main"),
      [cases.edges.trackedRestoredFrom]: dashed(REWIND_EDGE_HEX, 2, "main"),
      [cases.edges.mergeIntoFeature]: solid(MAIN_HEX, 2, "main"),
    } as Record<string, IExpectedEdge>,
    nodes: {
      [cases.nodes.currentPersonal]: node(
        PERSONAL_BRANCH_HEX,
        CURRENT_PERSONAL_BRANCH_NODE_RADIUS,
        { text: "M", innerColor: ME_HEX }
      ),
      [cases.nodes.currentPersonalPushed]: node(
        PERSONAL_BRANCH_HEX,
        CURRENT_PERSONAL_BRANCH_NODE_RADIUS,
        { text: "M", innerColor: ME_HEX, isPushed: true }
      ),
      [cases.nodes.otherPersonal]: node(
        PERSONAL_BRANCH_HEX,
        PERSONAL_BRANCH_NODE_RADIUS,
        { interactive: false }
      ),
      [cases.nodes.trackedRegular]: node(MAIN_HEX, NODE_RADIUS, {
        text: "M",
        innerColor: ME_HEX,
      }),
      [cases.nodes.mainSynced]: node(MAIN_HEX, NODE_RADIUS, {
        text: "M",
        innerColor: ME_HEX,
        showDot: true,
      }),
      [cases.nodes.feature]: node(FEATURE_T_HEX, NODE_RADIUS),
      [cases.nodes.revealedArchivedPersonal]: node(
        ARCHIVED_LINEAGE_HEX,
        PERSONAL_BRANCH_NODE_RADIUS,
        { interactive: false }
      ),
      [cases.nodes.revealedArchivedRegular]: node(
        ARCHIVED_LINEAGE_HEX,
        NODE_RADIUS
      ),
    } as Record<string, IExpectedNode>,
    nodesRewound: {
      [cases.nodes.feature]: node(FEATURE_T_HEX, NODE_RADIUS, {
        text: "M",
        innerColor: ME_HEX,
        showDot: true,
        showRewindIcon: true,
      }),
      [cases.nodes.trackedRegular]: node(MAIN_HEX, NODE_RADIUS),
      [cases.nodes.currentPersonal]: node(
        PERSONAL_BRANCH_HEX,
        PERSONAL_BRANCH_NODE_RADIUS
      ),
    } as Record<string, IExpectedNode>,
    labels: {
      [cases.labels.main]: label("main", MAIN_HEX),
      [cases.labels.featureT]: label("feature-t", FEATURE_T_HEX),
      [cases.labels.myPersonal]: label(
        PERSONAL_ME_DISPLAY_NAME,
        PERSONAL_BRANCH_HEX,
        { contrastText: true }
      ),
      [cases.labels.otherPersonal]: label(ELLIPSIS, PERSONAL_BRANCH_HEX, {
        contrastText: true,
      }),
      [cases.labels.revealedArchivedPersonal]: label(
        "archived_personal-archived-other",
        ARCHIVED_LINEAGE_HEX,
        { isRevealedArchived: true }
      ),
      [cases.labels.revealedArchivedRegular]: label(
        "archived_old-archived",
        ARCHIVED_LINEAGE_HEX,
        { isRevealedArchived: true }
      ),
      [cases.permanentLabel]: label("feature-t", FEATURE_T_HEX),
      [cases.permanentLabelArchived]: label(
        "archived_old-archived",
        ARCHIVED_LINEAGE_HEX,
        { isRevealedArchived: true }
      ),
      [cases.permanentLabelPendingCreator]: label(
        ELLIPSIS,
        PERSONAL_BRANCH_HEX,
        { contrastText: true }
      ),
    } as Record<string, IExpectedLabel>,
  };

  return {
    layout,
    layoutSwapped,
    appearanceLayout,
    appearanceLayoutSwapped,
    labels,
    labelsSwapped,
    branches,
    revisions,
    revisionsById,
    ctx,
    ctxRewound,
    ctxSelected,
    ctxSelectedOtherPersonal,
    ctxSyncedBranch,
    ctxSyncedRoot,
    cases,
    expected,
  };
};
