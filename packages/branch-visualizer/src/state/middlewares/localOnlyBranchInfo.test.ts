// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createIPCMiddleware } from "./ipcMiddleware";
import { LORE_NOT_FOUND } from "./localOnlyBranchInfo";
import { LoreCommands } from "../../types/loreCommandsTypes";
import { PlatformEventTag } from "../../types/platformEvents";
import {
  branchCategoryResolved,
  branchListRequested,
  loreBranchListEnd,
  remoteArchiveDetectionResolved,
  remoteArchiveDetectionStarted,
  unlistedBranchResolveRequested,
} from "../actions/branchList";
import {
  revisionHistoryForRevision,
  revisionHistoryRequested,
} from "../actions/revisionHistory";
import { selectRevealedArchivedBranchIds } from "../selectors/selectRevealedArchivedBranchIds";
import {
  archivedBranchCleared,
  archivedBranchInfoReceived,
  branchCopyConfirmed,
  branchArchived,
  hiddenArchivedParentRegistered,
  loreBranchInfo,
  revealArchivedBranches,
} from "../slices/branchesSlice";
import { branchRefreshStarted } from "../slices/revisionsSlice";

import type { IIpcProvider, IpcCallbackPayload } from "../../types/types";
import type { RootState } from "../store";
import type { Store, UnknownAction } from "@reduxjs/toolkit";

const ZEROS = "00000000000000000000000000000000";

