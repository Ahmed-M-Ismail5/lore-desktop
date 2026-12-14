// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export enum PlatformEventTag {
  BRANCH_SWITCHED = "branchSwitched",
  BRANCH_CREATED = "branchCreated",
  BRANCH_COMMITTED = "branchCommitted",
  BRANCH_PUSHED = "branchPushed",
  BRANCH_ARCHIVED = "branchArchived",
  // TODO: Drop once the editor sends branchArchived (ref 27238)
  BRANCH_DELETED = "branchDeleted",
  BRANCH_SYNCED = "branchSynced",
  REWOUND_STATE_CHANGED = "rewoundStateChanged",
  FOCUS_REVISION = "focusRevision",
  LANGUAGE_CHANGED = "languageChanged",
  FILTER = "filter",
  VISIBLE_ARCHIVED_BRANCHES = "visibleArchivedBranches",
  BRANCH_UNARCHIVED = "branchUnarchived",
  SELECTED_REVISION = "selectedRevision",
}

// Tags whose owner lives outside this package (the host editor bridge).
export const EXTERNALLY_HANDLED_PLATFORM_TAGS: ReadonlySet<string> = new Set([
  "featureFlags",
]);

export const extractPlatformEventTagName = (
  eventString: string
): string | undefined => {
  try {
    return (JSON.parse(eventString) as { tagName?: string }).tagName;
  } catch {
    return undefined;
  }
};

export interface IBranchSwitchedData {
  branchId: string;
  revisionId: string;
}

export interface IBranchCreatedData {
  branchId: string;
}

export interface IBranchCommittedData {
  branchId: string;
  revisionId: string;
}

export interface IBranchPushedData {
  branchId: string;
  revisionId: string;
}

export interface IBranchArchivedData {
  branchId: string;
}

export interface IBranchSyncedData {
  revisionId: string;
}

export interface IRewoundStateChangedData {
  rewoundState: boolean;
}

export interface IFocusRevisionData {
  branchId: string;
  revisionId: string;
}

export interface ISelectedRevisionData {
  branchId: string;
  revisionId: string;
}

export interface ILanguageChangedData {
  language: string;
  locale: string;
}

export interface IFilterData {
  showAllPersonalBranches: boolean;
  shownPersonalBranchOwners: string[];
}

export interface IVisibleArchivedBranchesData {
  archivedBranchIds: string[];
}

// The host restored an archived branch that will never arrive through the
// branch list (e.g. a filtered personal branch), so branchCreated can't clear
// its archived state.
export interface IBranchUnarchivedData {
  branchId: string;
}

export type PlatformEvent =
  | {
      tagName: PlatformEventTag.BRANCH_SWITCHED;
      data: IBranchSwitchedData;
    }
  | {
      tagName: PlatformEventTag.BRANCH_CREATED;
      data: IBranchCreatedData;
    }
  | {
      tagName: PlatformEventTag.BRANCH_COMMITTED;
      data: IBranchCommittedData;
    }
  | {
      tagName: PlatformEventTag.BRANCH_PUSHED;
      data: IBranchPushedData;
    }
  | {
      tagName:
        | PlatformEventTag.BRANCH_ARCHIVED
        | PlatformEventTag.BRANCH_DELETED;
      data: IBranchArchivedData;
    }
  | {
      tagName: PlatformEventTag.BRANCH_SYNCED;
      data: IBranchSyncedData;
    }
  | {
      tagName: PlatformEventTag.REWOUND_STATE_CHANGED;
      data: IRewoundStateChangedData;
    }
  | {
      tagName: PlatformEventTag.FOCUS_REVISION;
      data: IFocusRevisionData;
    }
  | {
      tagName: PlatformEventTag.LANGUAGE_CHANGED;
      data: ILanguageChangedData;
    }
  | {
      tagName: PlatformEventTag.FILTER;
      data: IFilterData;
    }
  | {
      tagName: PlatformEventTag.VISIBLE_ARCHIVED_BRANCHES;
      data: IVisibleArchivedBranchesData;
    }
  | {
      tagName: PlatformEventTag.BRANCH_UNARCHIVED;
      data: IBranchUnarchivedData;
    }
  | {
      tagName: PlatformEventTag.SELECTED_REVISION;
      data: ISelectedRevisionData;
    };

export function parsePlatformEventJSON(
  eventString: string
): PlatformEvent | null {
  try {
    const parsed = JSON.parse(eventString) as PlatformEvent;

    if (!parsed?.tagName || !parsed?.data) return null;

    const { tagName, data } = parsed;
    switch (tagName) {
      case PlatformEventTag.BRANCH_SWITCHED:
        return typeof data.branchId === "string" &&
          typeof data.revisionId === "string"
          ? parsed
          : null;
      case PlatformEventTag.BRANCH_CREATED:
        return typeof data.branchId === "string" ? parsed : null;
      case PlatformEventTag.BRANCH_COMMITTED:
        return typeof data.branchId === "string" &&
          typeof data.revisionId === "string"
          ? parsed
          : null;
      case PlatformEventTag.BRANCH_PUSHED:
        return typeof data.branchId === "string" &&
          typeof data.revisionId === "string"
          ? parsed
          : null;
      case PlatformEventTag.BRANCH_ARCHIVED:
      case PlatformEventTag.BRANCH_DELETED:
        return typeof data.branchId === "string" ? parsed : null;
      case PlatformEventTag.BRANCH_SYNCED:
        return typeof data.revisionId === "string" ? parsed : null;
      case PlatformEventTag.REWOUND_STATE_CHANGED:
        return typeof data.rewoundState === "boolean" ? parsed : null;
      case PlatformEventTag.FOCUS_REVISION:
      case PlatformEventTag.SELECTED_REVISION:
        return typeof data.branchId === "string" &&
          typeof data.revisionId === "string"
          ? parsed
          : null;
      case PlatformEventTag.LANGUAGE_CHANGED:
        return typeof data.language === "string" &&
          typeof data.locale === "string"
          ? parsed
          : null;
      case PlatformEventTag.FILTER:
        return typeof data.showAllPersonalBranches === "boolean" &&
          Array.isArray(data.shownPersonalBranchOwners)
          ? parsed
          : null;
      case PlatformEventTag.VISIBLE_ARCHIVED_BRANCHES:
        return Array.isArray(data.archivedBranchIds) &&
          data.archivedBranchIds.every((id) => typeof id === "string")
          ? parsed
          : null;
      case PlatformEventTag.BRANCH_UNARCHIVED:
        return typeof data.branchId === "string" ? parsed : null;
      default:
        return null;
    }
  } catch {
    return null;
  }
}