const entry = (
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => ({
  location: LoreBranchLocation.LOCAL,
  id,
  name: id,
  category: "default",
  latest: `${id}-local-head`,
  stack: [],
  creator: "user-1",
  created: 1700000000,
  isCurrent: false,
  ...overrides,
});

const info = (
  id: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => ({
  id,
  name: id,
  category: "default",
  latest: `${id}-local-head`,
  latestRemote: `${id}-remote-head`,
  parent: ZEROS,
  branchPoint: ZEROS,
  creator: "user-1",
  created: 1700000000,
  stack: [],
  archived: false,
  ...overrides,
});

const createMockIpcProvider = () => {
  let callbackFn: ((payload: IpcCallbackPayload) => void) | null = null;
  const sendCalls: Array<{
    commandId: string;
    commandName: string;
    args?: Record<string, unknown>;
  }> = [];
  const provider: IIpcProvider & {
    sendCalls: typeof sendCalls;
    trigger: (payload: IpcCallbackPayload) => void;
  } = {
    send(commandId, commandName, commandArgs) {
      sendCalls.push({
        commandId,
        commandName,
        args: commandArgs as Record<string, unknown> | undefined,
      });
    },
    on(cb) {
      callbackFn = cb;
    },
    sendCalls,
    trigger(payload) {
      callbackFn?.(payload);
    },
  };
  return provider;
};

const lore = (commandId: string, tag: LoreEventTag, data: unknown) =>
  ({
    commandName: "lore:event",
    commandId,
    event: { tag, tagName: String(tag), data },
  }) as unknown as IpcCallbackPayload;

const platform = (tagName: PlatformEventTag, data: Record<string, unknown>) =>
  ({
    commandName: "platform:event",
    commandId: "platform",
    event: JSON.stringify({ tagName, data }),
  }) as unknown as IpcCallbackPayload;

const createState = () => ({
  branchesSlice: {
    list: {
      local: [] as Record<string, unknown>[],
      remote: [] as Record<string, unknown>[],
    },
    currentBranchId: null as string | null,
    archivedBranches: {} as Record<string, Record<string, unknown>>,
    revealedArchivedBranchIds: [] as string[],
    pendingVisibleArchivedBranchIds: [] as string[],
    hiddenArchivedParents: {},
  },
  revisionsSlice: {
    repositoryId: null,
    list: { local: {}, remote: {} },
    revisionsLoaded: { local: {}, remote: {} },
    parentRevisionsLoading: {},
    currentRevision: null,
    rewound: false,
    focusRequest: null,
    focusSeq: 0,
    progressiveLoadStatus: "idle",
    graphVisible: true,
    currentCutoffDate: null,
    initialTimeSpan: null,
    parentResolutionRevisions: {},
    branchListEndedLocations: { local: false, remote: false },
    remoteArchiveDetectionPending: {},
    remoteListExpected: false,
    branchRefreshPending: {},
    branchRefreshTotal: 0,
    parentFetchPending: {},
    parentFetchTotal: 0,
  },
  usersSlice: { list: {}, currentUserId: "user-1" },
  filtersSlice: {
    showAllPersonalBranches: false,
    shownPersonalBranchOwners: [],
  },
  languageSlice: { language: "en", locale: "en", received: false },
});

describe("local-only BRANCH_INFO records", () => {
  let state: ReturnType<typeof createState>;
  let dispatched: UnknownAction[];
  let ipc: ReturnType<typeof createMockIpcProvider>;
  let warn: ReturnType<typeof vi.spyOn>;
  let dispatch: (action: UnknownAction) => unknown;

  const types = () => dispatched.map((a) => a.type);
  const ofType = <T>(creator: { type: string }) =>
    dispatched.filter((a) => a.type === creator.type) as unknown as Array<{
      payload: T;
    }>;
  const branchInfoSends = () =>
    ipc.sendCalls.filter((c) => c.commandName === LoreCommands.BRANCH_INFO);
  const lastSendFor = (branchId: string, remote: boolean) => {
    const matches = branchInfoSends().filter(
      (c) => c.args?.Branch === branchId && !!c.args?.Remote === remote
    );
    return matches[matches.length - 1];
  };
  const reply = (commandId: string, data: Record<string, unknown>) => {
    ipc.trigger(lore(commandId, LoreEventTag.BRANCH_INFO, data));
    ipc.trigger(lore(commandId, LoreEventTag.COMPLETE, { status: 0 }));
  };
  const fail = (commandId: string, errorType: number) => {
    ipc.trigger(lore(commandId, LoreEventTag.COMPLETE, { status: errorType }));
  };
  const localEnd = () => {
    ipc.trigger(
      lore("list", LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.LOCAL,
        count: state.branchesSlice.list.local.length,
      })
    );
    state.revisionsSlice.branchListEndedLocations = {
      local: true,
      remote: true,
    };
  };

  beforeEach(() => {
    vi.useFakeTimers();
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    state = createState();
    dispatched = [];
    ipc = createMockIpcProvider();
    let middleware: (action: UnknownAction) => unknown = () => undefined;
    const storeMock: Pick<Store, "dispatch" | "getState"> = {
      dispatch: ((action: UnknownAction) => {
        dispatched.push(action);
        middleware(action);
        return action;
      }) as Store["dispatch"],
      getState: () => state,
    };
    middleware = createIPCMiddleware(ipc)(storeMock)(vi.fn()) as (
      action: UnknownAction
    ) => unknown;
    dispatch = storeMock.dispatch;
    void middleware(branchListRequested({ remoteBranchesEnabled: false }));
    ipc.sendCalls.length = 0;
    dispatched.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("per-branch remote check at LOCAL END", () => {
    beforeEach(() => {
      state.branchesSlice.list.local = [
        entry("main", { isCurrent: true }),
        entry("feature"),
        entry("mine", { category: "personal" }),
      ];
    });

    it("sends one Remote-scoped BRANCH_INFO per local entry and seeds detection before the END dispatch", () => {
      localEnd();

      const sends = branchInfoSends();
      expect(sends.map((c) => c.args)).toEqual([
        { Branch: "main", Remote: true },
        { Branch: "feature", Remote: true },
        { Branch: "mine", Remote: true },
      ]);
      const startedAt = types().indexOf(remoteArchiveDetectionStarted.type);
      const endedAt = types().indexOf(loreBranchListEnd.type);
      expect(startedAt).toBeGreaterThanOrEqual(0);
      expect(startedAt).toBeLessThan(endedAt);
      expect(
        ofType<string[]>(remoteArchiveDetectionStarted)[0].payload
      ).toEqual(["main", "feature", "mine"]);
    });

    it("never pushed: Not found releases, nothing drawn", () => {
      localEnd();
      dispatched.length = 0;
      fail(lastSendFor("feature", true).commandId, LORE_NOT_FOUND);

      expect(types()).toEqual([remoteArchiveDetectionResolved.type]);
      expect(warn).not.toHaveBeenCalled();
    });

    it("never pushed in UEFN: the editor completes without data and without an error, released silently", () => {
      localEnd();
      dispatched.length = 0;
      ipc.trigger(
        lore(lastSendFor("feature", true).commandId, LoreEventTag.COMPLETE, {
          status: 0,
        })
      );

      expect(types()).toEqual([remoteArchiveDetectionResolved.type]);
      expect(warn).not.toHaveBeenCalled();
    });

    it("active on the remote: confirms an unloaded REMOTE copy and walks it", () => {
      localEnd();
      dispatched.length = 0;
      reply(
        lastSendFor("feature", true).commandId,
        info("feature", { latest: ZEROS })
      );

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation; latest: string };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0].payload.entry.location).toBe(
        LoreBranchLocation.REMOTE
      );
      expect(confirmed[0].payload.entry.latest).toBe("feature-remote-head");
      expect(confirmed[0].payload.loaded).toBe(false);
      const walks = ofType<{ branchId: string; onlyRemote?: boolean }>(
        revisionHistoryRequested
      );
      expect(walks).toHaveLength(1);
      expect(walks[0].payload).toMatchObject({
        branchId: "feature",
        onlyRemote: true,
      });
      expect(types()).toContain(remoteArchiveDetectionResolved.type);
    });

    it("personal and active on the remote: confirms a loaded REMOTE copy without a walk", () => {
      localEnd();
      dispatched.length = 0;
      reply(
        lastSendFor("mine", true).commandId,
        info("mine", { category: "personal", latest: ZEROS })
      );

      const confirmed = ofType<{ loaded: boolean }>(branchCopyConfirmed);
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0].payload.loaded).toBe(true);
      expect(types()).not.toContain(revisionHistoryRequested.type);
    });

    it("archived on the remote: writes a REMOTE marker at the remote head and deletes the lanes", () => {
      localEnd();
      dispatched.length = 0;
      reply(
        lastSendFor("feature", true).commandId,
        info("feature", { latest: ZEROS, archived: true })
      );

      const marker = ofType<{ location: LoreBranchLocation; latest: string }>(
        archivedBranchInfoReceived
      );
      expect(marker).toHaveLength(1);
      expect(marker[0].payload.location).toBe(LoreBranchLocation.REMOTE);
      expect(marker[0].payload.latest).toBe("feature-remote-head");
      expect(types()).toContain(branchCategoryResolved.type);
      expect(types()).toContain(branchArchived.type);
    });

    it("archived personal copy on the remote only releases", () => {
      localEnd();
      dispatched.length = 0;
      reply(
        lastSendFor("mine", true).commandId,
        info("mine", { category: "personal", latest: ZEROS, archived: true })
      );

      expect(types()).toEqual([remoteArchiveDetectionResolved.type]);
    });

    it("a remote reply carrying a local head is a misconfigured bridge: one warning, release only", () => {
      localEnd();
      dispatched.length = 0;
      reply(lastSendFor("feature", true).commandId, info("feature"));
      reply(lastSendFor("main", true).commandId, info("main"));

      expect(types()).toEqual([
        remoteArchiveDetectionResolved.type,
        remoteArchiveDetectionResolved.type,
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("a push during the check makes the old reply inert and re-sends the check once", () => {
      localEnd();
      const first = lastSendFor("feature", true).commandId;
      dispatched.length = 0;
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_PUSHED, {
          branchId: "feature",
          revisionId: "r9",
        })
      );
      dispatched.length = 0;
      ipc.sendCalls.length = 0;

      reply(first, info("feature", { latest: ZEROS, archived: true }));

      expect(types()).toEqual([]);
      const resent = lastSendFor("feature", true);
      expect(resent).toBeDefined();
      expect(resent.commandId).not.toBe(first);

      reply(resent.commandId, info("feature", { latest: ZEROS }));
      expect(types()).toContain(branchCopyConfirmed.type);
      expect(types()).toContain(remoteArchiveDetectionResolved.type);
    });

    it("an unarchive during the check makes the old archived reply inert", () => {
      localEnd();
      const first = lastSendFor("feature", true).commandId;
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_UNARCHIVED, { branchId: "feature" })
      );
      dispatched.length = 0;

      reply(first, info("feature", { latest: ZEROS, archived: true }));

      expect(types()).not.toContain(archivedBranchInfoReceived.type);
      expect(types()).not.toContain(branchArchived.type);
    });

    it("a delete during the check routes through archive resolution, and the re-sent check is cancelled by the delete", () => {
      localEnd();
      const first = lastSendFor("feature", true).commandId;
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_ARCHIVED, { branchId: "feature" })
      );
      const resolution = lastSendFor("feature", false).commandId;
      reply(first, info("feature", { latest: ZEROS }));
      const resent = lastSendFor("feature", true).commandId;
      expect(resent).not.toBe(first);

      reply(resolution, info("feature"));
      expect(types()).toContain(branchArchived.type);
      state.branchesSlice.list.local = state.branchesSlice.list.local.filter(
        (b) => b.id !== "feature"
      );
      dispatched.length = 0;
      ipc.sendCalls.length = 0;

      reply(resent, info("feature", { latest: ZEROS }));
      expect(types()).toEqual([]);
      expect(branchInfoSends()).toHaveLength(0);
    });
  });

  describe("unlisted-branch resolver", () => {
    beforeEach(() => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      localEnd();
      reply(
        lastSendFor("main", true).commandId,
        info("main", { latest: ZEROS })
      );
      ipc.sendCalls.length = 0;
      dispatched.length = 0;
    });

    const resolveTarget = (id: string) =>
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_SWITCHED, {
          branchId: id,
          revisionId: `${id}-r1`,
        })
      );

    it("sends a default and a Remote query for an unknown switch target", () => {
      resolveTarget("teammate");
      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "teammate" },
        { Branch: "teammate", Remote: true },
      ]);
    });

    it("active local and active remote: both copies loaded, pill, dated walks, then a climb to the parent", () => {
      resolveTarget("teammate");
      reply(
        lastSendFor("teammate", false).commandId,
        info("teammate", { parent: "never-pulled-parent" })
      );
      reply(
        lastSendFor("teammate", true).commandId,
        info("teammate", { latest: ZEROS })
      );

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(
        confirmed.map((c) => [c.payload.entry.location, c.payload.loaded])
      ).toEqual([
        [LoreBranchLocation.LOCAL, true],
        [LoreBranchLocation.REMOTE, true],
      ]);
      expect(ofType(branchRefreshStarted)).toHaveLength(2);
      expect(ofType(revisionHistoryRequested)).toHaveLength(2);
      expect(branchInfoSends().map((c) => c.args)).toContainEqual({
        Branch: "never-pulled-parent",
      });
      expect(branchInfoSends().map((c) => c.args)).toContainEqual({
        Branch: "never-pulled-parent",
        Remote: true,
      });
    });

    it("never pulled and archived on the remote: REMOTE marker, revealed for a target", () => {
      resolveTarget("old");
      reply(
        lastSendFor("old", false).commandId,
        info("old", { latest: ZEROS })
      );
      reply(
        lastSendFor("old", true).commandId,
        info("old", { latest: ZEROS, archived: true })
      );

      const marker = ofType<{ location: LoreBranchLocation; latest: string }>(
        archivedBranchInfoReceived
      );
      expect(marker).toHaveLength(1);
      expect(marker[0].payload).toMatchObject({
        location: LoreBranchLocation.REMOTE,
        latest: "old-remote-head",
      });
      expect(
        ofType<{ branchIds: string[] }>(revealArchivedBranches)[0].payload
          .branchIds
      ).toEqual(["old"]);
      expect(types()).not.toContain(branchCopyConfirmed.type);
    });

    const resolveView = (id: string) =>
      dispatch(
        unlistedBranchResolveRequested({ branchId: id, source: "view" })
      );

    const settleArchivedOnRemote = (id: string) => {
      reply(lastSendFor(id, false).commandId, info(id, { latest: ZEROS }));
      reply(
        lastSendFor(id, true).commandId,
        info(id, { latest: ZEROS, archived: true })
      );
    };

    it("a view lookup of an unlisted archived branch settles its entry without a permanent reveal", () => {
      resolveView("old");
      settleArchivedOnRemote("old");

      const marker = ofType<{ id: string; location: LoreBranchLocation }>(
        archivedBranchInfoReceived
      );
      expect(marker).toHaveLength(1);
      expect(marker[0].payload).toMatchObject({
        id: "old",
        location: LoreBranchLocation.REMOTE,
      });
      expect(types()).not.toContain(revealArchivedBranches.type);
    });

    it("with the settled entry viewed, the effective list contains the branch and the sticky list stays empty", () => {
      resolveView("old");
      settleArchivedOnRemote("old");
      const [{ payload: marker }] = ofType<
        Record<string, unknown> & { id: string }
      >(archivedBranchInfoReceived);
      state.branchesSlice.archivedBranches[marker.id] = marker;
      (state.branchesSlice as { viewedBranchId?: string }).viewedBranchId =
        "old";

      expect(
        selectRevealedArchivedBranchIds(state as unknown as RootState)
      ).toEqual(["old"]);
      expect(state.branchesSlice.revealedArchivedBranchIds).toEqual([]);
    });

    it("a view lookup of an unlisted local branch confirms and walks it like a target", () => {
      resolveView("teammate");
      reply(lastSendFor("teammate", false).commandId, info("teammate"));
      reply(
        lastSendFor("teammate", true).commandId,
        info("teammate", { latest: ZEROS })
      );

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(
        confirmed.map((c) => [c.payload.entry.location, c.payload.loaded])
      ).toEqual([
        [LoreBranchLocation.LOCAL, true],
        [LoreBranchLocation.REMOTE, true],
      ]);
      expect(ofType(revisionHistoryRequested)).toHaveLength(2);
      expect(types()).not.toContain(revealArchivedBranches.type);
    });

    it("a view lookup for an id whose archived record is already known does not reveal it", () => {
      state.branchesSlice.archivedBranches.old = entry("old", {
        archived: true,
      });

      resolveView("old");

      expect(types()).not.toContain(revealArchivedBranches.type);
      expect(branchInfoSends()).toHaveLength(0);
    });

    it("a target lookup still reveals an unlisted archived branch permanently", () => {
      resolveTarget("old");
      settleArchivedOnRemote("old");

      expect(
        ofType<{ branchIds: string[] }>(revealArchivedBranches)[0].payload
          .branchIds
      ).toEqual(["old"]);
    });

    it("a switch joining a view run reveals permanently", () => {
      resolveView("old");
      resolveTarget("old");
      settleArchivedOnRemote("old");

      expect(
        ofType<{ branchIds: string[] }>(revealArchivedBranches)[0].payload
          .branchIds
      ).toEqual(["old"]);
    });

    it("a view lookup joining a target run keeps the permanent reveal", () => {
      resolveTarget("old");
      resolveView("old");
      settleArchivedOnRemote("old");

      expect(ofType(revealArchivedBranches)).toHaveLength(1);
    });

    it("archived locally and active on the remote: the remote copy is drawn like a never-pulled branch, no marker", () => {
      resolveTarget("stale");
      reply(
        lastSendFor("stale", false).commandId,
        info("stale", { archived: true, parent: "stale-parent" })
      );
      reply(
        lastSendFor("stale", true).commandId,
        info("stale", { latest: ZEROS })
      );

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(confirmed.map((c) => c.payload.entry.location)).toEqual([
        LoreBranchLocation.REMOTE,
      ]);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
      expect(ofType(revisionHistoryRequested)).toHaveLength(1);
      expect(branchInfoSends().map((c) => c.args)).toContainEqual({
        Branch: "stale-parent",
        Remote: true,
      });
    });

    it("archived locally with no remote copy: LOCAL marker at the local head", () => {
      resolveTarget("local-archived");
      reply(
        lastSendFor("local-archived", false).commandId,
        info("local-archived", { archived: true, latestRemote: ZEROS })
      );
      fail(lastSendFor("local-archived", true).commandId, LORE_NOT_FOUND);

      const marker = ofType<{ location: LoreBranchLocation; latest: string }>(
        archivedBranchInfoReceived
      );
      expect(marker[0].payload).toMatchObject({
        location: LoreBranchLocation.LOCAL,
        latest: "local-archived-local-head",
      });
    });

    it("a notification for an unknown branch archived locally draws no marker, with or without a remote copy", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_PUSHED, {
          branchId: "gone-leaf",
          revisionId: "r1",
        })
      );
      reply(
        lastSendFor("gone-leaf", false).commandId,
        info("gone-leaf", { archived: true })
      );
      reply(
        lastSendFor("gone-leaf", true).commandId,
        info("gone-leaf", { archived: true })
      );
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_CREATED, { branchId: "gone-local" })
      );
      reply(
        lastSendFor("gone-local", false).commandId,
        info("gone-local", { archived: true, latestRemote: ZEROS })
      );
      fail(lastSendFor("gone-local", true).commandId, LORE_NOT_FOUND);

      expect(types()).not.toContain(archivedBranchInfoReceived.type);
      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(revisionHistoryRequested.type);
    });

    it("a notification for an unknown branch with no local head draws nothing", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_CREATED, { branchId: "ghost" })
      );
      reply(
        lastSendFor("ghost", false).commandId,
        info("ghost", { latest: ZEROS })
      );
      reply(
        lastSendFor("ghost", true).commandId,
        info("ghost", { latest: ZEROS })
      );

      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
      expect(types()).not.toContain(revisionHistoryRequested.type);
    });

    it("a notification for an unknown branch with a local head draws the local lane", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_CREATED, { branchId: "fresh" })
      );
      reply(
        lastSendFor("fresh", false).commandId,
        info("fresh", { latestRemote: ZEROS })
      );
      fail(lastSendFor("fresh", true).commandId, LORE_NOT_FOUND);

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0].payload.entry.location).toBe(
        LoreBranchLocation.LOCAL
      );
      expect(
        ofType<{ onlyLocal?: boolean }>(revisionHistoryRequested)[0].payload
      ).toMatchObject({ branchId: "fresh", onlyLocal: true });
    });

    it("a default-scope failure draws nothing and warns once", () => {
      resolveTarget("missing");
      fail(lastSendFor("missing", false).commandId, LORE_NOT_FOUND);
      reply(
        lastSendFor("missing", true).commandId,
        info("missing", { latest: ZEROS })
      );

      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
    });

    it("a settlement finds the id archived meanwhile: no writes, reveal for a target", () => {
      resolveTarget("late");
      state.branchesSlice.archivedBranches.late = entry("late", {
        archived: true,
      });
      reply(lastSendFor("late", false).commandId, info("late"));
      reply(
        lastSendFor("late", true).commandId,
        info("late", { latest: ZEROS })
      );

      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
      expect(types()).toContain(revealArchivedBranches.type);
    });

    it("a delete for an unlisted id cancels its run: replies apply nothing and nothing is re-sent", () => {
      resolveTarget("gone");
      const def = lastSendFor("gone", false).commandId;
      const rem = lastSendFor("gone", true).commandId;
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_ARCHIVED, { branchId: "gone" })
      );
      dispatched.length = 0;
      ipc.sendCalls.length = 0;

      reply(def, info("gone"));
      reply(rem, info("gone", { latest: ZEROS }));

      expect(types()).toEqual([]);
      expect(branchInfoSends()).toHaveLength(0);
    });

    it("a create joining a run re-sends the held step and settles on the new replies", () => {
      void unlistedBranchResolveRequested;
      resolveTarget("racing");
      const firstDefault = lastSendFor("racing", false).commandId;
      reply(firstDefault, info("racing", { latest: ZEROS }));
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_CREATED, { branchId: "racing" })
      );
      const resentDefault = lastSendFor("racing", false).commandId;
      expect(resentDefault).not.toBe(firstDefault);

      const staleRemote = lastSendFor("racing", true).commandId;
      reply(
        staleRemote,
        info("racing", { latest: ZEROS, latestRemote: ZEROS })
      );
      const resentRemote = lastSendFor("racing", true).commandId;
      expect(resentRemote).not.toBe(staleRemote);
      reply(
        resentRemote,
        info("racing", { latest: ZEROS, latestRemote: ZEROS })
      );
      expect(types()).not.toContain(branchCopyConfirmed.type);
      reply(resentDefault, info("racing", { latestRemote: ZEROS }));

      const confirmed = ofType<{ entry: { location: LoreBranchLocation } }>(
        branchCopyConfirmed
      );
      expect(confirmed).toHaveLength(1);
      expect(confirmed[0].payload.entry.location).toBe(
        LoreBranchLocation.LOCAL
      );
    });
  });

  describe("Phase 4 merge parents", () => {
    const probeParent = (parentRevisionId: string, branchId: string) => {
      state.revisionsSlice.parentRevisionsLoading = {
        [parentRevisionId]: "loading",
      };
      state.revisionsSlice.list = {
        local: { main: { "child-rev": {} } },
        remote: {},
      };
      dispatch(
        revisionHistoryForRevision({
          revisionId: "child-rev",
          parentRevisionId,
        })
      );
      const probe = ipc.sendCalls
        .filter((c) => c.commandName === LoreCommands.REVISION_INFO)
        .pop();
      if (!probe) throw new Error("no REVISION_INFO probe was sent");
      ipc.trigger(
        lore(probe.commandId, LoreEventTag.REVISION_INFO, {
          revision: parentRevisionId,
          parent: ["", ""],
        })
      );
      ipc.trigger(
        lore(probe.commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: branchId },
        })
      );
      ipc.trigger(lore(probe.commandId, LoreEventTag.COMPLETE, { status: 0 }));
    };

    beforeEach(() => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      localEnd();
      reply(
        lastSendFor("main", true).commandId,
        info("main", { latest: ZEROS })
      );
      ipc.sendCalls.length = 0;
      dispatched.length = 0;
    });

    it("asks one default-scope BRANCH_INFO for the parent's branch and never a Remote one", () => {
      probeParent("parent-rev", "bridge");
      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "bridge" },
      ]);
    });

    it("personal parent: its own history is walked, nothing is drawn", () => {
      probeParent("parent-rev", "bridge");
      reply(
        lastSendFor("bridge", false).commandId,
        info("bridge", { category: "personal" })
      );

      const walks = ofType<{ revisionId: string; branchId?: string }>(
        revisionHistoryRequested
      );
      expect(walks).toHaveLength(1);
      expect(walks[0].payload.revisionId).toBe("parent-rev");
      expect(walks[0].payload.branchId).toBeUndefined();
      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
    });

    it("non-personal parent: no walk, no lane, no marker, no hidden parent, and later parents on it need no lookup", () => {
      probeParent("parent-rev", "feature");
      reply(lastSendFor("feature", false).commandId, info("feature"));
      expect(types()).not.toContain(revisionHistoryRequested.type);
      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
      expect(types()).not.toContain(hiddenArchivedParentRegistered.type);

      ipc.sendCalls.length = 0;
      probeParent("parent-rev-2", "feature");
      expect(branchInfoSends()).toHaveLength(0);
      expect(types()).not.toContain(revisionHistoryRequested.type);
    });

    it("a parent on a branch that already has a marker keeps today's dated walk and hidden-parent registration", () => {
      state.branchesSlice.archivedBranches = {
        old: entry("old", {
          location: LoreBranchLocation.REMOTE,
          archived: true,
        }),
      };
      probeParent("parent-rev", "old");
      expect(branchInfoSends()).toHaveLength(0);
      expect(ofType(revisionHistoryRequested)).toHaveLength(1);
      expect(ofType(hiddenArchivedParentRegistered)).toHaveLength(1);
    });

    it("lookup without data: the parent is dropped with a warning instead of a bounded walk", () => {
      probeParent("parent-rev", "gone");
      fail(lastSendFor("gone", false).commandId, 1);
      expect(types()).not.toContain(revisionHistoryRequested.type);
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe("list-source settlement waits for LOCAL END", () => {
    it("holds a resolved branch until the end, then draws it once", () => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_SWITCHED, {
          branchId: "early",
          revisionId: "e1",
        })
      );
      reply(
        lastSendFor("early", false).commandId,
        info("early", { latestRemote: ZEROS })
      );
      fail(lastSendFor("early", true).commandId, LORE_NOT_FOUND);
      expect(types()).not.toContain(branchCopyConfirmed.type);

      localEnd();
      expect(ofType(branchCopyConfirmed)).toHaveLength(1);
    });

    it("a push after both replies are held and before the end re-sends both steps and settles on the new heads", () => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_SWITCHED, {
          branchId: "early",
          revisionId: "e1",
        })
      );
      reply(
        lastSendFor("early", false).commandId,
        info("early", { latestRemote: ZEROS })
      );
      fail(lastSendFor("early", true).commandId, LORE_NOT_FOUND);
      ipc.sendCalls.length = 0;

      ipc.trigger(
        platform(PlatformEventTag.BRANCH_PUSHED, {
          branchId: "early",
          revisionId: "e2",
        })
      );
      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "early" },
        { Branch: "early", Remote: true },
      ]);
      reply(
        lastSendFor("early", false).commandId,
        info("early", { latest: "early-new-head" })
      );
      reply(
        lastSendFor("early", true).commandId,
        info("early", { latest: ZEROS })
      );
      expect(types()).not.toContain(branchCopyConfirmed.type);

      localEnd();
      const confirmed = ofType<{
        entry: { location: LoreBranchLocation; latest: string };
      }>(branchCopyConfirmed);
      expect(
        confirmed.map((c) => [c.payload.entry.location, c.payload.entry.latest])
      ).toEqual([
        [LoreBranchLocation.LOCAL, "early-new-head"],
        [LoreBranchLocation.REMOTE, "early-remote-head"],
      ]);
    });
  });

  describe("handlers in local-only mode", () => {
    beforeEach(() => {
      state.branchesSlice.list.local = [
        entry("main", { isCurrent: true }),
        entry("feature"),
      ];
      localEnd();
      for (const id of ["main", "feature"]) {
        fail(lastSendFor(id, true).commandId, LORE_NOT_FOUND);
      }
      ipc.sendCalls.length = 0;
      dispatched.length = 0;
    });

    it("commit on a known branch refreshes the LOCAL copy and creates no REMOTE copy", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_COMMITTED, {
          branchId: "feature",
          revisionId: "c1",
        })
      );
      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "feature" },
      ]);
      reply(lastSendFor("feature", false).commandId, info("feature"));

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(
        confirmed.map((c) => [c.payload.entry.location, c.payload.loaded])
      ).toEqual([[LoreBranchLocation.LOCAL, true]]);
    });

    it("first push on a known branch confirms both heads loaded", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_PUSHED, {
          branchId: "feature",
          revisionId: "p1",
        })
      );
      reply(lastSendFor("feature", false).commandId, info("feature"));

      const confirmed = ofType<{
        entry: { location: LoreBranchLocation };
        loaded: boolean;
      }>(branchCopyConfirmed);
      expect(
        confirmed.map((c) => [c.payload.entry.location, c.payload.loaded])
      ).toEqual([
        [LoreBranchLocation.LOCAL, true],
        [LoreBranchLocation.REMOTE, true],
      ]);
    });

    it("push on an archived branch whose reply is active restores it", () => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      state.branchesSlice.archivedBranches.feature = entry("feature", {
        archived: true,
      });
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_PUSHED, {
          branchId: "feature",
          revisionId: "p1",
        })
      );
      reply(lastSendFor("feature", false).commandId, info("feature"));

      expect(types()).toContain(loreBranchInfo.type);
      const walks = ofType<{
        branchId: string;
        onlyLocal?: boolean;
        onlyRemote?: boolean;
      }>(revisionHistoryRequested);
      expect(
        walks.map((w) => [
          w.payload.onlyLocal ?? false,
          w.payload.onlyRemote ?? false,
        ])
      ).toEqual([
        [true, false],
        [false, true],
      ]);
    });

    it("restoring a never-pushed branch through a create notification walks its local copy only", () => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      state.branchesSlice.archivedBranches.mine = entry("mine", {
        archived: true,
      });
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_CREATED, { branchId: "mine" })
      );
      expect(types()).not.toContain(revisionHistoryRequested.type);
      reply(
        lastSendFor("mine", false).commandId,
        info("mine", { latestRemote: ZEROS })
      );

      const walks = ofType<{
        branchId: string;
        onlyLocal?: boolean;
        onlyRemote?: boolean;
      }>(revisionHistoryRequested);
      expect(
        walks.map((w) => [
          w.payload.branchId,
          w.payload.onlyLocal ?? false,
          w.payload.onlyRemote ?? false,
        ])
      ).toEqual([["mine", true, false]]);
    });

    it("push on an archived branch whose reply is still archived keeps the marker", () => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      state.branchesSlice.archivedBranches.feature = entry("feature", {
        archived: true,
      });
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_PUSHED, {
          branchId: "feature",
          revisionId: "p1",
        })
      );
      reply(
        lastSendFor("feature", false).commandId,
        info("feature", { archived: true })
      );

      expect(types()).not.toContain(loreBranchInfo.type);
      expect(types()).not.toContain(branchCopyConfirmed.type);
      expect(types()).not.toContain(revisionHistoryRequested.type);
    });

    it("commit on an archived branch leaves it archived", () => {
      state.branchesSlice.list.local = [entry("main", { isCurrent: true })];
      state.branchesSlice.archivedBranches.feature = entry("feature", {
        archived: true,
      });
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_COMMITTED, {
          branchId: "feature",
          revisionId: "c2",
        })
      );
      reply(lastSendFor("feature", false).commandId, info("feature"));

      expect(types()).not.toContain(branchCopyConfirmed.type);
    });

    it("branchArchived for a known non-personal branch writes the marker at the remote head and deletes the lanes", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_ARCHIVED, { branchId: "feature" })
      );
      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "feature" },
      ]);
      reply(lastSendFor("feature", false).commandId, info("feature"));

      const marker = ofType<{ location: LoreBranchLocation; latest: string }>(
        archivedBranchInfoReceived
      );
      expect(marker[0].payload).toMatchObject({
        location: LoreBranchLocation.REMOTE,
        latest: "feature-remote-head",
      });
      expect(types()).toContain(branchArchived.type);
    });

    it("branchArchived whose lookup fails only deletes the lanes", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_ARCHIVED, { branchId: "feature" })
      );
      fail(lastSendFor("feature", false).commandId, LORE_NOT_FOUND);

      expect(types()).toContain(branchArchived.type);
      expect(types()).not.toContain(archivedBranchInfoReceived.type);
    });

    it("an unarchive of an icon with no local copy resolves it and draws the REMOTE lane", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_UNARCHIVED, { branchId: "old" })
      );
      expect(types()[0]).toBe(archivedBranchCleared.type);
      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "old" },
        { Branch: "old", Remote: true },
      ]);
      reply(
        lastSendFor("old", false).commandId,
        info("old", { latest: ZEROS, archived: true })
      );
      reply(lastSendFor("old", true).commandId, info("old", { latest: ZEROS }));

      const confirmed = ofType<{ entry: { location: LoreBranchLocation } }>(
        branchCopyConfirmed
      );
      expect(confirmed.map((c) => c.payload.entry.location)).toEqual([
        LoreBranchLocation.REMOTE,
      ]);
    });

    it("an unarchive of a listed branch sends no lookup", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_UNARCHIVED, { branchId: "feature" })
      );
      expect(branchInfoSends()).toHaveLength(0);
    });

    it("a switch to an archived branch reveals it without a BRANCH_INFO", () => {
      state.branchesSlice.archivedBranches.old = entry("old", {
        archived: true,
      });
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_SWITCHED, {
          branchId: "old",
          revisionId: "o1",
        })
      );

      expect(
        ofType<{ branchIds: string[] }>(revealArchivedBranches)[0].payload
          .branchIds
      ).toEqual(["old"]);
      expect(branchInfoSends()).toHaveLength(0);
    });

    it("a create for an unknown branch sends only the resolver queries", () => {
      ipc.trigger(
        platform(PlatformEventTag.BRANCH_CREATED, { branchId: "new" })
      );

      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "new" },
        { Branch: "new", Remote: true },
      ]);
      expect(types()).not.toContain(revisionHistoryRequested.type);
      expect(types()).not.toContain(branchRefreshStarted.type);
    });

    it("a visible-archived event after LOCAL END resolves the unlisted pending ids", () => {
      state.branchesSlice.pendingVisibleArchivedBranchIds = [
        "hidden",
        "feature",
      ];
      ipc.trigger(
        platform(PlatformEventTag.VISIBLE_ARCHIVED_BRANCHES, {
          archivedBranchIds: ["hidden", "feature"],
        })
      );

      expect(branchInfoSends().map((c) => c.args)).toEqual([
        { Branch: "hidden" },
        { Branch: "hidden", Remote: true },
      ]);
    });
  });
});
