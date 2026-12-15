// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { LoreBranchLocation, LoreEventTag } from "@lore-vcs/sdk/types/enums";
import { vi } from "vitest";

import { createIPCMiddleware, pendingUserInfoRequests } from "./ipcMiddleware";
import { LoreCommands } from "../../types/loreCommandsTypes";
import { PlatformEventTag } from "../../types/platformEvents";
import {
  ARRIVAL_FLUSH_INTERVAL_MS,
  DATED_FETCH_CAP,
  INITIAL_LOAD_REVISION_COUNT,
  PROGRESSIVE_STEP_MIN_MS,
} from "../../utils/graph/constants";
import {
  getRevisionFetchTelemetry,
  resetRevisionFetchTelemetry,
  setRevisionFetchTelemetryEnabled,
} from "../../utils/revisionFetchTelemetry";
import {
  branchCategoryResolved,
  branchInfoRequested,
  branchListRequested,
  branchArchiveResolutionPending,
  branchMarkedRestorationPending,
  cancelPendingBranchInfo,
  loreBranchListEnd,
  remoteArchiveDetectionStarted,
  revisionInfoRequested,
} from "../actions/branchList";
import { progressiveLoadRequested } from "../actions/progressiveLoad";
import {
  getMissingParentRevisions,
  parentRevisionProbeRequested,
  revisionHistoryForRevision,
  revisionHistoryRequested,
} from "../actions/revisionHistory";
import {
  currentUserInfoRequested,
  userInfoRequested,
} from "../actions/userInfo";
import { selectAllBranchesFullyLoaded } from "../selectors/selectAllBranchesFullyLoaded";
import {
  branchArchived,
  hiddenArchivedParentRegistered,
  loreBranchListEntries,
} from "../slices/branchesSlice";
import revisionsReducer, {
  branchRefreshStarted,
  revisionsForBranchLoaded,
  revisionsForBranchesLoaded,
  setCurrentRevision,
  setGraphVisibility,
  setRewoundState,
  setProgressiveLoadStatus,
  loreRevisionHistoryBatch,
} from "../slices/revisionsSlice";
import { loreUserInfoEntry } from "../slices/usersSlice";

import type {
  IIpcProvider,
  IpcCallbackPayload,
  PlatformCallbackPayload,
  LoreCallbackPayload,
} from "../../types/types";
import type { archivedBranchInfoReceived } from "../slices/branchesSlice";
import type { IInitialStateType as IRevisionsState } from "../slices/revisionsSlice";
import type { RootState } from "../store";
import type { Store, UnknownAction } from "@reduxjs/toolkit";

const createMockIpcProvider = (): IIpcProvider & {
  triggerCallback: (payload: IpcCallbackPayload) => void;
  sendCalls: Array<{ commandId: string; commandName: string; args?: unknown }>;
} => {
  let callbackFn: ((payload: IpcCallbackPayload) => void) | null = null;
  const sendCalls: Array<{
    commandId: string;
    commandName: string;
    args?: unknown;
  }> = [];

  return {
    send(commandId: string, commandName: string, commandArgs?: unknown) {
      sendCalls.push({ commandId, commandName, args: commandArgs });
    },
    on(cb: (payload: IpcCallbackPayload) => void) {
      callbackFn = cb;
    },
    triggerCallback(payload: IpcCallbackPayload) {
      if (callbackFn) {
        callbackFn(payload);
      }
    },
    sendCalls,
  };
};

const createMockState = (
  overrides: Record<string, unknown> = {}
): Record<string, unknown> => ({
  branchesSlice: {
    list: {
      local: [],
      remote: [],
    },
    currentBranchId: null,
    archivedBranches: {},
    revealedArchivedBranchIds: [],
    pendingVisibleArchivedBranchIds: [],
    hiddenArchivedParents: {},
  },
  revisionsSlice: {
    repositoryId: null,
    list: {
      local: {},
      remote: {},
    },
    revisionsLoaded: {
      local: {},
      remote: {},
    },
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
    branchListEndedLocations: { local: true, remote: true },
    remoteArchiveDetectionPending: {},
    branchRefreshPending: {},
    branchRefreshTotal: 0,
    parentFetchPending: {},
    parentFetchTotal: 0,
  },
  usersSlice: {
    list: {},
    currentUserId: null,
  },
  filtersSlice: {
    showAllPersonalBranches: false,
    shownPersonalBranchOwners: [],
  },
  languageSlice: {
    language: "en",
    locale: "en",
    received: false,
  },
  ...overrides,
});

const tagNameMap: Record<LoreEventTag, string> = {
  [LoreEventTag.BRANCH_LIST_BEGIN]: "branch_list_begin",
  [LoreEventTag.BRANCH_LIST_ENTRY]: "branch_list_entry",
  [LoreEventTag.BRANCH_LIST_END]: "branch_list_end",
  [LoreEventTag.BRANCH_INFO]: "branch_info",
  [LoreEventTag.AUTH_USER_INFO]: "auth_user_info",
  [LoreEventTag.REVISION_HISTORY_ENTRY]: "revision_history_entry",
  [LoreEventTag.REVISION_INFO]: "revision_info",
  [LoreEventTag.METADATA]: "metadata",
  [LoreEventTag.COMPLETE]: "complete",
} as Record<LoreEventTag, string>;

const createLorePayload = (
  commandId: string,
  tag: LoreEventTag,
  data: unknown
): LoreCallbackPayload => {
  return {
    commandName: "lore:event",
    commandId,
    event: {
      tag,
      tagName: tagNameMap[tag],
      data,
    },
  } as LoreCallbackPayload;
};

const createPlatformPayload = (
  commandId: string,
  tagName: PlatformEventTag,
  data: Record<string, unknown>
): PlatformCallbackPayload => {
  return {
    commandName: "platform:event",
    commandId,
    event: JSON.stringify({ tagName, data }),
  };
};

// Branch-phase COMPLETEs are coalesced behind a timer; drain it to observe the
// store writes they produce.
const drainBranchArrivals = () => {
  vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);
};

const answerTipWalks = (
  ipcProvider: ReturnType<typeof createMockIpcProvider>,
  timestamp: number
) => {
  for (const call of [...ipcProvider.sendCalls]) {
    if (
      call.commandName !== (LoreCommands.REVISION_HISTORY as string) ||
      (call.args as { Length?: number }).Length !== 1
    ) {
      continue;
    }
    ipcProvider.triggerCallback(
      createLorePayload(call.commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
        revision: (call.args as { Revision: string }).Revision,
        revisionNumber: 1,
        parent: ["tip-parent", ""],
      })
    );
    ipcProvider.triggerCallback(
      createLorePayload(call.commandId, LoreEventTag.METADATA, {
        key: "timestamp",
        value: { tag: 0, tagName: "number", data: String(timestamp) },
      })
    );
    ipcProvider.triggerCallback(
      createLorePayload(call.commandId, LoreEventTag.COMPLETE, {})
    );
  }
};

const seedCutoffThrough = (
  ipcProvider: ReturnType<typeof createMockIpcProvider>,
  timestamp: number
) => {
  ipcProvider.triggerCallback(
    createLorePayload("cmd-bl-current", LoreEventTag.BRANCH_LIST_ENTRY, {
      location: LoreBranchLocation.LOCAL,
      id: "branch-current",
      name: "branch-current",
      category: "default",
      latest: "current-tip",
      stack: [],
      creator: "user-1",
      created: 1700000000,
      isCurrent: true,
    })
  );
  const currentWalk = ipcProvider.sendCalls.find(
    (call) =>
      call.commandName === LoreCommands.REVISION_HISTORY &&
      (call.args as { Branch?: string }).Branch === "branch-current"
  );
  if (!currentWalk) throw new Error("current branch walk was not sent");
  ipcProvider.triggerCallback(
    createLorePayload(
      currentWalk.commandId,
      LoreEventTag.REVISION_HISTORY_ENTRY,
      {
        revision: "current-tip",
        revisionNumber: 1,
        parent: ["", ""],
      }
    )
  );
  ipcProvider.triggerCallback(
    createLorePayload(currentWalk.commandId, LoreEventTag.METADATA, {
      key: "timestamp",
      value: { tag: 0, tagName: "number", data: String(timestamp) },
    })
  );
  ipcProvider.triggerCallback(
    createLorePayload(currentWalk.commandId, LoreEventTag.METADATA, {
      key: "branch",
      value: { tag: 0, tagName: "string", data: "branch-current" },
    })
  );
  ipcProvider.triggerCallback(
    createLorePayload(currentWalk.commandId, LoreEventTag.COMPLETE, {})
  );
};

describe("ipcMiddleware", () => {
  let storeMock: Pick<Store, "dispatch" | "getState">;
  let nextMock: ReturnType<typeof vi.fn>;
  let dispatchMock: ReturnType<typeof vi.fn>;
  let ipcProvider: ReturnType<typeof createMockIpcProvider>;
  let mockedState: ReturnType<typeof createMockState>;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    nextMock = vi.fn();
    dispatchMock = vi.fn();
    mockedState = createMockState();
    storeMock = {
      dispatch: dispatchMock,
      getState: () => mockedState,
    };
    ipcProvider = createMockIpcProvider();
    pendingUserInfoRequests.clear();
    // Reset module-level middleware caches (branchesWithKnownCategory,
    // detectionBranchInfoIds, pendingBranchInfoRequests) by issuing the
    // action that clears them. They are intentionally not exported.
    const resetMiddleware = createIPCMiddleware(ipcProvider)(storeMock)(
      vi.fn()
    );
    void resetMiddleware(branchListRequested());
    ipcProvider.sendCalls.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  describe("correlation ids", () => {
    const UUID_V7 =
      /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

    it("Should send a UUID v7 command id for every Lore command", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

      void middleware(branchListRequested());
      void middleware(branchInfoRequested("branch-123"));
      void middleware(
        revisionHistoryRequested({
          branchId: "branch-1",
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        })
      );
      void middleware(userInfoRequested({ userIds: ["user-1"] }));
      void middleware(currentUserInfoRequested());
      void middleware(revisionInfoRequested({ isCurrentRevision: true }));

      expect(ipcProvider.sendCalls.length).toBeGreaterThan(0);
      ipcProvider.sendCalls.forEach(({ commandId }) => {
        expect(commandId).toMatch(UUID_V7);
      });
    });

    it("Should send a unique command id per request", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

      void middleware(branchInfoRequested("branch-1"));
      void middleware(branchInfoRequested("branch-2"));

      const commandIds = ipcProvider.sendCalls.map(
        ({ commandId }) => commandId
      );
      expect(new Set(commandIds).size).toBe(commandIds.length);
    });
  });

  describe("action handlers", () => {
    describe("branchListRequested", () => {
      it("Should send explicit local and remote BRANCH_LIST commands", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchListRequested());

        expect(nextMock).toHaveBeenCalledWith(branchListRequested());
        expect(ipcProvider.sendCalls).toHaveLength(2);
        expect(ipcProvider.sendCalls.map((c) => c.commandName)).toEqual([
          LoreCommands.BRANCH_LIST,
          LoreCommands.BRANCH_LIST,
        ]);
        expect(ipcProvider.sendCalls.map((c) => c.args)).toEqual([
          { Local: true },
          { Remote: true },
        ]);
        expect(ipcProvider.sendCalls[0].commandId).not.toBe(
          ipcProvider.sendCalls[1].commandId
        );
      });
    });

    describe("branchInfoRequested", () => {
      it("Should send BRANCH_INFO command with branch id", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchInfoRequested("branch-123"));

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].commandName).toBe(
          LoreCommands.BRANCH_INFO
        );
        expect(ipcProvider.sendCalls[0].args).toEqual({
          Branch: "branch-123",
        });
      });
    });

    describe("revisionHistoryRequested", () => {
      it("Should send REVISION_HISTORY command", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "branch-1",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].commandName).toBe(
          LoreCommands.REVISION_HISTORY
        );
        expect(ipcProvider.sendCalls[0].args).toEqual({
          Revision: undefined,
          Branch: "branch-1",
          Remote: false,
          Local: true,
          Length: DATED_FETCH_CAP,
          only_branch: true,
        });
      });

      it("Should send a dated walk's explicit zero length unchanged", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({ branchId: "branch-1", date: 1, length: 0 })
        );

        expect(ipcProvider.sendCalls[0].args).toEqual(
          expect.objectContaining({ Length: 0 })
        );
      });

      it("Should send REVISION_HISTORY command with revision id", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            revisionId: "rev-123",
            branchId: "branch-1",
            onlyLocal: true,
            length: DATED_FETCH_CAP,
          })
        );

        expect(ipcProvider.sendCalls[0].args).toEqual(
          expect.objectContaining({
            Revision: "rev-123",
            Remote: undefined,
            Local: true,
            Length: DATED_FETCH_CAP,
            only_branch: true,
          })
        );
        expect(
          (ipcProvider.sendCalls[0].args as Record<string, unknown>).Branch
        ).toBeUndefined();
      });
    });

    describe("userInfoRequested", () => {
      it("Should send USER_INFO command with user ids", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(userInfoRequested({ userIds: ["user-1", "user-2"] }));

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].commandName).toBe(
          LoreCommands.USER_INFO
        );
        expect(ipcProvider.sendCalls[0].args).toEqual({
          Ids: ["user-1", "user-2"],
        });
      });
    });

    describe("currentUserInfoRequested", () => {
      it("Should send USER_INFO command without args", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(currentUserInfoRequested());

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].commandName).toBe(
          LoreCommands.USER_INFO
        );
        expect(ipcProvider.sendCalls[0].args).toBeUndefined();
      });
    });

    describe("revisionInfoRequested", () => {
      it("Should send REVISION_INFO command", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(revisionInfoRequested({ isCurrentRevision: true }));

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].commandName).toBe(
          LoreCommands.REVISION_INFO
        );
      });
    });

    describe("getMissingParentRevisions", () => {
      it("Should dispatch revisionHistoryForRevision for each parent", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          getMissingParentRevisions({
            "parent-1": "child-1",
            "parent-2": "child-2",
          })
        );

        expect(dispatchMock).toHaveBeenCalledTimes(2);
      });

      it("Should not dispatch for zeros hash", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          getMissingParentRevisions({
            "0000000000000000000000000000000000000000": "child-1",
            "parent-2": "child-2",
          })
        );

        expect(dispatchMock).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe("IPC event handlers", () => {
    describe("BRANCH_LIST_BEGIN", () => {
      it("Should dispatch loreBranchListBegin", () => {
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_BEGIN, {
            location: LoreBranchLocation.LOCAL,
          })
        );

        expect(dispatchMock).toHaveBeenCalled();
        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchListBegin",
          })
        );
      });
    });

    describe("BRANCH_LIST_ENTRY", () => {
      it("Should dispatch loreBranchListEntries and hold a non-current branch until the current branch cutoff is known", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        dispatchMock.mockClear();
        ipcProvider.sendCalls.length = 0;

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-1",
            name: "branch-1",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          })
        );

        expect(dispatchMock).toHaveBeenCalledTimes(1);
        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchListEntries",
          })
        );
      });

      it("Should request the current branch immediately with the initial-load length", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        dispatchMock.mockClear();
        ipcProvider.sendCalls.length = 0;

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-1",
            name: "branch-1",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: true,
          })
        );

        expect(dispatchMock).toHaveBeenCalledTimes(2);
        const revHistoryDispatch = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "revisions/revisionHistoryRequested"
        );
        expect(revHistoryDispatch).toBeDefined();
        expect(
          (revHistoryDispatch![0] as { payload: Record<string, unknown> })
            .payload
        ).toMatchObject({
          branchId: "branch-1",
          length: INITIAL_LOAD_REVISION_COUNT,
          onlyBranch: false,
        });
      });
    });

    describe("BRANCH_LIST_ENTRY configured revisionBatchSize", () => {
      const revisionHistoryPayloads = () =>
        dispatchMock.mock.calls
          .filter(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "revisions/revisionHistoryRequested"
          )
          .map(
            (call: unknown[]) =>
              (call[0] as { payload: Record<string, unknown> }).payload
          );

      const triggerEntry = (id: string, isCurrent: boolean) => {
        ipcProvider.triggerCallback(
          createLorePayload(`cmd-${id}`, LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id,
            name: id,
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent,
          })
        );
      };

      const requestBranchList = (revisionBatchSize?: number) => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(
          revisionBatchSize === undefined
            ? branchListRequested()
            : branchListRequested({ revisionBatchSize })
        );
        dispatchMock.mockClear();
        ipcProvider.sendCalls.length = 0;
        return middleware;
      };

      it("Should hold a non-current branch until the cutoff, then send it with the cutoff date and the configured size", () => {
        const middleware = requestBranchList(100);
        dispatchMock.mockImplementation((action: { type: string }) => {
          if (action.type === "revisions/revisionHistoryRequested") {
            void middleware(action as never);
          }
        });

        triggerEntry("branch-current", true);
        triggerEntry("branch-other", false);
        vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);

        expect(
          revisionHistoryPayloads().map((payload) => payload.branchId)
        ).toEqual(["branch-current"]);

        const { commandId } = ipcProvider.sendCalls.find(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        )!;
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-current",
            revisionNumber: 1,
            parent: ["older-rev", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { data: "1700000000" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );

        const released = revisionHistoryPayloads().filter(
          (payload) => payload.branchId === "branch-other"
        );
        expect(released).toHaveLength(1);
        expect(released[0]).toMatchObject({
          date: 1700000000,
          length: 100,
          onlyBranch: true,
        });
      });

      it("Should release a held branch with the configured size and no date when the current batch is empty", () => {
        const middleware = requestBranchList(100);
        dispatchMock.mockImplementation((action: { type: string }) => {
          if (action.type === "revisions/revisionHistoryRequested") {
            void middleware(action as never);
          }
        });

        triggerEntry("branch-current", true);
        triggerEntry("branch-other", false);
        vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);

        const { commandId } = ipcProvider.sendCalls.find(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        )!;
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );

        const released = revisionHistoryPayloads().filter(
          (payload) => payload.branchId === "branch-other"
        );
        expect(released).toHaveLength(1);
        expect(released[0]).toMatchObject({ length: 100, onlyBranch: true });
        expect(released[0].date).toBeUndefined();
      });

      it("Should use the configured size for the current branch", () => {
        requestBranchList(100);

        triggerEntry("branch-current", true);

        expect(revisionHistoryPayloads()[0]).toMatchObject({
          branchId: "branch-current",
          length: 100,
          onlyBranch: false,
        });
      });

      it("Should use the initial-load length for the current branch and hold non-current branches when no size is configured", () => {
        requestBranchList();

        triggerEntry("branch-current", true);
        triggerEntry("branch-other", false);

        const payloads = revisionHistoryPayloads();
        expect(payloads).toHaveLength(1);
        expect(payloads[0]).toMatchObject({
          branchId: "branch-current",
          length: INITIAL_LOAD_REVISION_COUNT,
          onlyBranch: false,
        });
      });

      it.each([0, -5, 1.5, NaN, Infinity])(
        "Should fall back to the no-size behavior for the unusable size %s",
        (revisionBatchSize) => {
          requestBranchList(revisionBatchSize);

          triggerEntry("branch-current", true);
          triggerEntry("branch-other", false);

          const payloads = revisionHistoryPayloads();
          expect(payloads).toHaveLength(1);
          expect(payloads[0]).toMatchObject({
            branchId: "branch-current",
            length: INITIAL_LOAD_REVISION_COUNT,
          });
        }
      );

      it("Should not apply the configured size to progressive-load requests", () => {
        mockedState = createMockState({
          branchesSlice: {
            ...(createMockState().branchesSlice as Record<string, unknown>),
            list: {
              local: [
                {
                  location: LoreBranchLocation.LOCAL,
                  id: "branch-current",
                  name: "main",
                  category: "default",
                  latest: "rev-latest",
                  stack: [],
                  creator: "u1",
                  created: 0,
                  isCurrent: true,
                },
              ],
              remote: [],
            },
            currentBranchId: "branch-current",
          },
          revisionsSlice: {
            ...(createMockState().revisionsSlice as Record<string, unknown>),
            currentCutoffDate: 1_000_000,
            initialTimeSpan: 100,
          },
        });

        const middleware = requestBranchList(100);
        triggerEntry("branch-current", true);
        expect(revisionHistoryPayloads()[0]).toMatchObject({ length: 100 });

        dispatchMock.mockClear();
        void middleware(progressiveLoadRequested());

        const payloads = revisionHistoryPayloads();
        expect(payloads.length).toBeGreaterThanOrEqual(1);
        for (const payload of payloads) {
          expect(payload.length).toBeUndefined();
        }
      });
    });

    describe("BRANCH_LIST_END", () => {
      it("Should dispatch loreBranchListEnd", () => {
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.LOCAL,
            count: 5,
          })
        );

        expect(dispatchMock).toHaveBeenCalled();
        expect(dispatchMock).toHaveBeenCalledWith({
          type: "branches/loreBranchListEnd",
          payload: { location: LoreBranchLocation.LOCAL, count: 5 },
        });
      });

      it("Should dispatch branchInfoRequested for active-branch ancestors not yet in active list, skipping in-list, zero-id, and already-archived ancestors", () => {
        const child = {
          location: LoreBranchLocation.LOCAL,
          id: "child",
          name: "child",
          category: "default",
          latest: "rev-child",
          stack: [
            { branch: "unknown-archived-ancestor", revision: "rev-root" },
            { branch: "already-in-list", revision: "rev-existing" },
            {
              branch: "00000000000000000000000000000000",
              revision: "rev-zero",
            },
            { branch: "already-archived", revision: "rev-archived" },
          ],
          creator: "user-1",
          created: 1700000000,
          isCurrent: false,
        };
        const alreadyInList = { ...child, id: "already-in-list", stack: [] };
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          // Present in remote (empty stack) so Path 3 skips them and the walk doesn't double-count their ancestors.
          list: {
            local: [child, alreadyInList],
            remote: [
              { ...child, location: LoreBranchLocation.REMOTE, stack: [] },
              { ...alreadyInList, location: LoreBranchLocation.REMOTE },
            ],
          },
          archivedBranches: {
            "already-archived": {
              ...child,
              id: "already-archived",
              location: LoreBranchLocation.REMOTE,
              archived: false,
            },
          },
        };
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        dispatchMock.mockClear();

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.LOCAL,
            count: 2,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.REMOTE,
            count: 2,
          })
        );

        const branchInfoDispatches = dispatchMock.mock.calls
          .map(
            (call: unknown[]) => call[0] as { type: string; payload: string }
          )
          .filter((a) => a.type === "branches/branchInfoRequested");
        expect(branchInfoDispatches).toHaveLength(1);
        expect(branchInfoDispatches[0].payload).toBe(
          "unknown-archived-ancestor"
        );
      });
    });

    describe("BRANCH_LIST_ENTRY batching", () => {
      const listEntry = (id: string, isCurrent = false) =>
        createLorePayload("cmd-list", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id,
          name: id,
          category: "default",
          latest: `rev-${id}`,
          stack: [],
          creator: "user-1",
          created: 1700000000,
          isCurrent,
        });
      const listEnd = () =>
        createLorePayload("cmd-list", LoreEventTag.BRANCH_LIST_END, {
          location: LoreBranchLocation.LOCAL,
          count: 3,
        });
      const dispatchedTypes = () =>
        dispatchMock.mock.calls.map(
          (call: unknown[]) => (call[0] as { type: string }).type
        );
      const entryBatches = () =>
        dispatchMock.mock.calls
          .map((call: unknown[]) => call[0] as UnknownAction)
          .filter((action) => loreBranchListEntries.match(action))
          .map((action) => action.payload.map((entry) => entry.id));

      const startList = () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        dispatchMock.mockClear();
        return middleware;
      };

      it("lands a list replayed in one task in two dispatches, the rest before loreBranchListEnd", () => {
        startList();

        ipcProvider.triggerCallback(listEntry("a"));
        ipcProvider.triggerCallback(listEntry("b"));
        ipcProvider.triggerCallback(listEntry("c"));
        ipcProvider.triggerCallback(listEnd());

        expect(entryBatches()).toEqual([["a"], ["b", "c"]]);
        const types = dispatchedTypes();
        expect(types.lastIndexOf("branchesSlice/loreBranchListEntries")).toBe(
          types.indexOf("branches/loreBranchListEnd") - 1
        );
      });

      it("starts the current branch's walk when its entry lands in a later batch", () => {
        startList();

        ipcProvider.triggerCallback(listEntry("a"));
        ipcProvider.triggerCallback(listEntry("current", true));
        expect(
          dispatchMock.mock.calls.filter(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "revisions/revisionHistoryRequested"
          )
        ).toHaveLength(0);

        ipcProvider.triggerCallback(listEnd());

        const walks = dispatchMock.mock.calls
          .map((call: unknown[]) => call[0] as UnknownAction)
          .filter((action) => revisionHistoryRequested.match(action));
        expect(walks).toHaveLength(1);
        expect(walks[0].payload).toMatchObject({
          branchId: "current",
          onlyBranch: false,
          length: INITIAL_LOAD_REVISION_COUNT,
        });
      });

      it("flushes entries streamed without BRANCH_LIST_END after ARRIVAL_FLUSH_INTERVAL_MS", () => {
        startList();

        ipcProvider.triggerCallback(listEntry("a"));
        ipcProvider.triggerCallback(listEntry("b"));
        expect(entryBatches()).toEqual([["a"]]);

        vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);

        expect(entryBatches()).toEqual([["a"], ["b"]]);
      });

      it("drops buffered entries when a new branch list is requested", () => {
        const middleware = startList();

        ipcProvider.triggerCallback(listEntry("a"));
        ipcProvider.triggerCallback(listEntry("stale"));
        void middleware(branchListRequested());
        vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);

        expect(entryBatches()).toEqual([["a"]]);
      });
    });

    describe("BRANCH_LIST_ENTRY race-safe archive clearing", () => {
      it("Should dispatch loreBranchListEntries once for an arriving branch that was previously archived (slice reducer enforces disjointness)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          archivedBranches: {
            "branch-1": {
              location: LoreBranchLocation.REMOTE,
              id: "branch-1",
              name: "branch-1",
              category: "default",
              latest: "rev",
              stack: [],
              creator: "user-1",
              created: 1700000000,
              isCurrent: false,
              archived: false,
            },
          },
        };
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        dispatchMock.mockClear();

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-1",
            name: "branch-1",
            category: "default",
            latest: "rev",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          })
        );

        const types = dispatchMock.mock.calls.map(
          (call: unknown[]) => (call[0] as { type: string }).type
        );
        expect(types).toContain("branchesSlice/loreBranchListEntries");
        // No explicit clearArchivedFromBranch dispatch is needed — the
        // loreBranchListEntries reducer itself deletes archivedBranches[id]
        // and filters revealedArchivedBranchIds.
        expect(types).not.toContain("branchesSlice/clearArchivedFromBranch");
      });
    });

    describe("BRANCH_INFO", () => {
      it("Should dispatch loreBranchInfo when branchInfoRequested was sent", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          currentUserId: "user-1",
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchInfoRequested("branch-1"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchInfo",
          })
        );
      });

      it("Should ignore BRANCH_INFO if no pending request exists", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          currentUserId: "user-1",
        };

        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchInfo",
          })
        );
      });

      it("Should ignore BRANCH_INFO if branch was deleted while request was in flight", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          currentUserId: "user-1",
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchInfoRequested("branch-1"));
        void middleware(branchArchived("branch-1"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchInfo",
          })
        );
      });

      it("Should dispatch setCurrentBranchId if creator matches current user AND no current branch is set", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          currentUserId: "user-1",
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchInfoRequested("branch-1"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchInfo",
          })
        );
        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/setCurrentBranchId",
            payload: "branch-1",
          })
        );
      });

      it("Should route a non-personal archived-detection response to archivedBranchInfoReceived (not loreBranchInfo)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Drive the detection trigger from METADATA so the middleware marks
        // this branch as detection-pending (mirrors the production flow).
        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const cmdId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "archived-branch-1" },
          })
        );
        // Mock dispatch doesn't re-route through the middleware chain in
        // tests; forward the synthetic branchInfoRequested so the matcher
        // populates pendingBranchInfoRequests as it would in production.
        void middleware(branchInfoRequested("archived-branch-1"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "archived-branch-1",
            name: "feature-x",
            category: "default",
            latest: "0000000000000000000000000000000000000000",
            latestRemote: "remote-head-hash",
            parent: "parent-id",
            branchPoint: "bp-hash",
            stack: [{ branch: "parent-id", revision: "bp-hash" }],
            creator: "user-1",
            created: 1700000000,
          })
        );

        const archivedDispatch = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "branchesSlice/archivedBranchInfoReceived"
        ) as [ReturnType<typeof archivedBranchInfoReceived>] | undefined;

        expect(archivedDispatch).toBeDefined();
        // Synthesized entry uses BRANCH_INFO.latestRemote for `latest` so the
        // REMOTE-location entry carries the remote head, not the user-scoped
        // local pointer (which is zeros for unsynced users).
        expect(archivedDispatch![0].payload).toMatchObject({
          id: "archived-branch-1",
          name: "feature-x",
          category: "default",
          latest: "remote-head-hash",
          created: 1700000000,
          stack: [{ branch: "parent-id", revision: "bp-hash" }],
        });

        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "branchesSlice/loreBranchInfo"
          )
        ).toBe(false);
      });

      it("Should synthesize an empty-archived entry when latestRemote equals branchPoint (selectEmptyBranches will detect it as empty)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const cmdId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "empty-archived-branch" },
          })
        );
        void middleware(branchInfoRequested("empty-archived-branch"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "empty-archived-branch",
            name: "feature-empty",
            category: "default",
            latest: "0000000000000000000000000000000000000000",
            latestRemote: "bp-hash",
            parent: "parent-id",
            branchPoint: "bp-hash",
            stack: [{ branch: "parent-id", revision: "bp-hash" }],
            creator: "user-1",
            created: 1700000000,
          })
        );

        const archivedDispatch = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "branchesSlice/archivedBranchInfoReceived"
        ) as [ReturnType<typeof archivedBranchInfoReceived>] | undefined;

        expect(archivedDispatch).toBeDefined();
        // For an empty branch, latestRemote equals branchPoint. The synthesized
        // entry's latest === stack[0].revision then satisfies selectEmptyBranches'
        // empty check, so the branch renders with its label on reveal.
        expect(archivedDispatch![0].payload.latest).toBe("bp-hash");
        expect(archivedDispatch![0].payload.stack[0]?.revision).toBe("bp-hash");
        expect(archivedDispatch![0].payload.latest).toBe(
          archivedDispatch![0].payload.stack[0]?.revision
        );
      });

      it("Should drop personal-branch detection results without dispatching either action, but record category as resolved", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Make this branch detection-pending (missing-parent flow path).
        // Use the same metadata-driven detection trigger used in production.
        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const commandId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "personal-archived" },
          })
        );
        // The detection trigger dispatches branchInfoRequested via storeApi
        // (a mock in this test); in production storeApi.dispatch flows back
        // through the middleware chain, populating pendingBranchInfoRequests.
        // Forward it here so the BRANCH_INFO response can be matched.
        void middleware(branchInfoRequested("personal-archived"));
        ipcProvider.triggerCallback(
          createLorePayload("cmd-info", LoreEventTag.BRANCH_INFO, {
            id: "personal-archived",
            name: "user-1+abcd",
            category: "personal",
            latest: "abc123",
            latestRemote: "0000000000000000000000000000000000000000",
            parent: "parent-id",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "branchesSlice/archivedBranchInfoReceived"
          )
        ).toBe(false);
        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "branchesSlice/loreBranchInfo"
          )
        ).toBe(false);

        // After resolution, a subsequent metadata reference to the same
        // branchId must NOT re-trigger branchInfoRequested.
        dispatchMock.mockClear();
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-y",
            revisionNumber: 2,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "personal-archived" },
          })
        );
        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
                "branches/branchInfoRequested" &&
              (call[0] as { payload: string }).payload === "personal-archived"
          )
        ).toBe(false);
      });

      it("Should skip marking archived when the detected branch has arrived in the active list between dispatch and response (race-safe re-check)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const cmdId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "racy-branch" },
          })
        );
        void middleware(branchInfoRequested("racy-branch"));

        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [
              {
                location: LoreBranchLocation.LOCAL,
                id: "racy-branch",
                name: "racy",
                category: "default",
                latest: "abc123",
                stack: [],
                creator: "user-1",
                created: 1700000000,
                isCurrent: false,
                archived: false,
              },
            ],
            remote: [],
          },
        };

        ipcProvider.triggerCallback(
          createLorePayload("cmd-info", LoreEventTag.BRANCH_INFO, {
            id: "racy-branch",
            name: "racy",
            category: "default",
            latest: "abc123",
            latestRemote: "0000000000000000000000000000000000000000",
            parent: "parent-id",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "branchesSlice/archivedBranchInfoReceived"
          )
        ).toBe(false);
      });

      it("Should dispatch loreBranchInfo only for a restoration-pending BRANCH_INFO (slice reducer enforces archive/active disjointness)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Mark the branch as restoration-pending (mirrors what
        // handleBranchCreated dispatches when branchCreated arrives for a
        // branch currently in archivedBranches).
        void middleware(branchMarkedRestorationPending("branch-1"));
        // The standard branchInfoRequested follows, registering pending.
        void middleware(branchInfoRequested("branch-1"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "feature-x",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        const branchInfoCall = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "branchesSlice/loreBranchInfo"
        );
        const clearCall = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "branchesSlice/clearArchivedFromBranch"
        );
        const archivedCall = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "branchesSlice/archivedBranchInfoReceived"
        );

        expect(branchInfoCall).toBeDefined();
        // The loreBranchInfo reducer itself deletes archivedBranches[id]
        // and filters revealedArchivedBranchIds — no separate
        // clearArchivedFromBranch dispatch is needed.
        expect(clearCall).toBeUndefined();
        // Must NOT route through detection path on the restore branch.
        expect(archivedCall).toBeUndefined();
      });

      it("Should skip BRANCH_INFO refetch for a branch marked via branchCategoryResolved (smooth-archive cache mark)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchCategoryResolved("smooth-archived"));

        ipcProvider.sendCalls.length = 0;
        dispatchMock.mockClear();

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const cmdId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "smooth-archived" },
          })
        );

        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
                "branches/branchInfoRequested" &&
              (call[0] as { payload: string }).payload === "smooth-archived"
          )
        ).toBe(false);
      });

      it("Should clear the known-category cache on branchListRequested", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchCategoryResolved("smooth-archived"));
        void middleware(branchListRequested());

        ipcProvider.sendCalls.length = 0;
        dispatchMock.mockClear();

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const cmdId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "smooth-archived" },
          })
        );

        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
                "branches/branchInfoRequested" &&
              (call[0] as { payload: string }).payload === "smooth-archived"
          )
        ).toBe(true);
      });

      it("Should clear restoration-pending state on branchListRequested", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Mark restoration-pending, then reset via branchListRequested.
        void middleware(branchMarkedRestorationPending("branch-1"));
        void middleware(branchListRequested());

        // After reset, a BRANCH_INFO arrival for branch-1 must take the
        // default loreBranchInfo path, not the restore path.
        void middleware(branchInfoRequested("branch-1"));
        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "feature-x",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "branchesSlice/clearArchivedFromBranch"
          )
        ).toBe(false);
        expect(
          dispatchMock.mock.calls.some(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "branchesSlice/loreBranchInfo"
          )
        ).toBe(true);
      });

      it("Should NOT dispatch setCurrentBranchId if currentBranchId is already set or creator does not match", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          currentUserId: "user-1",
        };
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          currentBranchId: "existing-branch-id",
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(branchInfoRequested("branch-1"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.BRANCH_INFO, {
            id: "branch-1",
            name: "main",
            category: "default",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-1",
            created: 1700000000,
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchInfo",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/setCurrentBranchId",
          })
        );

        dispatchMock.mockClear();

        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          currentBranchId: null,
        };

        void middleware(branchInfoRequested("branch-2"));

        ipcProvider.triggerCallback(
          createLorePayload("cmd-2", LoreEventTag.BRANCH_INFO, {
            id: "branch-2",
            name: "other-user-branch",
            category: "personal",
            latest: "abc123",
            latestRemote: "def456",
            parent: "parent-1",
            branchPoint: "bp-hash",
            creator: "user-2",
            created: 1700000000,
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/loreBranchInfo",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/setCurrentBranchId",
          })
        );
      });
    });

    describe("AUTH_USER_INFO", () => {
      it("Should dispatch loreUserInfoEntry", () => {
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-1", LoreEventTag.AUTH_USER_INFO, {
            id: "user-1",
            name: "John Doe",
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "usersSlice/loreUserInfoEntry",
          })
        );
      });

      it("Should dispatch setCurrentUserId when commandId matches current user command", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(currentUserInfoRequested());

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.AUTH_USER_INFO, {
            id: "current-user",
            name: "Current User",
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "usersSlice/setCurrentUserId",
          })
        );
      });
    });

    describe("Negative caching for failed user info lookups", () => {
      it("Should cache unresolved IDs on ERROR so they are not stranded in flight", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(userInfoRequested({ userIds: ["user-1"] }));

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 1 })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          loreUserInfoEntry({
            id: "user-1",
            name: "[Unknown user]",
            isUnresolved: true,
          })
        );
      });

      it("Should release the in-flight entry on ERROR so the id can be re-requested", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(userInfoRequested({ userIds: ["user-1"] }));
        const firstCommandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(firstCommandId, LoreEventTag.COMPLETE, {
            status: 1,
          })
        );

        void middleware(userInfoRequested({ userIds: ["user-1"] }));

        expect(ipcProvider.sendCalls).toHaveLength(2);
      });

      it('Should dispatch "[Unknown user]" for unresolved IDs on successful COMPLETE', () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(userInfoRequested({ userIds: ["user-1", "user-2"] }));

        const commandId = ipcProvider.sendCalls[0].commandId;

        // Only user-1 resolves successfully
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.AUTH_USER_INFO, {
            id: "user-1",
            name: "Real User",
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 0 })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          loreUserInfoEntry({ id: "user-1", name: "Real User" })
        );
        expect(dispatchMock).toHaveBeenCalledWith(
          loreUserInfoEntry({
            id: "user-2",
            name: "[Unknown user]",
            isUnresolved: true,
          })
        );
      });

      it("Should cache unresolved IDs on non-zero COMPLETE (resolved users already handled)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          userInfoRequested({ userIds: ["good-user", "deleted-user"] })
        );

        const commandId = ipcProvider.sendCalls[0].commandId;

        // Lore resolves the good user even when batch has non-zero status
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.AUTH_USER_INFO, {
            id: "good-user",
            name: "Good User",
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 1 })
        );

        // good-user was resolved normally
        expect(dispatchMock).toHaveBeenCalledWith(
          loreUserInfoEntry({ id: "good-user", name: "Good User" })
        );
        // deleted-user gets cached as unknown
        expect(dispatchMock).toHaveBeenCalledWith(
          loreUserInfoEntry({
            id: "deleted-user",
            name: "[Unknown user]",
            isUnresolved: true,
          })
        );
      });

      it("Should not re-request user info for negatively cached users", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          list: {
            "deleted-user": { name: "[Unknown user]", isUnresolved: true },
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "branch-1",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "committed-by",
            value: { data: "deleted-user" },
          })
        );

        const sendCallsBeforeComplete = ipcProvider.sendCalls.length;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
        drainBranchArrivals();

        // "deleted-user" is fully deduped — no USER_INFO command sent for it,
        // even though userInfoRequested is still dispatched (see Should still
        // dispatch userInfoRequested when fully deduped).
        expect(ipcProvider.sendCalls).toHaveLength(sendCallsBeforeComplete);
      });

      it("Should still dispatch userInfoRequested when fully deduped, but send no IPC command and register no pending entry", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          list: {
            "deleted-user": { name: "[Unknown user]", isUnresolved: true },
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(userInfoRequested({ userIds: ["deleted-user"] }));

        expect(nextMock).toHaveBeenCalledWith(
          userInfoRequested({ userIds: ["deleted-user"] })
        );
        expect(ipcProvider.sendCalls).toHaveLength(0);
        expect(pendingUserInfoRequests.size).toBe(0);
      });

      it("Should not re-request user info for IDs already in-flight", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Simulate a prior userInfoRequested that's still in-flight
        void middleware(userInfoRequested({ userIds: ["user-1"] }));

        // Now a revision history completes with the same user ID
        void middleware(
          revisionHistoryRequested({
            branchId: "branch-1",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const cmdId =
          ipcProvider.sendCalls[ipcProvider.sendCalls.length - 1].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.METADATA, {
            key: "committed-by",
            value: { data: "user-1" },
          })
        );

        const sendCallsBeforeComplete = ipcProvider.sendCalls.length;

        ipcProvider.triggerCallback(
          createLorePayload(cmdId, LoreEventTag.COMPLETE, {})
        );
        drainBranchArrivals();

        // user-1 should NOT be re-requested via IPC since it's already in-flight
        expect(ipcProvider.sendCalls).toHaveLength(sendCallsBeforeComplete);
      });

      it("Should send only the remainder when a batch is partially deduped", () => {
        void createIPCMiddleware(ipcProvider)(storeMock)(nextMock)(
          userInfoRequested({ userIds: ["user-1"] })
        );
        ipcProvider.sendCalls.length = 0;
        dispatchMock.mockClear();

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(userInfoRequested({ userIds: ["user-1", "user-2"] }));

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].args).toEqual({ Ids: ["user-2"] });
      });
    });

    describe("REVISION_INFO", () => {
      it("Should dispatch setCurrentRevision when commandId matches current revision command", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(revisionInfoRequested({ isCurrentRevision: true }));

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_INFO, {
            revision: "rev-123",
            revisionNumber: 42,
            parent: ["parent-1", ""],
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          setCurrentRevision("rev-123")
        );
      });

      it("Should not dispatch setCurrentRevision when commandId does not match", () => {
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createLorePayload("random-cmd", LoreEventTag.REVISION_INFO, {
            revision: "rev-123",
            revisionNumber: 42,
            parent: ["parent-1", ""],
          })
        );

        expect(dispatchMock).not.toHaveBeenCalledWith(
          setCurrentRevision(expect.any(String) as string)
        );
      });
    });

    describe("missing-parent BRANCH_INFO trigger", () => {
      const triggerRevisionWithBranchMetadata = (
        commandId: string,
        branchId: string
      ) => {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: branchId },
          })
        );
      };

      it("Should dispatch branchInfoRequested when metadata.branch references a branch not in active list", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const commandId = ipcProvider.sendCalls[0].commandId;
        triggerRevisionWithBranchMetadata(commandId, "unknown-branch");

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "unknown-branch"
        );
        expect(requested).toBeDefined();
      });

      it("Should NOT dispatch branchInfoRequested when branch is already in active list", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [
              {
                location: LoreBranchLocation.LOCAL,
                id: "active-branch",
                name: "main",
                category: "default",
                latest: "abc123",
                stack: [],
                creator: "user-1",
                created: 1700000000,
                isCurrent: false,
                archived: false,
              },
            ],
            remote: [],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const commandId = ipcProvider.sendCalls[0].commandId;
        triggerRevisionWithBranchMetadata(commandId, "active-branch");

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "active-branch"
        );
        expect(requested).toBeUndefined();
      });

      it("Should NOT dispatch branchInfoRequested for a branchId whose category has already been resolved", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // First, resolve the branchId via a normal detection round-trip so
        // the middleware records the category internally.
        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const firstCmd = ipcProvider.sendCalls[0].commandId;
        triggerRevisionWithBranchMetadata(firstCmd, "resolved-branch");
        void middleware(branchInfoRequested("resolved-branch"));
        ipcProvider.triggerCallback(
          createLorePayload("cmd-info", LoreEventTag.BRANCH_INFO, {
            id: "resolved-branch",
            name: "user-1+abcd",
            category: "personal",
            latest: "abc",
            latestRemote: "0000000000000000000000000000000000000000",
            parent: "p",
            branchPoint: "bp",
            creator: "user-1",
            created: 1700000000,
          })
        );
        dispatchMock.mockClear();

        // Now surface the same branchId via a second metadata reference.
        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "another-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const secondCmd = ipcProvider.sendCalls[1].commandId;
        triggerRevisionWithBranchMetadata(secondCmd, "resolved-branch");

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "resolved-branch"
        );
        expect(requested).toBeUndefined();
      });

      it("Should NOT dispatch a duplicate branchInfoRequested for a branchId already in-flight", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Seed the in-flight set via a normal branchInfoRequested first.
        void middleware(branchInfoRequested("in-flight-branch"));
        dispatchMock.mockClear();

        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const commandId = ipcProvider.sendCalls[1].commandId;
        triggerRevisionWithBranchMetadata(commandId, "in-flight-branch");

        const dupe = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "in-flight-branch"
        );
        expect(dupe).toBeUndefined();
      });
    });

    describe("Path 3 remote-archive detection", () => {
      const localEntry = (
        overrides: Partial<{
          id: string;
          name: string;
          category: string;
          latest: string;
          stackBranch: string;
          stackRevision: string;
          isCurrent: boolean;
        }> = {}
      ) => ({
        location: LoreBranchLocation.LOCAL,
        id: overrides.id ?? "branch-only-local",
        name: overrides.name ?? "feature",
        category: overrides.category ?? "default",
        latest: overrides.latest ?? "rev-latest",
        stack:
          overrides.stackBranch !== undefined
            ? [
                {
                  branch: overrides.stackBranch,
                  revision: overrides.stackRevision ?? "fork-rev",
                },
              ]
            : [],
        creator: "user-1",
        created: 1700000000,
        isCurrent: overrides.isCurrent ?? false,
        archived: false,
      });

      const fireBothBranchListEnds = (commandId: string) => {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.LOCAL,
            count: 0,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.REMOTE,
            count: 0,
          })
        );
      };

      const sendBranchInfo = (
        commandId: string,
        data: Partial<{
          id: string;
          name: string;
          category: string;
          latest: string;
          latestRemote: string;
          parent: string;
          branchPoint: string;
          stack: Array<{ branch: string; revision: string }>;
          creator: string;
          created: number;
          archived: boolean;
        }>
      ) => {
        const parent = data.parent ?? "parent-branch";
        const branchPoint = data.branchPoint ?? "fork-rev";
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_INFO, {
            id: data.id ?? "branch-only-local",
            name: data.name ?? "feature",
            category: data.category ?? "default",
            latest: data.latest ?? "rev-latest",
            latestRemote: data.latestRemote ?? "rev-latest",
            parent,
            branchPoint,
            stack: data.stack ?? [{ branch: parent, revision: branchPoint }],
            creator: data.creator ?? "user-1",
            created: data.created ?? 1700000000,
            archived: data.archived ?? false,
          })
        );
      };

      const replayBranchInfoRequests = (
        middleware: (action: unknown) => unknown,
        dataForId: (id: string) => Partial<{
          id: string;
          name: string;
          category: string;
          latest: string;
          latestRemote: string;
          parent: string;
          branchPoint: string;
          creator: string;
          created: number;
          archived: boolean;
        }> = () => ({})
      ): string[] => {
        const ids = dispatchMock.mock.calls
          .map(
            (call: unknown[]) => call[0] as { type: string; payload: string }
          )
          .filter((a) => a.type === "branches/branchInfoRequested")
          .map((a) => a.payload);
        for (const id of ids) {
          void middleware(branchInfoRequested(id));
          sendBranchInfo(`replay-${id}`, { id, ...dataForId(id) });
        }
        return ids;
      };

      it("Should dispatch branchInfoRequested for every non-personal local entry absent from remote", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [
              localEntry({ id: "a", name: "feat-a" }),
              localEntry({ id: "b", name: "feat-b" }),
              localEntry({ id: "c", name: "feat-c", category: "personal" }),
            ],
            remote: [localEntry({ id: "b", name: "feat-b" })],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);

        const requested = dispatchMock.mock.calls
          .map(
            (call: unknown[]) => call[0] as { type: string; payload: string }
          )
          .filter((a) => a.type === "branches/branchInfoRequested")
          .map((a) => a.payload);
        expect(requested).toEqual(["a"]);
      });

      it("Should NOT dispatch trigger after only one BRANCH_LIST_END (local) — needs both", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [localEntry({ id: "a" })],
            remote: [],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.LOCAL,
            count: 0,
          })
        );

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "branches/branchInfoRequested"
        );
        expect(requested).toBeUndefined();
      });

      it("Should fire exactly once even if a duplicate BRANCH_LIST_END arrives", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [localEntry({ id: "a" })],
            remote: [],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.REMOTE,
            count: 0,
          })
        );

        const requested = dispatchMock.mock.calls.filter(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "a"
        );
        expect(requested).toHaveLength(1);
      });

      it("Should exclude branches present in list.remote", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [localEntry({ id: "a" })],
            remote: [localEntry({ id: "a" })],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "a"
        );
        expect(requested).toBeUndefined();
      });

      it("Should exclude personal branches at trigger time", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [localEntry({ id: "p", category: "personal" })],
            remote: [],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "p"
        );
        expect(requested).toBeUndefined();
      });

      it("Should exclude branches already in archivedBranches", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [localEntry({ id: "a" })],
            remote: [],
          },
          archivedBranches: { a: localEntry({ id: "a" }) },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "a"
        );
        expect(requested).toBeUndefined();
      });

      it("Should bail (no dispatch) when archivedBranches already has the branch by the time BRANCH_INFO arrives", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [localEntry({ id: "a" })],
            remote: [],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        // Path 1 races ahead — archivedBranches now populated.
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          archivedBranches: { a: localEntry({ id: "a" }) },
        };
        // Replay the BRANCH_INFO request that Path 3 dispatched (mock dispatch
        // doesn't loop back through the middleware chain).
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "a" });

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "branchesSlice/branchArchived" })
        );
      });

      it("Should bail with no dispatch when latestRemote is empty (never-pushed branch)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "a", latestRemote: "" });

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "branchesSlice/loreBranchInfo" })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "branchesSlice/branchArchived" })
        );
      });

      it("Should also bail when latestRemote is all-zeros (never-pushed sentinel)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", {
          id: "a",
          latestRemote:
            "0000000000000000000000000000000000000000000000000000000000000000",
        });

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "branchesSlice/branchArchived" })
        );
      });

      it("Should run full smooth-archive triple for empty-no-children case (Path 3 diverges from Path 1's carve-out)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [
              localEntry({
                id: "empty",
                latest: "fork-rev",
                stackBranch: "parent-branch",
                stackRevision: "fork-rev",
              }),
            ],
            remote: [],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("empty"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "empty" });

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",

            payload: expect.objectContaining({ id: "empty" }),
          })
        );
        expect(dispatchMock).toHaveBeenCalledWith(
          branchCategoryResolved("empty")
        );
        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("empty"));
      });

      it("Should register as archived for empty-with-children case", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [
              localEntry({
                id: "empty-parent",
                latest: "fork-rev",
                stackBranch: "main",
                stackRevision: "fork-rev",
              }),
              localEntry({
                id: "child",
                stackBranch: "empty-parent",
                stackRevision: "fork-rev-2",
              }),
            ],
            remote: [
              localEntry({
                id: "child",
                stackBranch: "empty-parent",
                stackRevision: "fork-rev-2",
              }),
            ],
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("empty-parent"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "empty-parent" });

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",

            payload: expect.objectContaining({ id: "empty-parent" }),
          })
        );
        expect(dispatchMock).toHaveBeenCalledWith(
          branchCategoryResolved("empty-parent")
        );
        expect(dispatchMock).toHaveBeenCalledWith(
          branchArchived("empty-parent")
        );
      });

      it("Should run full smooth-archive triple on confirmed remote archive, recording the remote copy", () => {
        const entry = localEntry({ id: "a", latest: "local-tip" });
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [entry], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "a", latestRemote: "remote-tip" });

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
            payload: expect.objectContaining({
              id: "a",
              location: LoreBranchLocation.REMOTE,
              latest: "remote-tip",
              stack: entry.stack,
            }),
          })
        );
        expect(dispatchMock).toHaveBeenCalledWith(branchCategoryResolved("a"));
        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/setCurrentBranchId",
          })
        );
      });

      it("Should reset the Path 3 gate on branchListRequested (re-fire on next cycle)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        // First cycle.
        void middleware(branchListRequested());
        fireBothBranchListEnds(ipcProvider.sendCalls[0].commandId);
        dispatchMock.mockClear();
        ipcProvider.sendCalls.length = 0;

        // Second cycle — Path 3 must fire again.
        void middleware(branchListRequested());
        fireBothBranchListEnds(ipcProvider.sendCalls[0].commandId);

        const requested = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "branches/branchInfoRequested" &&
            (call[0] as { payload: string }).payload === "a"
        );
        expect(requested).toBeDefined();
      });

      it("Should dispatch remoteArchiveDetectionStarted BEFORE loreBranchListEnd for the second END (gate-ordering invariant)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        // First END (LOCAL): no Path 3 trigger yet, no Started dispatch.
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.LOCAL,
            count: 1,
          })
        );
        dispatchMock.mockClear();
        // Second END (REMOTE): triggers Path 3.
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.REMOTE,
            count: 0,
          })
        );

        const calls = dispatchMock.mock.calls.map(
          (c: unknown[]) => (c[0] as { type: string }).type
        );
        const startedIdx = calls.indexOf(
          "branches/remoteArchiveDetectionStarted"
        );
        const endIdx = calls.indexOf("branches/loreBranchListEnd");
        expect(startedIdx).toBeGreaterThanOrEqual(0);
        expect(endIdx).toBeGreaterThanOrEqual(0);
        expect(startedIdx).toBeLessThan(endIdx);
      });

      it("Should NOT dispatch remoteArchiveDetectionStarted when no Path 3 candidates exist", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branches/remoteArchiveDetectionStarted",
          })
        );
      });

      it("Should dispatch remoteArchiveDetectionResolved when Path 3 bails (Case A — empty latestRemote)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "a", latestRemote: "" });

        expect(dispatchMock).toHaveBeenCalledWith({
          type: "branches/remoteArchiveDetectionResolved",
          payload: "a",
        });
      });

      it("Should dispatch remoteArchiveDetectionResolved when Path 3 dedups (archivedBranches already populated)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          archivedBranches: { a: localEntry({ id: "a" }) },
        };
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "a" });

        expect(dispatchMock).toHaveBeenCalledWith({
          type: "branches/remoteArchiveDetectionResolved",
          payload: "a",
        });
      });

      it("Should NOT dispatch remoteArchiveDetectionResolved when Path 3 archives (branchArchived matcher clears pending)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        const commandId = ipcProvider.sendCalls[0].commandId;
        fireBothBranchListEnds(commandId);
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();
        sendBranchInfo("cmd-info", { id: "a" });

        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branches/remoteArchiveDetectionResolved",
          })
        );
      });

      it("Should register archive + dispatch branchArchived when disambiguation response has non-zero latest AND archived=false (user has local copy, not locally archived)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "a",
          latest: "local-head-hash",
          latestRemote: "0000000000000000000000000000000000000000",
          parent: "parent-branch",
          branchPoint: "fork-rev",
          stack: [{ branch: "parent-branch", revision: "fork-rev" }],
          archived: false,
        });

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",

            payload: expect.objectContaining({
              id: "a",
              latest: "local-head-hash",
              location: LoreBranchLocation.LOCAL,
              archived: true,
              stack: [{ branch: "parent-branch", revision: "fork-rev" }],
            }),
          })
        );
        expect(dispatchMock).toHaveBeenCalledWith(branchCategoryResolved("a"));
        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
      });

      it("Should dispatch only branchArchived when disambiguation response has non-zero latest AND archived=true (own-archive of committed branch)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "a",
          latest: "local-head-hash",
          latestRemote: "local-head-hash",
          archived: true,
        });

        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          branchCategoryResolved("a")
        );
      });

      it("Should dispatch only branchArchived when disambiguation response has zero latest AND archived=true (defensive edge case)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "a",
          latest: "0000000000000000000000000000000000000000",
          latestRemote: "0000000000000000000000000000000000000000",
          archived: true,
        });

        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
      });

      it("Should dispatch only branchArchived when disambiguation response has zero latest (user never had local copy)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "a",
          latest: "0000000000000000000000000000000000000000",
          latestRemote: "0000000000000000000000000000000000000000",
        });

        expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          branchCategoryResolved("a")
        );
      });

      it.each([["COMPLETE", LoreEventTag.COMPLETE]])(
        "Should dispatch branchArchived when the disambiguation BRANCH_INFO terminates with %s and no data event (branch no longer listed)",
        (_name, terminalTag) => {
          mockedState.branchesSlice = {
            ...(mockedState.branchesSlice as Record<string, unknown>),
            list: { local: [localEntry({ id: "a" })], remote: [] },
          };

          const middleware =
            createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
          void middleware(branchArchiveResolutionPending("a"));
          void middleware(branchInfoRequested("a"));
          const commandId = ipcProvider.sendCalls[0].commandId;
          dispatchMock.mockClear();

          ipcProvider.triggerCallback(
            createLorePayload(commandId, terminalTag, { status: 0 })
          );

          expect(dispatchMock).toHaveBeenCalledWith(branchArchived("a"));
          expect(dispatchMock).not.toHaveBeenCalledWith(
            expect.objectContaining({
              type: "branchesSlice/archivedBranchInfoReceived",
            })
          );
        }
      );

      it("Should not dispatch a second branchArchived on COMPLETE after the disambiguation data event resolved it", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        const commandId = ipcProvider.sendCalls[0].commandId;
        sendBranchInfo(commandId, {
          id: "a",
          latest: "0000000000000000000000000000000000000000",
        });
        dispatchMock.mockClear();

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 0 })
        );

        expect(dispatchMock).not.toHaveBeenCalledWith(branchArchived("a"));
      });

      it("Should route a restore BRANCH_INFO through the restore path once a data-less disambiguation has resolved", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        const archiveCommandId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(archiveCommandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );
        // The real store routes the dispatched branchArchived back through the
        // middleware, which clears the pending sets.
        void middleware(branchArchived("a"));

        void middleware(branchMarkedRestorationPending("a"));
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-restore", {
          id: "a",
          latest: "local-head-hash",
          archived: false,
        });

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({ type: "branchesSlice/loreBranchInfo" })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(branchArchived("a"));
      });

      it("Should not treat disambiguation as remote-archive detection (they use different pending sets)", () => {
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: { local: [localEntry({ id: "a" })], remote: [] },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "a",
          latest: "0000000000000000000000000000000000000000",
        });

        // remoteArchiveDetectionResolved is a Path 3 signal — must not fire here.
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branches/remoteArchiveDetectionResolved",
          })
        );
      });

      it("Should clear archiveResolutionPendingIds on branchListRequested (in-flight requests do not leak across sessions)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchArchiveResolutionPending("a"));
        void middleware(branchInfoRequested("a"));
        // Reset session before response arrives.
        void middleware(branchListRequested());
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "a",
          latest: "local-head-hash",
        });

        // With the pending set cleared, the pendingBranchInfoRequests guard at the
        // top of the BRANCH_INFO handler returns early. No dispatches expected.
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(branchArchived("a"));
      });

      it("Should not affect Path 2 detection routing (regression guard)", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        // Drive a Path 2 detection: a missing-parent BRANCH_INFO referencing a
        // branch NOT in any active list, with category: "default".
        void middleware(
          revisionHistoryRequested({
            branchId: "",
            revisionId: "parent-rev",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );
        const commandId = ipcProvider.sendCalls[0].commandId;
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-x",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "path2-archived" },
          })
        );
        void middleware(branchInfoRequested("path2-archived"));
        dispatchMock.mockClear();

        sendBranchInfo("cmd-info", {
          id: "path2-archived",
          category: "default",
        });

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branchesSlice/archivedBranchInfoReceived",

            payload: expect.objectContaining({ id: "path2-archived" }),
          })
        );
        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "branchesSlice/loreBranchInfo" })
        );
      });

      describe("Path 2 END gating", () => {
        it("Should dispatch no Path 2 branchInfoRequested on the first BRANCH_LIST_END", () => {
          const child = localEntry({
            id: "child",
            stackBranch: "ancestor-x",
            stackRevision: "rev-root",
          });
          mockedState.branchesSlice = {
            ...(mockedState.branchesSlice as Record<string, unknown>),
            list: { local: [child], remote: [] },
          };
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
          dispatchMock.mockClear();

          ipcProvider.triggerCallback(
            createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
              location: LoreBranchLocation.LOCAL,
              count: 1,
            })
          );

          expect(dispatchMock).not.toHaveBeenCalledWith(
            expect.objectContaining({
              type: "branches/branchInfoRequested",
              payload: "ancestor-x",
            })
          );
        });

        it("Should never synthesize an archived entry for a branch absent at the first END but present by the second (goal 1)", () => {
          const child = localEntry({
            id: "child",
            stackBranch: "ancestor-x",
            stackRevision: "rev-root",
          });
          mockedState.branchesSlice = {
            ...(mockedState.branchesSlice as Record<string, unknown>),
            list: { local: [child], remote: [] },
          };
          const middleware =
            createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
          dispatchMock.mockClear();

          ipcProvider.triggerCallback(
            createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
              location: LoreBranchLocation.LOCAL,
              count: 1,
            })
          );
          replayBranchInfoRequests(middleware);

          expect(dispatchMock).not.toHaveBeenCalledWith(
            expect.objectContaining({
              type: "branchesSlice/archivedBranchInfoReceived",
            })
          );
        });

        it("Should not let a Path 2 probe on the first END starve Path 3's candidate scan on the second (REMOTE-first regression)", () => {
          const remoteChild = {
            ...localEntry({
              id: "child-remote",
              stackBranch: "feature",
              stackRevision: "rev-x",
            }),
            location: LoreBranchLocation.REMOTE,
          };
          mockedState.branchesSlice = {
            ...(mockedState.branchesSlice as Record<string, unknown>),
            list: { local: [], remote: [remoteChild] },
          };

          const middleware =
            createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
          void middleware(branchListRequested());
          const commandId = ipcProvider.sendCalls[0].commandId;

          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
              location: LoreBranchLocation.REMOTE,
              count: 1,
            })
          );
          replayBranchInfoRequests(middleware);

          mockedState.branchesSlice = {
            ...(mockedState.branchesSlice as Record<string, unknown>),
            list: {
              local: [localEntry({ id: "feature", name: "feature" })],
              remote: [remoteChild],
            },
          };
          dispatchMock.mockClear();
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.BRANCH_LIST_END, {
              location: LoreBranchLocation.LOCAL,
              count: 1,
            })
          );

          const started = dispatchMock.mock.calls
            .map(
              (call: unknown[]) =>
                call[0] as { type: string; payload: string[] }
            )
            .find((a) => a.type === "branches/remoteArchiveDetectionStarted");
          expect(started).toBeDefined();
          expect(started?.payload ?? []).toContain("feature");
        });

        it("Should still detect and archive a genuinely archived ancestor absent from both lists after both ENDs (no-regression, goal 4)", () => {
          const child = localEntry({
            id: "child",
            stackBranch: "ghost-ancestor",
            stackRevision: "rev-root",
          });
          mockedState.branchesSlice = {
            ...(mockedState.branchesSlice as Record<string, unknown>),
            list: { local: [child], remote: [] },
          };

          const middleware =
            createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
          const commandId = "cmd-1";
          fireBothBranchListEnds(commandId);

          const ids = replayBranchInfoRequests(middleware);

          expect(ids).toContain("ghost-ancestor");
          expect(dispatchMock).toHaveBeenCalledWith(
            expect.objectContaining({
              type: "branchesSlice/archivedBranchInfoReceived",

              payload: expect.objectContaining({ id: "ghost-ancestor" }),
            })
          );
        });

        it("Should produce identical detection dispatches for LOCAL-then-REMOTE and REMOTE-then-LOCAL END order (goal 2)", () => {
          const DETECTION_TYPES = new Set([
            "branches/branchInfoRequested",
            "branches/remoteArchiveDetectionStarted",
            "branchesSlice/archivedBranchInfoReceived",
          ]);
          const finalLocal = [localEntry({ id: "feature", name: "feature" })];
          const finalRemote = [
            {
              ...localEntry({
                id: "child-remote",
                stackBranch: "feature",
                stackRevision: "rev-x",
              }),
              location: LoreBranchLocation.REMOTE,
            },
          ];

          const runOrder = (order: LoreBranchLocation[]) => {
            mockedState = createMockState();
            storeMock = { dispatch: dispatchMock, getState: () => mockedState };
            dispatchMock.mockClear();

            const middleware =
              createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
            void middleware(branchListRequested());
            dispatchMock.mockClear();

            let local: typeof finalLocal = [];
            let remote: typeof finalRemote = [];
            for (const location of order) {
              if (location === LoreBranchLocation.LOCAL) local = finalLocal;
              else remote = finalRemote;
              mockedState.branchesSlice = {
                ...(mockedState.branchesSlice as Record<string, unknown>),
                list: { local, remote },
              };
              ipcProvider.triggerCallback(
                createLorePayload("cmd-order", LoreEventTag.BRANCH_LIST_END, {
                  location,
                  count: 1,
                })
              );
            }
            replayBranchInfoRequests(middleware);

            return dispatchMock.mock.calls
              .map(
                (call: unknown[]) =>
                  call[0] as { type: string; payload: unknown }
              )
              .filter((a) => DETECTION_TYPES.has(a.type));
          };

          const localFirst = runOrder([
            LoreBranchLocation.LOCAL,
            LoreBranchLocation.REMOTE,
          ]);
          const remoteFirst = runOrder([
            LoreBranchLocation.REMOTE,
            LoreBranchLocation.LOCAL,
          ]);

          expect(localFirst).toEqual(remoteFirst);
        });
      });
    });

    describe("REVISION_HISTORY_ENTRY + METADATA + COMPLETE flow", () => {
      it("Should batch revision entries and dispatch on COMPLETE", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "branch-1",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { data: "1700000000" },
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "message",
            value: { data: "Test commit" },
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "committed-by",
            value: { data: "user-1" },
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
        drainBranchArrivals();

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "revisionsSlice/loreRevisionHistoryBatch",
          })
        );
        expect(dispatchMock).toHaveBeenCalledWith(
          revisionsForBranchesLoaded([
            { location: LoreBranchLocation.LOCAL, branchId: "branch-1" },
          ])
        );
      });

      it("Should batch multiple revision entries", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "branch-1",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { data: "1700000000" },
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-2",
            revisionNumber: 2,
            parent: ["rev-1", ""],
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { data: "1700000001" },
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
        drainBranchArrivals();

        const batchCall = dispatchMock.mock.calls.find(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "revisionsSlice/loreRevisionHistoryBatch"
        ) as [{ payload: { entries: unknown[] } }] | undefined;

        expect(batchCall).toBeDefined();
        expect(batchCall?.[0].payload.entries).toHaveLength(2);
      });

      it("Should not dispatch userInfoRequested for revision author metadata", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(
          revisionHistoryRequested({
            branchId: "branch-1",
            onlyLocal: true,
            onlyRemote: false,
            length: DATED_FETCH_CAP,
          })
        );

        const commandId = ipcProvider.sendCalls[0].commandId;

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );

        for (const key of [
          "committed-by",
          "created-by",
          "reviewed-by",
          "merged-by",
        ]) {
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.METADATA, {
              key,
              value: { data: `${key}-user` },
            })
          );
        }

        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
        drainBranchArrivals();

        expect(dispatchMock).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: "auth/userInfo" })
        );
      });

      it("Should drop already-known ids and send only the remainder when userInfoRequested is handled directly", () => {
        mockedState.usersSlice = {
          ...(mockedState.usersSlice as Record<string, unknown>),
          list: {
            "user-1": { name: "Existing User" },
          },
        };

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(userInfoRequested({ userIds: ["user-1", "user-2"] }));

        expect(ipcProvider.sendCalls).toHaveLength(1);
        expect(ipcProvider.sendCalls[0].args).toEqual({ Ids: ["user-2"] });
      });
    });

    describe("platform events", () => {
      it("Should handle valid platform event and call handler", () => {
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createPlatformPayload("cmd-1", PlatformEventTag.BRANCH_CREATED, {
            branchId: "new-branch-id",
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "branches/branchInfoRequested",
          })
        );
      });

      it("Should restore the selection from a raw selectedRevision platform event", () => {
        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createPlatformPayload("cmd-1", PlatformEventTag.SELECTED_REVISION, {
            branchId: "branch-1",
            revisionId: "rev-1",
          })
        );

        const { focusRequest } = dispatchMock.mock.calls.reduce(
          (state: IRevisionsState, call: unknown[]) =>
            revisionsReducer(state, call[0] as UnknownAction),
          revisionsReducer(undefined, { type: "init" })
        );
        expect(focusRequest).toMatchObject({
          branchId: "branch-1",
          revisionId: "rev-1",
        });
      });

      it("Should handle invalid platform event JSON gracefully", () => {
        const consoleWarnSpy = vi
          .spyOn(console, "warn")
          .mockImplementation(() => {});

        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback({
          commandName: "platform:event",
          commandId: "cmd-1",
          event: "invalid json {",
        });

        expect(consoleWarnSpy).toHaveBeenCalledWith(
          "[IPC] Failed to parse platform event:",
          "invalid json {"
        );

        consoleWarnSpy.mockRestore();
      });

      it("Should dispatch setRewoundState for a valid rewoundStateChanged event", () => {
        const consoleWarnSpy = vi
          .spyOn(console, "warn")
          .mockImplementation(() => {});

        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createPlatformPayload(
            "cmd-1",
            PlatformEventTag.REWOUND_STATE_CHANGED,
            { rewoundState: true }
          )
        );

        expect(dispatchMock).toHaveBeenCalledWith(setRewoundState(true));
        expect(consoleWarnSpy).not.toHaveBeenCalled();

        consoleWarnSpy.mockRestore();
      });

      it("Should warn when rewoundStateChanged carries a non-boolean rewoundState", () => {
        const consoleWarnSpy = vi
          .spyOn(console, "warn")
          .mockImplementation(() => {});

        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback(
          createPlatformPayload(
            "cmd-1",
            PlatformEventTag.REWOUND_STATE_CHANGED,
            { rewoundState: "yes" }
          )
        );

        expect(consoleWarnSpy).toHaveBeenCalledWith(
          "[IPC] Failed to parse platform event:",
          expect.any(String)
        );

        consoleWarnSpy.mockRestore();
      });

      it("Should handle platform event with missing data gracefully", () => {
        const consoleWarnSpy = vi
          .spyOn(console, "warn")
          .mockImplementation(() => {});

        createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        ipcProvider.triggerCallback({
          commandName: "platform:event",
          commandId: "cmd-1",
          event: JSON.stringify({ tagName: "branchCreated" }),
        });

        expect(consoleWarnSpy).toHaveBeenCalled();

        consoleWarnSpy.mockRestore();
      });
    });
  });

  describe("revisionHistoryRequested variations", () => {
    it("Should set location to REMOTE when onlyRemote is true", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

      void middleware(
        revisionHistoryRequested({
          branchId: "branch-1",
          onlyLocal: false,
          onlyRemote: true,
          length: DATED_FETCH_CAP,
        })
      );

      expect(ipcProvider.sendCalls[0].args).toEqual({
        Revision: undefined,
        Branch: "branch-1",
        Remote: true,
        Local: false,
        Length: DATED_FETCH_CAP,
        only_branch: true,
      });
    });
  });

  describe("revisionHistoryForRevision", () => {
    const CUTOFF = 1_700_000_000;
    const childRevision = {
      revision: "child-rev",
      revisionNumber: 2,
      parent: ["first-parent", "parent-rev"],
    };

    const archivedMeta = (id: string, category: string) => ({
      location: LoreBranchLocation.REMOTE,
      id,
      name: id,
      category,
      latest: "archived-tip",
      stack: [{ branch: "main", revision: "fork-on-main" }],
      creator: "user-1",
      created: 1,
      isCurrent: false,
      archived: true,
    });

    const seedChild = (
      placement: "local" | "remote" | "parentResolution",
      parentStatus: "loading" | "loaded" = "loading",
      archivedBranches: Record<string, unknown> = {}
    ) => {
      mockedState.branchesSlice = {
        ...(mockedState.branchesSlice as Record<string, unknown>),
        list: {
          local: [{ id: "branch-1" }],
          remote: [{ id: "main" }],
        },
        archivedBranches,
      };
      mockedState.revisionsSlice = {
        ...(mockedState.revisionsSlice as Record<string, unknown>),
        list: {
          local:
            placement === "local"
              ? { "branch-1": { "child-rev": childRevision } }
              : {},
          remote:
            placement === "remote"
              ? { "branch-1": { "child-rev": childRevision } }
              : {},
        },
        parentResolutionRevisions:
          placement === "parentResolution"
            ? { "child-rev": childRevision }
            : {},
        parentRevisionsLoading: { "parent-rev": parentStatus },
      };
    };

    const createForwardingMiddleware = () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (
          revisionHistoryRequested.match(action) ||
          branchInfoRequested.match(action)
        ) {
          void middleware(action as never);
        }
      });
      return middleware;
    };

    const requestParent = (middleware = createForwardingMiddleware()) => {
      void middleware(
        revisionHistoryForRevision({
          revisionId: "child-rev",
          parentRevisionId: "parent-rev",
        })
      );
      return middleware;
    };

    const probeCommandId = () => {
      const probe = ipcProvider.sendCalls.find(
        (call) => call.commandName === LoreCommands.REVISION_INFO
      );
      if (!probe) throw new Error("no REVISION_INFO probe was sent");
      return probe.commandId;
    };

    const replyToProbe = (branch: string | null) => {
      const commandId = probeCommandId();
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.REVISION_INFO, {
          revision: "parent-rev",
          parent: ["", ""],
        })
      );
      if (branch) {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: branch },
          })
        );
      }
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 0 })
      );
    };

    const branchInfoSends = () =>
      ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.BRANCH_INFO
      );

    const replyToBranchInfo = (branchId: string, category: string | null) => {
      const request = branchInfoSends().find(
        (call) => (call.args as { Branch: string }).Branch === branchId
      );
      if (!request) throw new Error(`no BRANCH_INFO was sent for ${branchId}`);
      if (category) {
        ipcProvider.triggerCallback(
          createLorePayload(request.commandId, LoreEventTag.BRANCH_INFO, {
            id: branchId,
            name: branchId,
            category,
            latest: "0000",
            latestRemote: "archived-tip",
            parent: "main",
            branchPoint: "fork-on-main",
            creator: "user-1",
            created: 1,
          })
        );
      }
      ipcProvider.triggerCallback(
        createLorePayload(request.commandId, LoreEventTag.COMPLETE, {
          status: 0,
        })
      );
    };

    const parentWalkSends = () =>
      ipcProvider.sendCalls.filter(
        (call) =>
          call.commandName === LoreCommands.REVISION_HISTORY &&
          (call.args as { Revision?: string }).Revision === "parent-rev"
      );

    const walkDispatches = () =>
      dispatchMock.mock.calls
        .map(([action]) => action as { type: string; payload: unknown })
        .filter((action) => revisionHistoryRequested.match(action));

    it("probes the parent with REVISION_INFO instead of walking its history", () => {
      seedChild("local");

      requestParent();

      expect(ipcProvider.sendCalls).toEqual([
        {
          commandId: expect.any(String) as unknown,
          commandName: LoreCommands.REVISION_INFO,
          args: { Revision: "parent-rev" },
        },
      ]);
      expect(walkDispatches()).toEqual([]);
      expect(dispatchMock).toHaveBeenCalledWith(
        parentRevisionProbeRequested("parent-rev")
      );
    });

    it("does not walk a parent on a listed branch (main below the cutoff)", () => {
      seedChild("local");
      requestParent();

      replyToProbe("main");

      expect(walkDispatches()).toEqual([]);
      expect(branchInfoSends()).toEqual([]);
    });

    it("does not walk a parent on a listed local branch", () => {
      seedChild("local");
      requestParent();

      replyToProbe("branch-1");

      expect(walkDispatches()).toEqual([]);
    });

    it("asks BRANCH_INFO for an unlisted branch of unknown category before walking", () => {
      seedChild("local");
      requestParent();

      replyToProbe("deleted-personal");

      expect(branchInfoSends().map((call) => call.args)).toEqual([
        { Branch: "deleted-personal" },
      ]);
      expect(parentWalkSends()).toEqual([]);
    });

    it("walks a personal parent unbounded from the child's local location once BRANCH_INFO confirms the category", () => {
      seedChild("local");
      requestParent();
      replyToProbe("deleted-personal");

      replyToBranchInfo("deleted-personal", "personal");

      expect(parentWalkSends().map((call) => call.args)).toEqual([
        {
          Revision: "parent-rev",
          Remote: false,
          Local: true,
          Length: 2147483647,
          only_branch: true,
          date: undefined,
        },
      ]);
    });

    it("walks a personal parent from the child's remote location", () => {
      seedChild("remote");
      requestParent();
      replyToProbe("deleted-personal");

      replyToBranchInfo("deleted-personal", "personal");

      expect(parentWalkSends().map((call) => call.args)).toEqual([
        expect.objectContaining({
          Remote: true,
          Local: false,
          Length: 2147483647,
        }),
      ]);
    });

    it("walks a bridge child's personal parent remote-only", () => {
      seedChild("parentResolution");
      requestParent();
      replyToProbe("deleted-personal");

      replyToBranchInfo("deleted-personal", "personal");

      expect(parentWalkSends().map((call) => call.args)).toEqual([
        expect.objectContaining({ Remote: true, Length: 2147483647 }),
      ]);
      expect(
        (parentWalkSends()[0].args as Record<string, unknown>).Local
      ).toBeUndefined();
    });

    it("walks a non-personal archived parent bounded by the cutoff and records the branch as archived", () => {
      seedChild("local");
      const middleware = createForwardingMiddleware();
      seedCutoffThrough(ipcProvider, CUTOFF);
      requestParent(middleware);
      replyToProbe("archived-feature");

      replyToBranchInfo("archived-feature", "default");

      expect(parentWalkSends().map((call) => call.args)).toEqual([
        expect.objectContaining({
          Revision: "parent-rev",
          Local: true,
          date: CUTOFF,
          Length: 2147483647,
          only_branch: true,
        }),
      ]);
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "branchesSlice/archivedBranchInfoReceived",
          payload: expect.objectContaining({
            id: "archived-feature",
          }) as unknown,
        })
      );
    });

    it("uses the category of an already known archived branch without asking BRANCH_INFO", () => {
      seedChild("local", "loading", {
        "archived-feature": archivedMeta("archived-feature", "default"),
      });
      const middleware = createForwardingMiddleware();
      seedCutoffThrough(ipcProvider, CUTOFF);
      requestParent(middleware);

      replyToProbe("archived-feature");

      expect(
        branchInfoSends().filter(
          (call) =>
            (call.args as { Branch: string }).Branch === "archived-feature"
        )
      ).toEqual([]);
      expect(parentWalkSends().map((call) => call.args)).toEqual([
        expect.objectContaining({ date: CUTOFF, Length: 2147483647 }),
      ]);
    });

    it("walks a known personal archived branch unbounded without asking BRANCH_INFO", () => {
      seedChild("local", "loading", {
        "old-bridge": archivedMeta("old-bridge", "personal"),
      });
      requestParent();

      replyToProbe("old-bridge");

      expect(branchInfoSends()).toEqual([]);
      expect(parentWalkSends().map((call) => call.args)).toEqual([
        expect.objectContaining({ Length: 2147483647, date: undefined }),
      ]);
    });

    it("falls back to a cutoff-bounded walk and warns when BRANCH_INFO ends without data", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      seedChild("local");
      const middleware = createForwardingMiddleware();
      seedCutoffThrough(ipcProvider, CUTOFF);
      requestParent(middleware);
      replyToProbe("unknown-archive");

      replyToBranchInfo("unknown-archive", null);

      expect(parentWalkSends().map((call) => call.args)).toEqual([
        expect.objectContaining({ date: CUTOFF, Length: 2147483647 }),
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("unknown-archive")
      );
      warn.mockRestore();
    });

    it("probes again when a later parent resolves to a branch whose BRANCH_INFO ended without data", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      seedChild("local");
      mockedState.revisionsSlice = {
        ...(mockedState.revisionsSlice as Record<string, unknown>),
        list: {
          local: {
            "branch-1": {
              "child-rev": childRevision,
              "child-2": {
                revision: "child-2",
                revisionNumber: 3,
                parent: ["child-rev", "parent-2"],
              },
            },
          },
          remote: {},
        },
        parentRevisionsLoading: {
          "parent-rev": "loading",
          "parent-2": "loading",
        },
      };
      const middleware = createForwardingMiddleware();
      seedCutoffThrough(ipcProvider, CUTOFF);
      requestParent(middleware);
      replyToProbe("unknown-archive");
      replyToBranchInfo("unknown-archive", null);
      const archiveInfoSends = () =>
        branchInfoSends().filter(
          (call) =>
            (call.args as { Branch: string }).Branch === "unknown-archive"
        );
      expect(archiveInfoSends()).toHaveLength(1);

      void middleware(
        revisionHistoryForRevision({
          revisionId: "child-2",
          parentRevisionId: "parent-2",
        })
      );
      const secondProbe = ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.REVISION_INFO
      )[1];
      ipcProvider.triggerCallback(
        createLorePayload(secondProbe.commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: "unknown-archive" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(secondProbe.commandId, LoreEventTag.COMPLETE, {
          status: 0,
        })
      );

      expect(archiveInfoSends()).toHaveLength(2);
      const secondRequest = archiveInfoSends()[1];
      ipcProvider.triggerCallback(
        createLorePayload(secondRequest.commandId, LoreEventTag.BRANCH_INFO, {
          id: "unknown-archive",
          name: "unknown-archive",
          category: "default",
          latest: "0000",
          latestRemote: "archived-tip",
          parent: "main",
          branchPoint: "fork-on-main",
          creator: "user-1",
          created: 1,
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(secondRequest.commandId, LoreEventTag.COMPLETE, {
          status: 0,
        })
      );

      const walks = ipcProvider.sendCalls.filter(
        (call) =>
          call.commandName === LoreCommands.REVISION_HISTORY &&
          (call.args as { Revision?: string }).Revision !== undefined
      );
      expect(
        walks.map((call) => (call.args as { Revision: string }).Revision)
      ).toEqual(["parent-rev", "parent-2"]);
      warn.mockRestore();
    });

    it("drops the walk when BRANCH_INFO shows the branch has become listed", () => {
      seedChild("local");
      requestParent();
      replyToProbe("restored-feature");
      mockedState.branchesSlice = {
        ...(mockedState.branchesSlice as Record<string, unknown>),
        list: {
          local: [{ id: "branch-1" }],
          remote: [{ id: "main" }, { id: "restored-feature" }],
        },
      };

      replyToBranchInfo("restored-feature", "default");

      expect(parentWalkSends()).toEqual([]);
    });

    it("sends one BRANCH_INFO when several parents resolve to the same unknown branch", () => {
      seedChild("local");
      mockedState.revisionsSlice = {
        ...(mockedState.revisionsSlice as Record<string, unknown>),
        list: {
          local: {
            "branch-1": {
              "child-rev": childRevision,
              "child-2": {
                revision: "child-2",
                revisionNumber: 3,
                parent: ["child-rev", "parent-2"],
              },
            },
          },
          remote: {},
        },
        parentRevisionsLoading: {
          "parent-rev": "loading",
          "parent-2": "loading",
        },
      };
      const middleware = requestParent();
      void middleware(
        revisionHistoryForRevision({
          revisionId: "child-2",
          parentRevisionId: "parent-2",
        })
      );
      for (const probe of ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.REVISION_INFO
      )) {
        ipcProvider.triggerCallback(
          createLorePayload(probe.commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "deleted-personal" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(probe.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );
      }
      expect(branchInfoSends()).toHaveLength(1);

      replyToBranchInfo("deleted-personal", "personal");

      const walks = ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.REVISION_HISTORY
      );
      expect(
        walks.map((call) => (call.args as { Revision: string }).Revision)
      ).toEqual(["parent-rev", "parent-2"]);
    });

    it("stores the walk of a personal branch as parent resolution", () => {
      seedChild("local");
      requestParent();
      replyToProbe("deleted-personal");
      replyToBranchInfo("deleted-personal", "personal");

      const walk = parentWalkSends()[0];
      expect(walk.args).toEqual(
        expect.objectContaining({ Revision: "parent-rev", only_branch: true })
      );
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
          revision: "parent-rev",
          parent: ["bridge-base", ""],
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: "deleted-personal" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.COMPLETE, { status: 0 })
      );

      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: loreRevisionHistoryBatch.type,
          payload: expect.objectContaining({
            isParentResolution: true,
          }) as unknown,
        })
      );
    });

    it("keeps only unlisted-branch revisions from a parent-resolution walk", () => {
      seedChild("local");
      requestParent();
      replyToProbe("deleted-personal");
      replyToBranchInfo("deleted-personal", "personal");
      const walk = parentWalkSends()[0];

      const streamRevision = (revision: string, branch: string) => {
        ipcProvider.triggerCallback(
          createLorePayload(
            walk.commandId,
            LoreEventTag.REVISION_HISTORY_ENTRY,
            {
              revision,
              parent: ["older", "previous-bridge-rev"],
            }
          )
        );
        ipcProvider.triggerCallback(
          createLorePayload(walk.commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: branch },
          })
        );
      };
      streamRevision("parent-rev", "deleted-personal");
      streamRevision("branch-point-on-main", "main");
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.COMPLETE, { status: 0 })
      );

      const stored = dispatchMock.mock.calls
        .map(([action]) => action as { type: string; payload: unknown })
        .filter((action) => loreRevisionHistoryBatch.match(action))
        .flatMap((action) =>
          (
            action.payload as {
              entries: Array<{ event: { revision: string } }>;
            }
          ).entries.map((entry) => entry.event.revision)
        );
      expect(stored).toEqual(["parent-rev"]);
    });

    it("does not walk when the probe completes without a branch", () => {
      seedChild("local");
      requestParent();

      replyToProbe(null);

      expect(walkDispatches()).toEqual([]);
    });

    it("ignores a probe reply that arrives after the branch list is re-requested", () => {
      seedChild("local");
      const middleware = requestParent();

      void middleware(branchListRequested());
      replyToProbe("deleted-personal");

      expect(walkDispatches()).toEqual([]);
    });

    it("does not probe a parent that is no longer loading", () => {
      seedChild("local", "loaded");

      requestParent();

      expect(ipcProvider.sendCalls).toEqual([]);
      expect(dispatchMock).not.toHaveBeenCalledWith(
        parentRevisionProbeRequested("parent-rev")
      );
    });

    it("Should dispatch revisionHistoryRequested only once when the same child revision is in both local and remote", () => {
      mockedState.revisionsSlice = {
        ...(mockedState.revisionsSlice as Record<string, unknown>),
        list: {
          local: {
            "branch-1": {
              "child-rev": {
                revision: "child-rev",
                revisionNumber: 2,
                parent: ["parent-rev", ""],
              },
            },
          },
          remote: {
            "branch-1": {
              "child-rev": {
                revision: "child-rev",
                revisionNumber: 2,
                parent: ["parent-rev", ""],
              },
            },
          },
        },
        parentRevisionsLoading: {
          "parent-rev": "loading",
        },
      };

      requestParent();
      replyToProbe("deleted-personal-branch");
      replyToBranchInfo("deleted-personal-branch", "personal");

      expect(walkDispatches()).toHaveLength(1);
    });

    it("registers a non-personal archived parent as a hidden merge parent for progressive load", () => {
      seedChild("local");
      const middleware = createForwardingMiddleware();
      seedCutoffThrough(ipcProvider, CUTOFF);
      requestParent(middleware);
      replyToProbe("archived-feature");

      replyToBranchInfo("archived-feature", "default");

      expect(dispatchMock).toHaveBeenCalledWith(
        hiddenArchivedParentRegistered({
          branchId: "archived-feature",
          revisionId: "parent-rev",
          onlyLocal: true,
          onlyRemote: false,
        })
      );
    });

    it("does not register a personal parent as a hidden merge parent", () => {
      seedChild("local");
      requestParent();
      replyToProbe("deleted-personal");

      replyToBranchInfo("deleted-personal", "personal");

      expect(dispatchMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: hiddenArchivedParentRegistered.type })
      );
    });

    it("holds a non-personal parent walk until the cutoff and still stores its result as parent resolution", () => {
      seedChild("local", "loading", {
        "archived-feature": archivedMeta("archived-feature", "default"),
      });
      const middleware = createForwardingMiddleware();
      requestParent(middleware);
      replyToProbe("archived-feature");
      expect(parentWalkSends()).toEqual([]);

      seedCutoffThrough(ipcProvider, CUTOFF);

      const [walk] = parentWalkSends();
      expect(walk.args).toEqual(
        expect.objectContaining({ Revision: "parent-rev", date: CUTOFF })
      );
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
          revision: "parent-rev",
          parent: ["older", ""],
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: "archived-feature" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(walk.commandId, LoreEventTag.COMPLETE, { status: 0 })
      );

      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: loreRevisionHistoryBatch.type,
          payload: expect.objectContaining({
            isParentResolution: true,
            entries: [
              expect.objectContaining({
                event: expect.objectContaining({
                  revision: "parent-rev",
                }) as unknown,
              }),
            ],
          }) as unknown,
        })
      );
    });

    describe("category replies that arrive through another BRANCH_INFO request", () => {
      const branchInfoSendsFor = (branchId: string) =>
        branchInfoSends().filter(
          (call) => (call.args as { Branch: string }).Branch === branchId
        );

      it("reuses a BRANCH_INFO already in flight for the branch and walks once its data lands", () => {
        seedChild("local");
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        void middleware(branchInfoRequested("archived-x"));
        requestParent(middleware);

        replyToProbe("archived-x");

        expect(branchInfoSendsFor("archived-x")).toHaveLength(1);
        expect(parentWalkSends()).toEqual([]);

        replyToBranchInfo("archived-x", "default");

        expect(parentWalkSends().map((call) => call.args)).toEqual([
          expect.objectContaining({ Revision: "parent-rev", date: CUTOFF }),
        ]);
      });

      it("falls back to the bounded walk when the BRANCH_INFO in flight for the branch ends without data", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        seedChild("local");
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        void middleware(branchInfoRequested("archived-x"));
        requestParent(middleware);
        replyToProbe("archived-x");

        replyToBranchInfo("archived-x", null);

        expect(parentWalkSends().map((call) => call.args)).toEqual([
          expect.objectContaining({ Revision: "parent-rev", date: CUTOFF }),
        ]);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("archived-x")
        );
        warn.mockRestore();
      });

      it("keeps the walk queued when one of two in-flight BRANCH_INFOs ends without data and the other then reports personal", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        seedChild("local");
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        requestParent(middleware);
        replyToProbe("archived-x");
        void middleware(branchInfoRequested("archived-x"));
        const [detection, platform] = branchInfoSendsFor("archived-x");

        ipcProvider.triggerCallback(
          createLorePayload(platform.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );

        expect(parentWalkSends()).toEqual([]);
        expect(warn).not.toHaveBeenCalled();

        ipcProvider.triggerCallback(
          createLorePayload(detection.commandId, LoreEventTag.BRANCH_INFO, {
            id: "archived-x",
            name: "archived-x",
            category: "personal",
            latest: "0000",
            latestRemote: "archived-tip",
            parent: "main",
            branchPoint: "fork-on-main",
            creator: "user-1",
            created: 1,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(detection.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );

        expect(parentWalkSends().map((call) => call.args)).toEqual([
          expect.objectContaining({
            Revision: "parent-rev",
            Length: 2147483647,
            date: undefined,
          }),
        ]);
        warn.mockRestore();
      });

      it("falls back once, after the last of two in-flight BRANCH_INFOs ends without data", () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        seedChild("local");
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        requestParent(middleware);
        replyToProbe("archived-x");
        void middleware(branchInfoRequested("archived-x"));

        for (const request of branchInfoSendsFor("archived-x")) {
          ipcProvider.triggerCallback(
            createLorePayload(request.commandId, LoreEventTag.COMPLETE, {
              status: 0,
            })
          );
        }

        expect(parentWalkSends().map((call) => call.args)).toEqual([
          expect.objectContaining({ Revision: "parent-rev", date: CUTOFF }),
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
      });

      it("still walks when the request was cancelled before its data arrived", () => {
        seedChild("local");
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        requestParent(middleware);
        replyToProbe("archived-x");
        void middleware(cancelPendingBranchInfo("archived-x"));

        replyToBranchInfo("archived-x", "default");

        expect(parentWalkSends().map((call) => call.args)).toEqual([
          expect.objectContaining({ Revision: "parent-rev", date: CUTOFF }),
        ]);
      });

      it("drops the walk when the branch is listed by the time the reply lands", () => {
        seedChild("local");
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        void middleware(branchInfoRequested("archived-x"));
        requestParent(middleware);
        replyToProbe("archived-x");
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [{ id: "branch-1" }],
            remote: [{ id: "main" }, { id: "archived-x" }],
          },
        };

        replyToBranchInfo("archived-x", "default");

        expect(parentWalkSends()).toEqual([]);
      });
    });

    describe("hidden archived merge parents under progressive load", () => {
      const archivedParent = archivedMeta("archived-feature", "default");

      const resolveHiddenParent = ({ completeFirstWalk = true } = {}) => {
        seedChild("local", "loading", { "archived-feature": archivedParent });
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          list: {
            local: [
              {
                id: "branch-1",
                latest: "child-rev",
                stack: [{ branch: "main", revision: "first-parent" }],
              },
            ],
            remote: [],
          },
        };
        mockedState.revisionsSlice = {
          ...(mockedState.revisionsSlice as Record<string, unknown>),
          list: {
            local: {
              "branch-1": {
                "child-rev": { ...childRevision, metadata: { timestamp: 5 } },
              },
            },
            remote: {},
          },
          currentCutoffDate: CUTOFF,
          initialTimeSpan: 100,
        };
        const middleware = createForwardingMiddleware();
        seedCutoffThrough(ipcProvider, CUTOFF);
        requestParent(middleware);
        replyToProbe("archived-feature");
        const boundedWalk = parentWalkSends()[0];
        if (completeFirstWalk) {
          ipcProvider.triggerCallback(
            createLorePayload(boundedWalk.commandId, LoreEventTag.COMPLETE, {
              status: 0,
            })
          );
        }
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          hiddenArchivedParents: {
            "archived-feature": [
              { revisionId: "parent-rev", onlyLocal: true, onlyRemote: false },
            ],
          },
        };
        ipcProvider.sendCalls.length = 0;
        return middleware;
      };

      const progressiveSends = () =>
        ipcProvider.sendCalls.filter(
          (call) => call.commandName === LoreCommands.REVISION_HISTORY
        );

      it("does not walk the hidden parent again while its first walk is still in flight, and sends no round for it alone", () => {
        const middleware = resolveHiddenParent({ completeFirstWalk: false });
        dispatchMock.mockClear();

        void middleware(progressiveLoadRequested());

        expect(progressiveSends()).toEqual([]);
        expect(dispatchMock).not.toHaveBeenCalledWith(
          setProgressiveLoadStatus("loading")
        );
      });

      it("walks the hidden parent again from the merge parent when the first bounded walk returned nothing", () => {
        const middleware = resolveHiddenParent();

        void middleware(progressiveLoadRequested());

        expect(progressiveSends().map((call) => call.args)).toEqual([
          expect.objectContaining({
            Revision: "parent-rev",
            Local: true,
            date: CUTOFF - PROGRESSIVE_STEP_MIN_MS,
            Length: 2147483647,
            only_branch: true,
          }),
        ]);
      });

      it("continues from the oldest loaded edge-only revision and stores the chunk as parent resolution", () => {
        const middleware = resolveHiddenParent();
        mockedState.revisionsSlice = {
          ...(mockedState.revisionsSlice as Record<string, unknown>),
          parentResolutionRevisions: {
            "parent-rev": {
              revision: "parent-rev",
              parent: ["a-older", ""],
              metadata: { branch: "archived-feature", timestamp: 4 },
            },
            "a-older": {
              revision: "a-older",
              parent: ["a-oldest", ""],
              metadata: { branch: "archived-feature", timestamp: 3 },
            },
          },
        };

        void middleware(progressiveLoadRequested());

        const [chunk] = progressiveSends();
        expect(chunk.args).toEqual(
          expect.objectContaining({
            Revision: "a-older",
            date: CUTOFF - PROGRESSIVE_STEP_MIN_MS,
          })
        );

        ipcProvider.triggerCallback(
          createLorePayload(
            chunk.commandId,
            LoreEventTag.REVISION_HISTORY_ENTRY,
            {
              revision: "a-oldest",
              parent: ["fork-on-main", ""],
            }
          )
        );
        ipcProvider.triggerCallback(
          createLorePayload(chunk.commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "archived-feature" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(chunk.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );

        expect(dispatchMock).toHaveBeenCalledWith(
          expect.objectContaining({
            type: loreRevisionHistoryBatch.type,
            payload: expect.objectContaining({
              isParentResolution: true,
              entries: [
                expect.objectContaining({
                  event: expect.objectContaining({
                    revision: "a-oldest",
                  }) as unknown,
                }),
              ],
            }) as unknown,
          })
        );
      });

      it("stops walking the hidden parent once its edge-only chain reaches the fork point", () => {
        const middleware = resolveHiddenParent();
        mockedState.revisionsSlice = {
          ...(mockedState.revisionsSlice as Record<string, unknown>),
          parentResolutionRevisions: {
            "parent-rev": {
              revision: "parent-rev",
              parent: ["fork-on-main", ""],
              metadata: { branch: "archived-feature", timestamp: 4 },
            },
          },
        };

        void middleware(progressiveLoadRequested());

        expect(progressiveSends()).toEqual([]);
      });

      it("leaves the hidden parent to its lane once the branch is revealed", () => {
        const middleware = resolveHiddenParent();
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          revealedArchivedBranchIds: ["archived-feature"],
        };

        void middleware(progressiveLoadRequested());

        expect(progressiveSends().map((call) => call.args)).toEqual([
          expect.objectContaining({
            Revision: "archived-tip",
            Remote: true,
            date: CUTOFF - PROGRESSIVE_STEP_MIN_MS,
          }),
        ]);
      });

      it("walks every merge parent of a branch merged twice while their chains are still apart", () => {
        const middleware = resolveHiddenParent();
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          hiddenArchivedParents: {
            "archived-feature": [
              { revisionId: "parent-rev", onlyLocal: true, onlyRemote: false },
              { revisionId: "parent-2", onlyLocal: true, onlyRemote: false },
            ],
          },
        };
        mockedState.revisionsSlice = {
          ...(mockedState.revisionsSlice as Record<string, unknown>),
          parentResolutionRevisions: {
            "parent-rev": {
              revision: "parent-rev",
              parent: ["fork-on-main", ""],
              metadata: { branch: "archived-feature", timestamp: 2 },
            },
            "parent-2": {
              revision: "parent-2",
              parent: ["between", ""],
              metadata: { branch: "archived-feature", timestamp: 9 },
            },
          },
        };

        void middleware(progressiveLoadRequested());

        expect(
          progressiveSends().map(
            (call) => (call.args as { Revision: string }).Revision
          )
        ).toEqual(["parent-2"]);
      });

      it("widens the step after a hidden-parent round that added one revision and again after an empty one", () => {
        const middleware = resolveHiddenParent();

        void middleware(progressiveLoadRequested());
        const [first] = progressiveSends();
        ipcProvider.triggerCallback(
          createLorePayload(
            first.commandId,
            LoreEventTag.REVISION_HISTORY_ENTRY,
            { revision: "parent-rev", parent: ["a-older", ""] }
          )
        );
        ipcProvider.triggerCallback(
          createLorePayload(first.commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "archived-feature" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(first.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );
        ipcProvider.sendCalls.length = 0;

        void middleware(progressiveLoadRequested());
        const [second] = progressiveSends();
        expect(second.args).toEqual(
          expect.objectContaining({
            date: CUTOFF - 4 * PROGRESSIVE_STEP_MIN_MS,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(second.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );
        ipcProvider.sendCalls.length = 0;

        void middleware(progressiveLoadRequested());
        expect(progressiveSends()[0].args).toEqual(
          expect.objectContaining({
            date: CUTOFF - 16 * PROGRESSIVE_STEP_MIN_MS,
          })
        );
      });
    });
  });

  describe("middleware behavior", () => {
    it("Should always call next", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const testAction = { type: "TEST_ACTION" };

      void middleware(testAction);

      expect(nextMock).toHaveBeenCalledWith(testAction);
    });

    it("Should register IPC callback on initialization", () => {
      createIPCMiddleware(ipcProvider)(storeMock);

      expect(typeof ipcProvider.triggerCallback).toBe("function");
    });
  });

  describe("progressive loading", () => {
    describe("two-phase initial load", () => {
      const forwardRevisionHistoryRequests = (
        middleware: ReturnType<
          ReturnType<ReturnType<typeof createIPCMiddleware>>
        >
      ) => {
        dispatchMock.mockImplementation((action: { type: string }) => {
          if (action.type === "revisions/revisionHistoryRequested") {
            void middleware(action as never);
          }
        });
      };

      const completeCurrentBranchWithTimestamp = (
        commandId: string,
        timestamp: number
      ) => {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["parent-1", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { tag: 0, tagName: "number", data: String(timestamp) },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { tag: 0, tagName: "string", data: "branch-current" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
      };

      const revisionHistorySends = () =>
        ipcProvider.sendCalls.filter(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        );

      it("Should request the current branch immediately and hold non-current branches", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());

        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-current",
            name: "branch-current",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: true,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl2", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-other",
            name: "branch-other",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          })
        );

        const revHistoryDispatches = dispatchMock.mock.calls.filter(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "revisions/revisionHistoryRequested"
        );
        expect(revHistoryDispatches).toHaveLength(1);
        expect(
          (revHistoryDispatches[0][0] as { payload: Record<string, unknown> })
            .payload
        ).toMatchObject({
          branchId: "branch-current",
          length: INITIAL_LOAD_REVISION_COUNT,
          onlyBranch: false,
        });
      });

      it("Should ask a held branch for its tip and walk it to the cutoff with the dated length cap when the tip is newer", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardRevisionHistoryRequests(middleware);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-current",
            name: "branch-current",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: true,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl2", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-other",
            name: "branch-other",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          })
        );

        expect(revisionHistorySends()).toHaveLength(1);
        completeCurrentBranchWithTimestamp(
          revisionHistorySends()[0].commandId,
          1700000000
        );

        expect(revisionHistorySends()[1].args).toMatchObject({
          Revision: "abc123",
          Length: 1,
        });
        answerTipWalks(ipcProvider, 1700000001);

        const sends = revisionHistorySends();
        expect(sends).toHaveLength(3);
        expect(sends[2].args).toMatchObject({
          Branch: "branch-other",
          date: 1700000000,
          Length: DATED_FETCH_CAP,
          only_branch: true,
        });

        const cutoffDispatches = dispatchMock.mock.calls.filter(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "revisionsSlice/setCurrentCutoffDate"
        );
        expect(cutoffDispatches).toHaveLength(1);
        expect((cutoffDispatches[0][0] as { payload: number }).payload).toBe(
          1700000000
        );
      });

      it("Should request branches arriving after the current branch COMPLETE with the cutoff date and the dated length cap", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardRevisionHistoryRequests(middleware);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-current",
            name: "branch-current",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: true,
          })
        );
        completeCurrentBranchWithTimestamp(
          revisionHistorySends()[0].commandId,
          1700000000
        );

        dispatchMock.mockClear();
        dispatchMock.mockImplementation(() => {});
        ipcProvider.triggerCallback(
          createLorePayload("cmd-late", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-late",
            name: "branch-late",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          })
        );
        vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);
        answerTipWalks(ipcProvider, 1700000001);

        const revHistoryDispatches = dispatchMock.mock.calls.filter(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "revisions/revisionHistoryRequested"
        );
        expect(revHistoryDispatches).toHaveLength(1);
        expect(
          (revHistoryDispatches[0][0] as { payload: Record<string, unknown> })
            .payload
        ).toMatchObject({
          branchId: "branch-late",
          date: 1700000000,
          length: DATED_FETCH_CAP,
        });
      });

      it("Should release held branches with the dated length cap and no date when the current branch walk ends in ERROR without COMPLETE", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardRevisionHistoryRequests(middleware);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-current",
            name: "branch-current",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: true,
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl2", LoreEventTag.BRANCH_LIST_ENTRY, {
            location: LoreBranchLocation.LOCAL,
            id: "branch-other",
            name: "branch-other",
            category: "default",
            latest: "abc123",
            stack: [],
            creator: "user-1",
            created: 1700000000,
            isCurrent: false,
          })
        );
        expect(revisionHistorySends()).toHaveLength(1);

        ipcProvider.triggerCallback(
          createLorePayload(
            revisionHistorySends()[0].commandId,
            LoreEventTag.COMPLETE,
            { status: 1 }
          )
        );

        answerTipWalks(ipcProvider, 1700000001);

        const sends = revisionHistorySends();
        expect(sends).toHaveLength(3);
        expect(sends[2].args).toMatchObject({
          Branch: "branch-other",
          Length: DATED_FETCH_CAP,
        });
        expect((sends[2].args as Record<string, unknown>).date).toBeUndefined();
      });
    });

    describe("progressive load visibility gating", () => {
      const stateWithCutoff = (graphVisible: boolean) =>
        createMockState({
          branchesSlice: {
            list: {
              local: [
                {
                  location: LoreBranchLocation.LOCAL,
                  id: "b1",
                  name: "main",
                  category: "default",
                  latest: "rev-latest",
                  stack: [],
                  creator: "u1",
                  created: 0,
                  isCurrent: true,
                },
              ],
              remote: [],
            },
            currentBranchId: "b1",
            archivedBranches: {},
            revealedArchivedBranchIds: [],
            pendingVisibleArchivedBranchIds: [],
            hiddenArchivedParents: {},
          },
          revisionsSlice: {
            ...(createMockState().revisionsSlice as Record<string, unknown>),
            currentCutoffDate: 1_000_000,
            initialTimeSpan: 100,
            graphVisible,
          },
        });

      // Runs one empty progressive round and returns the retry/idle dispatches
      // the drain produced.
      const runEmptyRound = () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        dispatchMock.mockImplementation((action: { type: string }) => {
          if (action.type === "revisions/revisionHistoryRequested") {
            void middleware(action);
          }
        });

        void middleware(progressiveLoadRequested());

        const sent = ipcProvider.sendCalls.filter(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        );
        expect(sent.length).toBeGreaterThanOrEqual(1);
        dispatchMock.mockClear();

        // Complete every round command with no entries: an empty round.
        for (const cmd of sent) {
          ipcProvider.triggerCallback(
            createLorePayload(cmd.commandId, LoreEventTag.COMPLETE, {
              status: 0,
            })
          );
        }
        for (const cmd of ipcProvider.sendCalls.slice(sent.length)) {
          ipcProvider.triggerCallback(
            createLorePayload(cmd.commandId, LoreEventTag.COMPLETE, {
              status: 0,
            })
          );
        }

        const types = dispatchMock.mock.calls.map(
          (c: unknown[]) => (c[0] as { type: string }).type
        );
        return {
          retries: types.filter(
            (t: string) => t === "revisions/progressiveLoadRequested"
          ).length,
          idles: dispatchMock.mock.calls.filter(
            (c: unknown[]) =>
              (c[0] as { type: string; payload?: unknown }).type ===
                "revisionsSlice/setProgressiveLoadStatus" &&
              (c[0] as { payload?: unknown }).payload === "idle"
          ).length,
        };
      };

      it("empty round while visible re-requests", () => {
        mockedState = stateWithCutoff(true);
        const { retries } = runEmptyRound();
        expect(retries).toBe(1);
      });

      it("empty round while hidden stands down instead of re-requesting", () => {
        mockedState = stateWithCutoff(false);
        const { retries, idles } = runEmptyRound();
        expect(retries).toBe(0);
        expect(idles).toBe(1);
      });
    });

    describe("first progressive step", () => {
      const firstRoundDate = (initialTimeSpan: number, revisionsLoaded = 0) => {
        const loaded: Record<string, unknown> = {};
        for (let i = 0; i < revisionsLoaded; i++) {
          loaded[`r${i}`] = {
            revision: `r${i}`,
            parent: [],
            metadata: { branch: "b1", timestamp: 1_000_000 + i },
          };
        }
        mockedState = createMockState({
          branchesSlice: {
            ...(createMockState().branchesSlice as Record<string, unknown>),
            list: {
              local: [
                {
                  location: LoreBranchLocation.LOCAL,
                  id: "b1",
                  name: "main",
                  category: "default",
                  latest: "rev-latest",
                  stack: [],
                  creator: "u1",
                  created: 0,
                  isCurrent: true,
                },
              ],
              remote: [],
            },
            currentBranchId: "b1",
          },
          revisionsSlice: {
            ...(createMockState().revisionsSlice as Record<string, unknown>),
            currentCutoffDate: 1_000_000,
            initialTimeSpan,
            list: { local: { b1: loaded }, remote: {} },
          },
        });

        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(progressiveLoadRequested());

        const [firstWalk] = dispatchMock.mock.calls.filter(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
            "revisions/revisionHistoryRequested"
        );
        return (firstWalk[0] as { payload: { date: number } }).payload.date;
      };

      it("is the time span of the current branch's first batch", () => {
        expect(firstRoundDate(200_000)).toBe(800_000);
      });

      it("shrinks so that a round aims at the target number of revisions when startup loaded more across all branches", () => {
        expect(firstRoundDate(800_000, 400)).toBe(800_000);
      });

      it("is never shorter than the minimum step", () => {
        expect(firstRoundDate(200)).toBe(1_000_000 - PROGRESSIVE_STEP_MIN_MS);
      });
    });

    describe("branch whose local copy is behind its remote copy", () => {
      const FORK_REV = "fork-rev";
      const ZEROS = "0".repeat(64);
      const entry = (
        location: LoreBranchLocation,
        latest: string
      ): Record<string, unknown> => ({
        location,
        id: "feature-x",
        name: "feature-x",
        category: "default",
        latest,
        stack: [{ revision: FORK_REV, branch: "main" }],
        creator: "user-1",
        created: 1_000_000,
        isCurrent: false,
      });

      const revision = (
        revision: string,
        parent: string,
        timestamp: number
      ) => ({
        revision,
        revisionNumber: 1,
        parent: [parent, ""],
        metadata: { timestamp, branch: "feature-x" },
      });

      type SeededRevision = ReturnType<typeof revision>;
      const byRevision = (loaded: SeededRevision[]) =>
        loaded.length
          ? {
              "feature-x": Object.fromEntries(
                loaded.map((r) => [r.revision, r])
              ),
            }
          : {};

      const seedBranch = ({
        localTip,
        remoteTip,
        loadedLocal,
        loadedRemote = [],
        initialTimeSpan = 100,
      }: {
        localTip: string;
        remoteTip: string;
        loadedLocal: SeededRevision[];
        loadedRemote?: SeededRevision[];
        initialTimeSpan?: number;
      }) => {
        const base = createMockState();
        mockedState = createMockState({
          branchesSlice: {
            ...(base.branchesSlice as Record<string, unknown>),
            list: {
              local: [entry(LoreBranchLocation.LOCAL, localTip)],
              remote: [entry(LoreBranchLocation.REMOTE, remoteTip)],
            },
          },
          revisionsSlice: {
            ...(base.revisionsSlice as Record<string, unknown>),
            currentCutoffDate: 1_000_000,
            initialTimeSpan,
            revisionsLoaded: {
              local: { "feature-x": true },
              remote: { "feature-x": true },
            },
            list: {
              local: byRevision(loadedLocal),
              remote: byRevision(loadedRemote),
            },
          },
        });
      };

      const revisions = () => mockedState.revisionsSlice as IRevisionsState;
      const allFullyLoaded = () =>
        selectAllBranchesFullyLoaded({ ...mockedState } as RootState);

      const forwardAndReduce = (
        middleware: ReturnType<
          ReturnType<ReturnType<typeof createIPCMiddleware>>
        >
      ) => {
        dispatchMock.mockImplementation((action: UnknownAction) => {
          if (action.type === "revisions/revisionHistoryRequested") {
            void middleware(action as never);
          } else if (action.type.startsWith("revisionsSlice/")) {
            mockedState.revisionsSlice = revisionsReducer(revisions(), action);
          }
        });
      };

      const revisionHistoryPayloads = () =>
        dispatchMock.mock.calls
          .map(
            (call: unknown[]) =>
              call[0] as { type: string; payload: Record<string, unknown> }
          )
          .filter((a) => a.type === "revisions/revisionHistoryRequested")
          .map((a) => a.payload);

      const revisionHistorySends = () =>
        ipcProvider.sendCalls.filter(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        );

      const sendsByLocation = () => ({
        local: revisionHistorySends().filter(
          (c) => (c.args as { Local?: boolean }).Local
        ),
        remote: revisionHistorySends().filter(
          (c) => (c.args as { Remote?: boolean }).Remote
        ),
      });

      const completeWalk = (
        commandId: string,
        walk: Array<{ revision: string; parent: string; timestamp: number }>
      ) => {
        for (const { revision, parent, timestamp } of walk) {
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
              revision,
              revisionNumber: 1,
              parent: [parent, ""],
            })
          );
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.METADATA, {
              key: "timestamp",
              value: { tag: 0, tagName: "number", data: String(timestamp) },
            })
          );
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.METADATA, {
              key: "branch",
              value: { tag: 0, tagName: "string", data: "feature-x" },
            })
          );
        }
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
      };

      it("requests the remote copy's history from the remote tip when the remote tip is ahead of the local tip", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-d",
          loadedLocal: [revision("rev-a", FORK_REV, 1_000_500)],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({
            branchId: "feature-x",
            revisionId: "rev-d",
            onlyLocal: false,
            onlyRemote: true,
          }),
        ]);
      });

      it("does not report the branch fully loaded when only the local copy has reached the fork point", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-d",
          loadedLocal: [revision("rev-a", FORK_REV, 1_000_500)],
        });

        expect(allFullyLoaded()).toBe(false);
      });

      it("walks only the local copy when both copies share the same tip", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-a",
          loadedLocal: [revision("rev-a", "rev-z", 1_000_500)],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({
            branchId: "feature-x",
            revisionId: "rev-a",
            onlyLocal: true,
            onlyRemote: false,
          }),
        ]);
      });

      it("walks only the local copy when the remote tip is behind the local tip on the loaded chain", () => {
        seedBranch({
          localTip: "rev-c",
          remoteTip: "rev-a",
          loadedLocal: [
            revision("rev-c", "rev-b", 1_000_700),
            revision("rev-b", "rev-a", 1_000_600),
            revision("rev-a", "rev-z", 1_000_500),
          ],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({
            branchId: "feature-x",
            revisionId: "rev-a",
            onlyLocal: true,
          }),
        ]);
      });

      it("loads the remote-only revisions older than the window across rounds and reports the branch fully loaded once the remote chain reaches the fork point", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-d",
          loadedLocal: [revision("rev-a", FORK_REV, 999_950)],
          initialTimeSpan: 30,
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        forwardAndReduce(middleware);

        void middleware(progressiveLoadRequested());
        const round1 = sendsByLocation();
        expect(round1.local).toHaveLength(0);
        expect(round1.remote).toHaveLength(1);
        expect(round1.remote[0].args).toMatchObject({
          Revision: "rev-d",
          date: 940_000,
        });
        completeWalk(round1.remote[0].commandId, [
          { revision: "rev-d", parent: "rev-c", timestamp: 999_990 },
          { revision: "rev-c", parent: "rev-b", timestamp: 999_980 },
        ]);
        expect(allFullyLoaded()).toBe(false);
        expect(revisions().progressiveLoadStatus).toBe("idle");

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());
        const round2 = sendsByLocation();
        expect(round2.local).toHaveLength(0);
        expect(round2.remote).toHaveLength(1);
        expect(round2.remote[0].args).toMatchObject({
          Revision: "rev-c",
          date: 700_000,
        });
        completeWalk(round2.remote[0].commandId, [
          { revision: "rev-b", parent: "rev-a", timestamp: 999_960 },
          { revision: "rev-a", parent: FORK_REV, timestamp: 999_950 },
        ]);

        expect(
          Object.keys(revisions().list.remote["feature-x"]).sort()
        ).toEqual(["rev-a", "rev-b", "rev-c", "rev-d"]);
        expect(allFullyLoaded()).toBe(true);

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());
        expect(revisionHistorySends()).toHaveLength(0);
      });

      it("asks for the tip after an unproductive round on an unloaded copy and then requests the next round", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-d",
          loadedLocal: [revision("rev-a", FORK_REV, 999_950)],
          initialTimeSpan: 30,
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        forwardAndReduce(middleware);
        const progressiveRequests = () =>
          dispatchMock.mock.calls.filter(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "revisions/progressiveLoadRequested"
          );

        void middleware(progressiveLoadRequested());
        const round1 = sendsByLocation();
        ipcProvider.sendCalls.length = 0;
        completeWalk(round1.remote[0].commandId, []);

        const [tipWalk] = revisionHistorySends();
        expect(tipWalk.args).toMatchObject({ Revision: "rev-d", Length: 1 });
        expect(progressiveRequests()).toHaveLength(0);
        completeWalk(tipWalk.commandId, []);

        expect(progressiveRequests()).toHaveLength(1);
        expect(revisions().currentCutoffDate).toBe(940_000);
      });

      it("does not count a round productive when the walk only re-files a revision the other bucket already holds", () => {
        seedBranch({
          localTip: "rev-c",
          remoteTip: "rev-a",
          loadedLocal: [
            revision("rev-c", "rev-b", 1_000_700),
            revision("rev-a", "rev-z", 1_000_500),
          ],
          initialTimeSpan: 30,
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        forwardAndReduce(middleware);
        const progressiveRequests = () =>
          dispatchMock.mock.calls.filter(
            (call: unknown[]) =>
              (call[0] as { type: string }).type ===
              "revisions/progressiveLoadRequested"
          );

        void middleware(progressiveLoadRequested());
        const round1 = sendsByLocation();
        expect(round1.local).toHaveLength(1);
        expect(round1.remote).toHaveLength(1);
        expect(round1.remote[0].args).toMatchObject({ Revision: "rev-a" });
        completeWalk(round1.local[0].commandId, []);
        completeWalk(round1.remote[0].commandId, [
          { revision: "rev-a", parent: "rev-z", timestamp: 1_000_500 },
        ]);

        expect(revisions().list.remote["feature-x"]["rev-a"]).toBeDefined();
        const lookAheads = revisionHistorySends().filter(
          (c) => (c.args as { Length?: number }).Length === 1
        );
        expect(
          lookAheads.map((c) => (c.args as { Revision?: string }).Revision)
        ).toEqual(["rev-b", "rev-z"]);
        expect(progressiveRequests()).toHaveLength(0);
        for (const { commandId } of lookAheads) completeWalk(commandId, []);

        expect(progressiveRequests()).toHaveLength(1);
      });

      it("reads the revision below a partly loaded copy when its walk adds nothing, and the next round goes straight to it", () => {
        seedBranch({
          localTip: "rev-c",
          remoteTip: "rev-c",
          loadedLocal: [revision("rev-c", "rev-b", 1_000_700)],
          initialTimeSpan: 30,
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        forwardAndReduce(middleware);

        void middleware(progressiveLoadRequested());
        const [walk] = revisionHistorySends();
        expect(walk.args).toMatchObject({ Revision: "rev-c", date: 940_000 });
        ipcProvider.sendCalls.length = 0;
        completeWalk(walk.commandId, [
          { revision: "rev-c", parent: "rev-b", timestamp: 1_000_700 },
        ]);

        const [lookAhead] = revisionHistorySends();
        expect(lookAhead.args).toMatchObject({ Revision: "rev-b", Length: 1 });
        completeWalk(lookAhead.commandId, [
          { revision: "rev-b", parent: "rev-a", timestamp: 500_000 },
        ]);
        expect(revisions().list.local["feature-x"]["rev-b"]).toBeUndefined();

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());

        const sends = revisionHistorySends();
        expect(sends).toHaveLength(1);
        expect(sends[0].args).toMatchObject({
          Revision: "rev-c",
          date: 260_000,
        });
      });

      it("goes to the next revision's own date when a whole step before it would be before time zero", () => {
        seedBranch({
          localTip: "rev-c",
          remoteTip: "rev-c",
          loadedLocal: [revision("rev-c", "rev-b", 1_000_700)],
          initialTimeSpan: 30,
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        forwardAndReduce(middleware);

        void middleware(progressiveLoadRequested());
        const [walk] = revisionHistorySends();
        ipcProvider.sendCalls.length = 0;
        completeWalk(walk.commandId, []);
        const [lookAhead] = revisionHistorySends();
        completeWalk(lookAhead.commandId, [
          { revision: "rev-b", parent: "rev-a", timestamp: 100_000 },
        ]);

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());

        expect(revisionHistorySends().map((call) => call.args)).toEqual([
          expect.objectContaining({ Revision: "rev-c", date: 100_000 }),
        ]);
      });

      it("walks a copy with an all-zero tip from the oldest revision in its own bucket", () => {
        seedBranch({
          localTip: ZEROS,
          remoteTip: "rev-d",
          loadedLocal: [
            revision("rev-s", "rev-r", 1_000_600),
            revision("rev-r", "rev-q", 1_000_500),
          ],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        const localWalks = revisionHistoryPayloads().filter((p) => p.onlyLocal);
        expect(localWalks).toHaveLength(1);
        expect(localWalks[0]).toMatchObject({ revisionId: "rev-r" });
      });

      it("treats an all-zero remote tip with nothing loaded as complete", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: ZEROS,
          loadedLocal: [revision("rev-a", FORK_REV, 1_000_500)],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toHaveLength(0);
        expect(allFullyLoaded()).toBe(true);
      });

      it("still walks the remote copy when its tip was filed under the branch by another walk but does not connect to the local tip", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-d",
          loadedLocal: [
            revision("rev-a", FORK_REV, 1_000_500),
            revision("rev-d", "rev-c", 1_000_800),
          ],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        expect(allFullyLoaded()).toBe(false);
        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({
            branchId: "feature-x",
            revisionId: "rev-d",
            onlyRemote: true,
          }),
        ]);
      });

      it("skips a remote copy whose loaded chain reaches the local tip and keeps walking the local copy", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-d",
          loadedLocal: [revision("rev-a", "rev-z", 1_000_500)],
          loadedRemote: [
            revision("rev-d", "rev-c", 1_000_800),
            revision("rev-c", "rev-b", 1_000_700),
            revision("rev-b", "rev-a", 1_000_600),
          ],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({
            branchId: "feature-x",
            revisionId: "rev-a",
            onlyLocal: true,
          }),
        ]);
      });

      it("keeps walking a moved remote tip whose older parent fell outside the window instead of treating the copy as covered", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-e",
          loadedLocal: [revision("rev-a", "rev-z", 1_000_500)],
          loadedRemote: [
            revision("rev-d", "rev-c", 1_000_800),
            revision("rev-c", "rev-b", 1_000_700),
            revision("rev-b", "rev-a", 1_000_600),
          ],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        forwardAndReduce(middleware);

        void middleware(progressiveLoadRequested());
        const round1 = sendsByLocation();
        expect(round1.remote).toHaveLength(1);
        expect(round1.remote[0].args).toMatchObject({ Revision: "rev-e" });
        completeWalk(round1.local[0].commandId, []);
        completeWalk(round1.remote[0].commandId, [
          { revision: "rev-e", parent: "rev-f", timestamp: 1_000_950 },
        ]);
        expect(allFullyLoaded()).toBe(false);

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());
        const round2 = sendsByLocation();
        expect(round2.remote).toHaveLength(1);
        expect(round2.remote[0].args).toMatchObject({ Revision: "rev-e" });
        completeWalk(round2.local[0].commandId, []);
        completeWalk(round2.remote[0].commandId, [
          { revision: "rev-f", parent: "rev-d", timestamp: 1_000_400 },
        ]);

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());
        expect(sendsByLocation().remote).toHaveLength(0);
      });

      it("re-enters a completed copy once its tip moves to an unloaded revision", () => {
        seedBranch({
          localTip: "rev-a",
          remoteTip: "rev-a",
          loadedLocal: [revision("rev-a", FORK_REV, 1_000_500)],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        expect(allFullyLoaded()).toBe(true);

        const branches = mockedState.branchesSlice as {
          list: { local: unknown[]; remote: Array<Record<string, unknown>> };
        };
        branches.list = {
          local: branches.list.local,
          remote: [{ ...branches.list.remote[0], latest: "rev-b" }],
        };
        expect(allFullyLoaded()).toBe(false);

        void middleware(progressiveLoadRequested());
        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({
            branchId: "feature-x",
            revisionId: "rev-b",
            onlyRemote: true,
          }),
        ]);
      });

      it("treats an empty local copy whose tip is the fork point as complete while the remote copy is still walked", () => {
        seedBranch({
          localTip: FORK_REV,
          remoteTip: "rev-d",
          loadedLocal: [],
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

        void middleware(progressiveLoadRequested());

        expect(revisionHistoryPayloads()).toEqual([
          expect.objectContaining({ revisionId: "rev-d", onlyRemote: true }),
        ]);
      });
    });

    describe("revisions filed under a branch by another branch's walk", () => {
      const revisions = () => mockedState.revisionsSlice as IRevisionsState;

      const reduceRevisionActions = (
        middleware: ReturnType<
          ReturnType<ReturnType<typeof createIPCMiddleware>>
        >
      ) => {
        dispatchMock.mockImplementation((action: UnknownAction) => {
          if (action.type === "revisions/revisionHistoryRequested") {
            void middleware(action as never);
          } else if (action.type.startsWith("revisionsSlice/")) {
            mockedState.revisionsSlice = revisionsReducer(revisions(), action);
          }
        });
      };

      const emit = (
        commandId: string,
        entries: Array<{
          revision: string;
          parent: string;
          branch: string;
          timestamp: number;
        }>
      ) => {
        for (const { revision, parent, branch, timestamp } of entries) {
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
              revision,
              revisionNumber: 1,
              parent: [parent, ""],
            })
          );
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.METADATA, {
              key: "timestamp",
              value: { tag: 0, tagName: "number", data: String(timestamp) },
            })
          );
          ipcProvider.triggerCallback(
            createLorePayload(commandId, LoreEventTag.METADATA, {
              key: "branch",
              value: { tag: 0, tagName: "string", data: branch },
            })
          );
        }
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
      };

      const entry = (
        id: string,
        location: LoreBranchLocation,
        latest: string,
        fork: { revision: string; branch: string },
        isCurrent = false
      ) => ({
        location,
        id,
        name: id,
        category: isCurrent ? "personal" : "default",
        latest,
        stack: [fork],
        creator: "user-1",
        created: 1_000_000,
        isCurrent,
      });

      it("stores the parent branch's lineage revisions without completing the parent copy, which is still walked from its own tip", () => {
        const base = createMockState();
        const personal = entry(
          "personal",
          LoreBranchLocation.LOCAL,
          "p1",
          { revision: "z", branch: "feature-x" },
          true
        );
        mockedState = createMockState({
          branchesSlice: {
            ...(base.branchesSlice as Record<string, unknown>),
            list: {
              local: [
                personal,
                entry("feature-x", LoreBranchLocation.LOCAL, "rev-tip", {
                  revision: "fork-rev",
                  branch: "main",
                }),
              ],
              remote: [],
            },
          },
        });
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        reduceRevisionActions(middleware);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, personal)
        );
        const lineage = ipcProvider.sendCalls.find(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        );
        expect(lineage).toBeDefined();
        emit(lineage!.commandId, [
          {
            revision: "p1",
            parent: "z",
            branch: "personal",
            timestamp: 1_000_900,
          },
          {
            revision: "z",
            parent: "y",
            branch: "feature-x",
            timestamp: 1_000_500,
          },
          {
            revision: "y",
            parent: "fork-rev",
            branch: "feature-x",
            timestamp: 1_000_400,
          },
        ]);

        expect(revisions().list.local["feature-x"]["y"]).toBeDefined();
        expect(
          selectAllBranchesFullyLoaded({ ...mockedState } as RootState)
        ).toBe(false);

        ipcProvider.sendCalls.length = 0;
        void middleware(progressiveLoadRequested());
        const featureWalk = ipcProvider.sendCalls.find(
          (c) =>
            c.commandName === (LoreCommands.REVISION_HISTORY as string) &&
            (c.args as { Revision?: string }).Revision === "rev-tip"
        );
        expect(featureWalk).toBeDefined();
      });
    });

    describe("platform refresh walks", () => {
      const forwardWalks = (
        middleware: ReturnType<
          ReturnType<ReturnType<typeof createIPCMiddleware>>
        >
      ) => {
        dispatchMock.mockImplementation((action: { type: string }) => {
          if (revisionHistoryRequested.match(action)) {
            void middleware(action as never);
          }
        });
      };

      const revisionHistorySends = () =>
        ipcProvider.sendCalls.filter(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        );

      const currentEntry = {
        location: LoreBranchLocation.LOCAL,
        id: "branch-current",
        name: "branch-current",
        category: "default",
        latest: "abc123",
        stack: [],
        creator: "user-1",
        created: 1700000000,
        isCurrent: true,
      };

      const completeCurrent = (commandId: string, timestamp: number) => {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["parent-1", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { tag: 0, tagName: "number", data: String(timestamp) },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { tag: 0, tagName: "string", data: "branch-current" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
      };

      it("Should hold a commit refresh that lands before the cutoff and send it dated once the current branch completes", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardWalks(middleware);
        ipcProvider.triggerCallback(
          createLorePayload(
            "cmd-bl",
            LoreEventTag.BRANCH_LIST_ENTRY,
            currentEntry
          )
        );
        expect(revisionHistorySends()).toHaveLength(1);

        ipcProvider.triggerCallback(
          createPlatformPayload("cmd-p1", PlatformEventTag.BRANCH_COMMITTED, {
            branchId: "branch-1",
            revisionId: "new-rev",
          })
        );
        expect(revisionHistorySends()).toHaveLength(1);

        completeCurrent(revisionHistorySends()[0].commandId, 1700000000);

        const sends = revisionHistorySends();
        expect(sends).toHaveLength(2);
        expect(sends[1].args).toMatchObject({
          Branch: "branch-1",
          Local: true,
          date: 1700000000,
          Length: 2147483647,
        });
      });

      it("Should send a push refresh after the cutoff bounded by the cutoff date", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardWalks(middleware);
        ipcProvider.triggerCallback(
          createLorePayload(
            "cmd-bl",
            LoreEventTag.BRANCH_LIST_ENTRY,
            currentEntry
          )
        );
        completeCurrent(revisionHistorySends()[0].commandId, 1700000000);
        mockedState.branchesSlice = {
          ...(mockedState.branchesSlice as Record<string, unknown>),
          viewedBranchId: "branch-1",
        };

        ipcProvider.triggerCallback(
          createPlatformPayload("cmd-p2", PlatformEventTag.BRANCH_PUSHED, {
            branchId: "branch-1",
            revisionId: "new-rev",
          })
        );

        const sends = revisionHistorySends();
        expect(sends).toHaveLength(2);
        expect(sends[1].args).toMatchObject({
          Branch: "branch-1",
          Remote: true,
          date: 1700000000,
          Length: 2147483647,
        });
      });

      it("Should hold a refresh that lands before any branch entry and release it with the length cap when the list ends without a current branch", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardWalks(middleware);

        ipcProvider.triggerCallback(
          createPlatformPayload("cmd-p3", PlatformEventTag.BRANCH_CREATED, {
            branchId: "branch-new",
            revisionId: "new-rev",
          })
        );
        expect(revisionHistorySends()).toHaveLength(0);

        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.LOCAL,
          })
        );
        expect(revisionHistorySends()).toHaveLength(0);
        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_END, {
            location: LoreBranchLocation.REMOTE,
          })
        );

        const sends = revisionHistorySends();
        expect(sends).toHaveLength(1);
        expect(sends[0].args).toMatchObject({
          Branch: "branch-new",
          Remote: true,
          Length: DATED_FETCH_CAP,
        });
        expect((sends[0].args as Record<string, unknown>).date).toBeUndefined();
      });

      it("Should send one walk for a branch that is both listed and pushed while the cutoff is pending", () => {
        const middleware =
          createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
        void middleware(branchListRequested());
        forwardWalks(middleware);
        ipcProvider.triggerCallback(
          createLorePayload(
            "cmd-bl",
            LoreEventTag.BRANCH_LIST_ENTRY,
            currentEntry
          )
        );
        ipcProvider.triggerCallback(
          createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
            ...currentEntry,
            location: LoreBranchLocation.REMOTE,
            id: "branch-other",
            name: "branch-other",
            isCurrent: false,
          })
        );
        ipcProvider.triggerCallback(
          createPlatformPayload("cmd-p4", PlatformEventTag.BRANCH_PUSHED, {
            branchId: "branch-other",
            revisionId: "new-rev",
          })
        );

        completeCurrent(revisionHistorySends()[0].commandId, 1700000000);
        answerTipWalks(ipcProvider, 1700000001);

        const otherWalks = revisionHistorySends().filter(
          (c) => (c.args as { Branch?: string }).Branch === "branch-other"
        );
        expect(otherWalks).toHaveLength(1);
        expect(otherWalks[0].args).toMatchObject({ date: 1700000000 });
      });
    });
  });

  describe("walk bounding at the send site", () => {
    const CUTOFF = 1_700_000_000;

    const forwardWalks = (
      middleware: ReturnType<ReturnType<ReturnType<typeof createIPCMiddleware>>>
    ) => {
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (revisionHistoryRequested.match(action)) {
          void middleware(action as never);
        }
      });
    };

    const historySends = () =>
      ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.REVISION_HISTORY
      );

    it("rebinds a walk carrying date 0 to the cutoff instead of sending it undated", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      forwardWalks(middleware);
      seedCutoffThrough(ipcProvider, CUTOFF);
      ipcProvider.sendCalls.length = 0;

      void middleware(
        revisionHistoryRequested({ branchId: "b", onlyRemote: true, date: 0 })
      );

      expect(historySends().map((call) => call.args)).toEqual([
        expect.objectContaining({
          Branch: "b",
          date: CUTOFF,
          Length: 2147483647,
        }),
      ]);
    });

    it("sends a last round at the earliest positive date instead of a non-positive cutoff, then stops", () => {
      mockedState.branchesSlice = {
        ...(mockedState.branchesSlice as Record<string, unknown>),
        list: {
          local: [{ id: "b", latest: "tip", stack: [] }],
          remote: [],
        },
      };
      mockedState.revisionsSlice = {
        ...(mockedState.revisionsSlice as Record<string, unknown>),
        list: {
          local: {
            b: { tip: { parent: ["older", ""], metadata: { timestamp: 300 } } },
          },
          remote: {},
        },
        currentCutoffDate: 300,
        initialTimeSpan: 500,
      };
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      forwardWalks(middleware);

      void middleware(progressiveLoadRequested());

      expect(historySends().map((call) => call.args)).toEqual([
        expect.objectContaining({ Revision: "tip", date: 1 }),
      ]);
      expect(dispatchMock).not.toHaveBeenCalledWith(
        setProgressiveLoadStatus("idle")
      );

      ipcProvider.sendCalls.length = 0;
      (
        mockedState.revisionsSlice as { currentCutoffDate: number }
      ).currentCutoffDate = 1;
      void middleware(progressiveLoadRequested());

      expect(historySends()).toEqual([]);
      expect(dispatchMock).toHaveBeenCalledWith(
        setProgressiveLoadStatus("idle")
      );
    });

    it("holds an archived reveal walk until the cutoff, sends it dated and stores its revisions as a lane", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      forwardWalks(middleware);

      void middleware(
        revisionHistoryRequested({
          branchId: "old",
          revisionId: "old-tip",
          onlyRemote: true,
        })
      );
      expect(historySends()).toEqual([]);

      seedCutoffThrough(ipcProvider, CUTOFF);

      const reveal = historySends().find(
        (call) => (call.args as { Revision?: string }).Revision === "old-tip"
      );
      expect(reveal?.args).toEqual(
        expect.objectContaining({
          Revision: "old-tip",
          Remote: true,
          date: CUTOFF,
          Length: 2147483647,
        })
      );
      expect((reveal?.args as Record<string, unknown>).Branch).toBeUndefined();

      ipcProvider.triggerCallback(
        createLorePayload(
          reveal!.commandId,
          LoreEventTag.REVISION_HISTORY_ENTRY,
          { revision: "old-tip", parent: ["old-1", ""] }
        )
      );
      ipcProvider.triggerCallback(
        createLorePayload(reveal!.commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: "old" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(reveal!.commandId, LoreEventTag.COMPLETE, {
          status: 0,
        })
      );

      const batches = dispatchMock.mock.calls
        .map(([action]) => action as { type: string; payload: unknown })
        .filter((action) => loreRevisionHistoryBatch.match(action))
        .map(
          (action) =>
            action.payload as {
              isParentResolution?: boolean;
              entries: Array<{ event: { revision: string } }>;
            }
        )
        .filter((payload) =>
          payload.entries.some((entry) => entry.event.revision === "old-tip")
        );
      expect(batches).toHaveLength(1);
      expect(batches[0].isParentResolution).toBeUndefined();
      expect(dispatchMock).toHaveBeenCalledWith(
        revisionsForBranchLoaded({
          location: LoreBranchLocation.REMOTE,
          branchId: "old",
        })
      );
    });
  });

  describe("initial fetch shape without a configured size", () => {
    it("sends the current branch with the initial-load length and sends held branches date-floored and capped after its COMPLETE", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      dispatchMock.mockImplementation((action: unknown) =>
        middleware(action as never)
      );

      void middleware(branchListRequested());

      ipcProvider.triggerCallback(
        createLorePayload("list-cmd", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "main",
          name: "main",
          category: "default",
          latest: "abc123",
          stack: [],
          creator: "user-1",
          created: 1700000000,
          isCurrent: true,
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload("list-cmd", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "feature",
          name: "feature",
          category: "default",
          latest: "abc123",
          stack: [],
          creator: "user-1",
          created: 1700000000,
          isCurrent: false,
        })
      );

      const historySends = () =>
        ipcProvider.sendCalls.filter(
          (c) => c.commandName === LoreCommands.REVISION_HISTORY
        );
      expect(historySends()).toHaveLength(1);
      const currentSend = historySends()[0];
      expect(currentSend.args).toMatchObject({
        Branch: "main",
        Length: INITIAL_LOAD_REVISION_COUNT,
        only_branch: false,
      });

      ipcProvider.triggerCallback(
        createLorePayload(
          currentSend.commandId,
          LoreEventTag.REVISION_HISTORY_ENTRY,
          { revision: "rev-1", revisionNumber: 1, parent: ["p", ""] }
        )
      );
      ipcProvider.triggerCallback(
        createLorePayload(currentSend.commandId, LoreEventTag.METADATA, {
          key: "timestamp",
          value: { tag: 0, tagName: "number", data: "1700000000" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(currentSend.commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { tag: 0, tagName: "string", data: "main" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(currentSend.commandId, LoreEventTag.COMPLETE, {})
      );

      answerTipWalks(ipcProvider, 1700000001);

      const featureSends = historySends().filter(
        (c) => (c.args as Record<string, unknown>).Branch === "feature"
      );
      expect(featureSends).toHaveLength(1);
      expect(featureSends[0].args).toMatchObject({
        date: 1700000000,
        Length: DATED_FETCH_CAP,
        only_branch: true,
      });
    });
  });

  describe("revision-fetch telemetry", () => {
    beforeEach(() => {
      setRevisionFetchTelemetryEnabled(true);
    });

    afterEach(() => {
      setRevisionFetchTelemetryEnabled(false);
    });

    it("records peak REVISION_HISTORY concurrency and clears it on a new load cycle", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

      void middleware(branchListRequested());
      void middleware(
        revisionHistoryRequested({
          branchId: "b1",
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        })
      );
      void middleware(
        revisionHistoryRequested({
          branchId: "b2",
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        })
      );
      void middleware(
        revisionHistoryRequested({
          branchId: "b3",
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        })
      );

      expect(getRevisionFetchTelemetry()).toMatchObject({
        inFlight: 3,
        peakConcurrency: 3,
      });

      const revisionSends = ipcProvider.sendCalls.filter(
        (c) => c.commandName === LoreCommands.REVISION_HISTORY
      );
      ipcProvider.triggerCallback(
        createLorePayload(revisionSends[0].commandId, LoreEventTag.COMPLETE, {})
      );

      expect(getRevisionFetchTelemetry()).toMatchObject({
        inFlight: 2,
        peakConcurrency: 3,
      });

      // A fresh branch-list load resets the telemetry window.
      void middleware(branchListRequested());
      expect(getRevisionFetchTelemetry()).toMatchObject({
        inFlight: 0,
        peakConcurrency: 0,
      });
    });
  });

  describe("parent-resolution batch coalescing", () => {
    const WALK_COUNT = 4;

    const seedChildren = () => {
      mockedState.branchesSlice = {
        ...(mockedState.branchesSlice as Record<string, unknown>),
        list: {
          local: [{ id: "branch-1" }],
          remote: [{ id: "main" }],
        },
      };
      mockedState.revisionsSlice = {
        ...(mockedState.revisionsSlice as Record<string, unknown>),
        list: {
          local: {
            "branch-1": Object.fromEntries(
              Array.from({ length: WALK_COUNT }, (_, i) => [
                `child-${i}`,
                {
                  revision: `child-${i}`,
                  revisionNumber: i,
                  parent: ["first-parent", `parent-${i}`],
                },
              ])
            ),
          },
          remote: {},
        },
        parentResolutionRevisions: {},
        parentRevisionsLoading: Object.fromEntries(
          Array.from({ length: WALK_COUNT }, (_, i) => [
            `parent-${i}`,
            "loading",
          ])
        ),
      };
    };

    const startWalks = () => {
      seedChildren();
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (
          revisionHistoryRequested.match(action) ||
          branchInfoRequested.match(action)
        ) {
          void middleware(action as never);
        }
      });
      for (let i = 0; i < WALK_COUNT; i += 1) {
        void middleware(
          revisionHistoryForRevision({
            revisionId: `child-${i}`,
            parentRevisionId: `parent-${i}`,
          })
        );
      }
      const probes = ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.REVISION_INFO
      );
      probes.forEach((probe, i) => {
        ipcProvider.triggerCallback(
          createLorePayload(probe.commandId, LoreEventTag.REVISION_INFO, {
            revision: `parent-${i}`,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(probe.commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: "deleted-personal" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(probe.commandId, LoreEventTag.COMPLETE, {
            status: 0,
          })
        );
      });
      const categoryRequest = ipcProvider.sendCalls.find(
        (call) => call.commandName === LoreCommands.BRANCH_INFO
      );
      if (!categoryRequest) throw new Error("no BRANCH_INFO was sent");
      ipcProvider.triggerCallback(
        createLorePayload(categoryRequest.commandId, LoreEventTag.BRANCH_INFO, {
          id: "deleted-personal",
          name: "deleted-personal",
          category: "personal",
          latest: "0000",
          latestRemote: "bridge-tip",
          parent: "main",
          branchPoint: "bridge-base",
          creator: "user-1",
          created: 1,
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(categoryRequest.commandId, LoreEventTag.COMPLETE, {
          status: 0,
        })
      );
      const walks = ipcProvider.sendCalls.filter(
        (call) => call.commandName === LoreCommands.REVISION_HISTORY
      );
      return { middleware, walks };
    };

    const completeWalk = (commandId: string, index: number) => {
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
          revision: `parent-${index}`,
          parent: ["bridge-base", ""],
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: "deleted-personal" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 0 })
      );
    };

    const storedBatches = () =>
      dispatchMock.mock.calls
        .map(([action]) => action as { type: string; payload: unknown })
        .filter((action) => loreRevisionHistoryBatch.match(action))
        .map(
          (action) =>
            action.payload as {
              entries: Array<{ event: { revision: string } }>;
              isParentResolution?: boolean;
            }
        );

    const storedRevisions = () =>
      storedBatches().map((batch) =>
        batch.entries.map((entry) => entry.event.revision)
      );

    it("sends one walk per parent", () => {
      const { walks } = startWalks();

      expect(walks).toHaveLength(WALK_COUNT);
    });

    it("stores the first completed walk at once and merges walks that finish inside the interval into one later batch", () => {
      const { walks } = startWalks();

      completeWalk(walks[0].commandId, 0);
      expect(storedRevisions()).toEqual([["parent-0"]]);

      completeWalk(walks[1].commandId, 1);
      completeWalk(walks[2].commandId, 2);
      expect(storedRevisions()).toEqual([["parent-0"]]);

      vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);
      expect(storedRevisions()).toEqual([
        ["parent-0"],
        ["parent-1", "parent-2"],
      ]);
    });

    it("marks every coalesced batch as parent resolution", () => {
      const { walks } = startWalks();

      completeWalk(walks[0].commandId, 0);
      completeWalk(walks[1].commandId, 1);
      vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);

      expect(storedBatches().map((batch) => batch.isParentResolution)).toEqual([
        true,
        true,
      ]);
    });

    it("flushes on arrival once the interval has passed even if the timer never fired", () => {
      const { walks } = startWalks();
      completeWalk(walks[0].commandId, 0);
      completeWalk(walks[1].commandId, 1);

      vi.setSystemTime(Date.now() + 5_000);
      completeWalk(walks[2].commandId, 2);

      expect(storedRevisions()).toEqual([
        ["parent-0"],
        ["parent-1", "parent-2"],
      ]);
    });

    it("drops buffered walks when the branch list reloads", () => {
      const { middleware, walks } = startWalks();
      completeWalk(walks[0].commandId, 0);
      completeWalk(walks[1].commandId, 1);

      void middleware(branchListRequested());
      vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS * 4);

      expect(storedRevisions()).toEqual([["parent-0"]]);
    });

    it("flushes buffered walks before a branch deletion is handled", () => {
      const { walks } = startWalks();
      completeWalk(walks[0].commandId, 0);
      completeWalk(walks[1].commandId, 1);
      expect(storedRevisions()).toEqual([["parent-0"]]);

      ipcProvider.triggerCallback(
        createPlatformPayload("cmd-deleted", PlatformEventTag.BRANCH_DELETED, {
          branchId: "gone",
        })
      );

      expect(storedRevisions()).toEqual([["parent-0"], ["parent-1"]]);
    });
  });

  describe("branch-phase arrival coalescing", () => {
    type Middleware = ReturnType<
      ReturnType<ReturnType<typeof createIPCMiddleware>>
    >;

    const completeBranchFetch = (
      middleware: Middleware,
      branchId: string,
      revision: string
    ) => {
      void middleware(
        revisionHistoryRequested({
          branchId,
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        }) as never
      );
      const { commandId } =
        ipcProvider.sendCalls[ipcProvider.sendCalls.length - 1];
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
          revision,
          revisionNumber: 1,
          parent: ["", ""],
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.METADATA, {
          key: "branch",
          value: { data: branchId },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );
    };

    const batchDispatches = () =>
      dispatchMock.mock.calls.filter(
        (call: unknown[]) =>
          (call[0] as { type: string }).type ===
          "revisionsSlice/loreRevisionHistoryBatch"
      );

    it("merges two branch COMPLETEs inside the window into one batch dispatched on the timer", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

      completeBranchFetch(middleware, "branch-1", "rev-1");
      completeBranchFetch(middleware, "branch-2", "rev-2");

      expect(batchDispatches()).toHaveLength(0);
      expect(
        dispatchMock.mock.calls.filter(([action]) =>
          revisionsForBranchesLoaded.match(action as UnknownAction)
        )
      ).toHaveLength(0);

      drainBranchArrivals();

      const batches = batchDispatches();
      expect(batches).toHaveLength(1);
      const { entries } = (
        batches[0][0] as {
          payload: {
            entries: Array<{ event: { revision: string } }>;
          };
        }
      ).payload;
      expect(entries.map((entry) => entry.event.revision)).toEqual([
        "rev-1",
        "rev-2",
      ]);
      expect(dispatchMock).toHaveBeenCalledWith(
        revisionsForBranchesLoaded([
          { location: LoreBranchLocation.LOCAL, branchId: "branch-1" },
          { location: LoreBranchLocation.LOCAL, branchId: "branch-2" },
        ])
      );
    });

    it("processes the current-branch COMPLETE immediately so the cutoff is set synchronously", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      void middleware(branchListRequested() as never);

      // The current-branch fetch is dispatched from the BRANCH_LIST_ENTRY
      // handler, so the mock store has to re-enter the middleware like the real
      // one does.
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (action.type === "revisions/revisionHistoryRequested") {
          void middleware(action as never);
        }
      });

      ipcProvider.triggerCallback(
        createLorePayload("cmd-list", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "branch-current",
          name: "current",
          category: "default",
          latest: "abc123",
          stack: [],
          creator: "user-1",
          created: 1700000000,
          isCurrent: true,
        })
      );

      const currentSend = ipcProvider.sendCalls.find(
        (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
      );
      const commandId = currentSend!.commandId;

      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
          revision: "rev-1",
          revisionNumber: 1,
          parent: ["", ""],
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.METADATA, {
          key: "timestamp",
          value: { data: "1700000000" },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );

      expect(batchDispatches()).toHaveLength(1);
      expect(dispatchMock).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "revisionsSlice/setCurrentCutoffDate",
          payload: 1700000000,
        })
      );
    });

    it("drops a buffered arrival when a new load resets the middleware", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);

      completeBranchFetch(middleware, "branch-1", "rev-1");
      expect(batchDispatches()).toHaveLength(0);

      void middleware(branchListRequested() as never);
      dispatchMock.mockClear();
      drainBranchArrivals();

      expect(batchDispatches()).toHaveLength(0);
    });
  });

  describe("cutoff top-up", () => {
    type Middleware = ReturnType<
      ReturnType<ReturnType<typeof createIPCMiddleware>>
    >;

    const CUTOFF = 1700000000;

    type MockRevisionsSlice = {
      list: Record<string, Record<string, Record<string, unknown>>>;
      revisionsLoaded: Record<string, Record<string, boolean>>;
    };

    const revisions = () => mockedState.revisionsSlice as MockRevisionsSlice;
    const branches = () =>
      mockedState.branchesSlice as {
        list: { local: unknown[]; remote: unknown[] };
      };

    // The mock store never runs reducers, so write by hand what a landed
    // initial fetch would have left in state: branch entry, loaded flag, and
    // the one loaded revision at the tip, whose parent is still unloaded.
    const seedLoadedLane = (
      branchId: string,
      timestamp: number,
      location: LoreBranchLocation = LoreBranchLocation.LOCAL,
      parent = "deeper-rev"
    ) => {
      const locKey = location === LoreBranchLocation.LOCAL ? "local" : "remote";
      const cursor = `${branchId}-oldest`;
      revisions().revisionsLoaded[locKey][branchId] = true;
      revisions().list[locKey][branchId] = {
        [cursor]: {
          revision: cursor,
          revisionNumber: 1,
          parent: [parent, ""],
          metadata: { timestamp, branch: branchId },
        },
      };
      branches().list[locKey].push({
        location,
        id: branchId,
        name: branchId,
        category: "default",
        latest: cursor,
        stack: [],
        creator: "user-1",
        created: CUTOFF,
        isCurrent: false,
      });
      return cursor;
    };

    // Drives the current branch to COMPLETE, which is what seeds the cutoff.
    const setCutoff = (middleware: Middleware, revisionBatchSize?: number) => {
      void middleware(
        (revisionBatchSize === undefined
          ? branchListRequested()
          : branchListRequested({ revisionBatchSize })) as never
      );
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (action.type === "revisions/revisionHistoryRequested") {
          void middleware(action as never);
        }
      });

      ipcProvider.triggerCallback(
        createLorePayload("cmd-list", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "branch-current",
          name: "current",
          category: "default",
          latest: "abc123",
          stack: [],
          creator: "user-1",
          created: CUTOFF,
          isCurrent: true,
        })
      );

      const { commandId } = ipcProvider.sendCalls.find(
        (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
      )!;
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
          revision: "rev-current",
          revisionNumber: 1,
          parent: ["older-rev", ""],
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.METADATA, {
          key: "timestamp",
          value: { data: String(CUTOFF) },
        })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );
    };

    // A branch-shape initial fetch (no revisionId) buffered behind the flush.
    const completeBranchShapeFetch = (
      middleware: Middleware,
      action: ReturnType<typeof revisionHistoryRequested>
    ) => {
      void middleware(action as never);
      const { commandId } =
        ipcProvider.sendCalls[ipcProvider.sendCalls.length - 1];
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );
      return commandId;
    };

    const topUpDispatches = () =>
      dispatchMock.mock.calls
        .map(
          (call: unknown[]) =>
            call[0] as { type: string; payload: Record<string, unknown> }
        )
        .filter(
          (action) =>
            action.type === "revisions/revisionHistoryRequested" &&
            action.payload.revisionId !== undefined
        );

    it("Should request one cutoff-bounded top-up for a lane whose oldest loaded revision is newer than the cutoff", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const cursor = seedLoadedLane("branch-busy", CUTOFF + 5000);

      setCutoff(middleware);

      const topUps = topUpDispatches();
      expect(topUps).toHaveLength(1);
      expect(topUps[0].payload).toMatchObject({
        branchId: "branch-busy",
        revisionId: cursor,
        onlyLocal: true,
        onlyRemote: false,
        date: CUTOFF,
        onlyBranch: true,
      });
    });

    it("Should top up from the tip's connected frontier even when older disconnected revisions of the lane are already loaded", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const tip = seedLoadedLane("branch-busy", CUTOFF + 5000);
      revisions().list.local["branch-busy"]["lineage-rev"] = {
        revision: "lineage-rev",
        revisionNumber: 1,
        parent: ["fork-rev", ""],
        metadata: { timestamp: CUTOFF - 100, branch: "branch-busy" },
      };

      setCutoff(middleware);

      const topUps = topUpDispatches();
      expect(topUps).toHaveLength(1);
      expect(topUps[0].payload).toMatchObject({
        branchId: "branch-busy",
        revisionId: tip,
        date: CUTOFF,
      });
    });

    it("Should request a top-up for a remote lane with onlyRemote set", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      seedLoadedLane("branch-remote", CUTOFF + 5000, LoreBranchLocation.REMOTE);

      setCutoff(middleware);

      const topUps = topUpDispatches();
      expect(topUps).toHaveLength(1);
      expect(topUps[0].payload).toMatchObject({
        branchId: "branch-remote",
        onlyLocal: false,
        onlyRemote: true,
        date: CUTOFF,
      });
    });

    it("Should not top up a lane whose oldest loaded revision is at or older than the cutoff", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      seedLoadedLane("branch-at-cutoff", CUTOFF);
      seedLoadedLane("branch-older", CUTOFF - 5000);

      setCutoff(middleware);

      expect(topUpDispatches()).toHaveLength(0);
    });

    it("Should not top up a lane whose loaded chain already reaches the root", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      seedLoadedLane(
        "branch-done",
        CUTOFF + 5000,
        LoreBranchLocation.LOCAL,
        "0".repeat(64)
      );

      setCutoff(middleware);

      expect(topUpDispatches()).toHaveLength(0);
    });

    const emitEntries = (
      commandId: string,
      branchId: string,
      count: number
    ) => {
      for (let i = 0; i < count; i++) {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: `${branchId}-rev-${i}`,
            revisionNumber: count - i,
            parent: [`${branchId}-rev-${i + 1}`, ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { data: String(CUTOFF + 10000 - i) },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "branch",
            value: { data: branchId },
          })
        );
      }
    };

    const completeDatedFetchWithEntries = (
      middleware: Middleware,
      branchId: string,
      count: number,
      length = DATED_FETCH_CAP
    ) => {
      void middleware(
        revisionHistoryRequested({
          branchId,
          onlyLocal: true,
          date: CUTOFF,
          length,
        }) as never
      );
      const { commandId } =
        ipcProvider.sendCalls[ipcProvider.sendCalls.length - 1];
      emitEntries(commandId, branchId, count);
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );
    };

    it("Should not top up a lane whose dated fetch returned fewer entries than the cap, since the date stopped it", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      setCutoff(middleware);
      expect(topUpDispatches()).toHaveLength(0);

      seedLoadedLane("branch-late", CUTOFF + 5000);
      completeDatedFetchWithEntries(
        middleware,
        "branch-late",
        DATED_FETCH_CAP - 1
      );
      dispatchMock.mockClear();
      drainBranchArrivals();

      expect(topUpDispatches()).toHaveLength(0);
    });

    it("Should not top up a lane whose dated fetch returned fewer entries than the configured batch size", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      setCutoff(middleware, 100);
      expect(topUpDispatches()).toHaveLength(0);

      seedLoadedLane("branch-late", CUTOFF + 5000);
      completeDatedFetchWithEntries(middleware, "branch-late", 99, 100);
      dispatchMock.mockClear();
      drainBranchArrivals();

      expect(topUpDispatches()).toHaveLength(0);
    });

    it("Should top up a lane whose dated fetch returned the full configured batch size", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      setCutoff(middleware, 100);

      seedLoadedLane("branch-late", CUTOFF + 5000);
      completeDatedFetchWithEntries(middleware, "branch-late", 100, 100);
      dispatchMock.mockClear();
      drainBranchArrivals();

      expect(topUpDispatches()).toHaveLength(1);
    });

    it("Should top up a lane whose dated fetch returned the full cap, since the cap may have stopped it before the cutoff", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      setCutoff(middleware);
      expect(topUpDispatches()).toHaveLength(0);

      const cursor = seedLoadedLane("branch-late", CUTOFF + 5000);
      completeDatedFetchWithEntries(middleware, "branch-late", DATED_FETCH_CAP);
      dispatchMock.mockClear();
      drainBranchArrivals();

      const topUps = topUpDispatches();
      expect(topUps).toHaveLength(1);
      expect(topUps[0].payload).toMatchObject({
        branchId: "branch-late",
        revisionId: cursor,
        date: CUTOFF,
      });
    });

    it("Should not cascade when a top-up completes with no entries", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      seedLoadedLane("branch-busy", CUTOFF + 5000);
      setCutoff(middleware);
      expect(topUpDispatches()).toHaveLength(1);

      // setCutoff forwards dispatches into the middleware, so the top-up's own
      // IPC command is the last REVISION_HISTORY send.
      const topUpCommandId = [...ipcProvider.sendCalls]
        .reverse()
        .find(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        )!.commandId;
      dispatchMock.mockClear();
      ipcProvider.triggerCallback(
        createLorePayload(topUpCommandId, LoreEventTag.COMPLETE, {})
      );
      drainBranchArrivals();

      expect(topUpDispatches()).toHaveLength(0);
      expect(
        dispatchMock.mock.calls.filter(
          (call: unknown[]) =>
            (call[0] as { type: string }).type ===
              "revisions/revisionHistoryRequested" ||
            (call[0] as { type: string }).type ===
              "revisions/progressiveLoadRequested"
        )
      ).toHaveLength(0);
    });

    it("Should store a top-up reply longer than the cap whole and not ask for more", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      seedLoadedLane("branch-busy", CUTOFF + 5000);
      setCutoff(middleware);
      const topUp = [...ipcProvider.sendCalls]
        .reverse()
        .find(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        )!;
      expect(topUp.args).toMatchObject({ date: CUTOFF, Length: 2147483647 });

      dispatchMock.mockClear();
      emitEntries(topUp.commandId, "branch-busy", DATED_FETCH_CAP * 2 + 1);
      ipcProvider.triggerCallback(
        createLorePayload(topUp.commandId, LoreEventTag.COMPLETE, {})
      );
      drainBranchArrivals();

      const actions = dispatchMock.mock.calls.map(
        (call: unknown[]) =>
          call[0] as { type: string; payload: { entries: unknown[] } }
      );
      expect(
        actions
          .filter((action) => loreRevisionHistoryBatch.match(action))
          .map((action) => action.payload.entries.length)
      ).toEqual([DATED_FETCH_CAP * 2 + 1]);
      expect(
        actions.filter(
          (action) =>
            action.type === "revisions/revisionHistoryRequested" ||
            action.type === "revisions/progressiveLoadRequested"
        )
      ).toHaveLength(0);
    });

    it("Should not top up the same branch twice", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      seedLoadedLane("branch-busy", CUTOFF + 5000);
      setCutoff(middleware);
      expect(topUpDispatches()).toHaveLength(1);

      dispatchMock.mockClear();
      completeBranchShapeFetch(
        middleware,
        revisionHistoryRequested({
          branchId: "branch-busy",
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        })
      );
      drainBranchArrivals();

      expect(topUpDispatches()).toHaveLength(0);
    });

    it("Should not top up a branch whose refresh walk is already bounded by the cutoff", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      setCutoff(middleware);

      seedLoadedLane("branch-commit", CUTOFF + 5000);
      dispatchMock.mockClear();
      completeBranchShapeFetch(
        middleware,
        revisionHistoryRequested({
          branchId: "branch-commit",
          onlyLocal: true,
          date: CUTOFF,
        })
      );
      drainBranchArrivals();

      expect(topUpDispatches()).toHaveLength(0);
    });
  });

  describe("branch refresh pill on a failed walk", () => {
    afterEach(() => {
      setRevisionFetchTelemetryEnabled(false);
    });

    const replayRevisionActions = (initial: IRevisionsState) =>
      dispatchMock.mock.calls.reduce(
        (state: IRevisionsState, call: unknown[]) =>
          revisionsReducer(state, call[0] as UnknownAction),
        initial
      );

    const pendingLocalRefresh = (branchId: string) =>
      revisionsReducer(
        undefined,
        branchRefreshStarted({ branchId, location: LoreBranchLocation.LOCAL })
      );

    const startRevisionHistoryFetch = (branchId: string) => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      void middleware(
        revisionHistoryRequested({
          branchId,
          onlyLocal: true,
          length: DATED_FETCH_CAP,
        })
      );
      dispatchMock.mockClear();
      return ipcProvider.sendCalls[ipcProvider.sendCalls.length - 1].commandId;
    };

    it("closes telemetry when the walk ends in ERROR without COMPLETE", () => {
      setRevisionFetchTelemetryEnabled(true);
      resetRevisionFetchTelemetry();
      const commandId = startRevisionHistoryFetch("branch-1");
      expect(getRevisionFetchTelemetry().inFlight).toBe(1);

      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 1 })
      );

      expect(getRevisionFetchTelemetry().inFlight).toBe(0);
    });

    it("still reports the branch loaded when a COMPLETE follows the ERROR", () => {
      const commandId = startRevisionHistoryFetch("branch-1");

      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 1 })
      );
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );
      drainBranchArrivals();

      expect(dispatchMock).toHaveBeenCalledWith(
        revisionsForBranchesLoaded([
          { location: LoreBranchLocation.LOCAL, branchId: "branch-1" },
        ])
      );
      expect(
        replayRevisionActions(pendingLocalRefresh("branch-1"))
          .branchRefreshPending
      ).toEqual({});
    });
  });

  describe("tip walks at startup", () => {
    it("holds the other branches' tip walks until the current branch has set the cutoff", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (action.type === "revisions/revisionHistoryRequested") {
          void middleware(action as never);
        }
      });
      void middleware(branchListRequested() as never);
      const tipWalks = () =>
        ipcProvider.sendCalls.filter(
          (call) =>
            call.commandName === (LoreCommands.REVISION_HISTORY as string) &&
            (call.args as { Length?: number }).Length === 1
        );
      ipcProvider.triggerCallback(
        createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "branch-1",
          name: "branch-1",
          category: "default",
          latest: "tip-1",
          stack: [],
          creator: "user-1",
          created: 0,
          isCurrent: false,
        })
      );
      vi.advanceTimersByTime(ARRIVAL_FLUSH_INTERVAL_MS);
      expect(tipWalks()).toHaveLength(0);

      seedCutoffThrough(ipcProvider, 100);

      expect(tipWalks().map((call) => call.args)).toEqual([
        expect.objectContaining({ Revision: "tip-1", Local: true }),
      ]);
    });
  });

  describe("first loads that complete while the graph is hidden", () => {
    const hide = () => {
      mockedState = createMockState({
        revisionsSlice: {
          ...(createMockState().revisionsSlice as Record<string, unknown>),
          graphVisible: false,
        },
      });
    };

    const startBranchFetch = (
      middleware: ReturnType<
        ReturnType<ReturnType<typeof createIPCMiddleware>>
      >,
      branchId: string
    ) => {
      void middleware(
        revisionHistoryRequested({
          branchId,
          onlyLocal: true,
          length: 25,
        }) as never
      );
      return ipcProvider.sendCalls[ipcProvider.sendCalls.length - 1].commandId;
    };

    const loadedDispatches = () =>
      dispatchMock.mock.calls.filter(([action]) =>
        revisionsForBranchesLoaded.match(action as UnknownAction)
      );

    const revisionHistoryRequests = () =>
      dispatchMock.mock.calls
        .map(([action]) => action as UnknownAction)
        .filter((action) => revisionHistoryRequested.match(action));

    it("does not mark the branch loaded, then re-requests it when the graph shows", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const commandId = startBranchFetch(middleware, "branch-1");

      hide();
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 2 })
      );
      drainBranchArrivals();

      expect(loadedDispatches()).toHaveLength(0);
      expect(revisionHistoryRequests()).toHaveLength(0);

      void middleware(setGraphVisibility(true) as never);

      expect(revisionHistoryRequests()).toEqual([
        revisionHistoryRequested({
          branchId: "branch-1",
          onlyLocal: true,
          length: 25,
        }),
      ]);
    });

    const tipRepliesWhileHidden = (tipTimestamp: number) => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (action.type === "revisions/revisionHistoryRequested") {
          void middleware(action as never);
        }
      });
      void middleware(branchListRequested() as never);
      seedCutoffThrough(ipcProvider, 100);
      ipcProvider.triggerCallback(
        createLorePayload("cmd-bl", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "branch-1",
          name: "branch-1",
          category: "default",
          latest: "tip-1",
          stack: [],
          creator: "user-1",
          created: 0,
          isCurrent: false,
        })
      );
      drainBranchArrivals();
      dispatchMock.mockClear();

      hide();
      answerTipWalks(ipcProvider, tipTimestamp);
      drainBranchArrivals();
      expect(loadedDispatches()).toHaveLength(0);
      expect(revisionHistoryRequests()).toHaveLength(0);

      mockedState = createMockState();
      void middleware(setGraphVisibility(true) as never);
      drainBranchArrivals();
    };

    it("does not trust a tip reply that arrives while hidden, then requests the branch's first walk when the graph shows", () => {
      tipRepliesWhileHidden(200);

      expect(revisionHistoryRequests()).toEqual([
        revisionHistoryRequested({
          branchId: "branch-1",
          onlyLocal: true,
          onlyRemote: false,
          length: DATED_FETCH_CAP,
          date: 100,
        }),
      ]);
    });

    it("marks a branch loaded without a walk on show when the tip that replied while hidden is older than the cutoff", () => {
      tipRepliesWhileHidden(50);

      expect(revisionHistoryRequests()).toHaveLength(0);
      expect(loadedDispatches()).toHaveLength(1);
    });

    it("still marks a branch loaded when its first load completes while visible", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const commandId = startBranchFetch(middleware, "branch-1");

      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, {})
      );
      drainBranchArrivals();
      void middleware(setGraphVisibility(true) as never);

      expect(loadedDispatches()).toHaveLength(1);
      expect(revisionHistoryRequests()).toHaveLength(0);
    });

    it("replays a deferred first load only once", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const commandId = startBranchFetch(middleware, "branch-1");

      hide();
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 2 })
      );
      drainBranchArrivals();
      void middleware(setGraphVisibility(true) as never);
      void middleware(setGraphVisibility(true) as never);

      expect(revisionHistoryRequests()).toHaveLength(1);
    });

    it("does not seed the cutoff when the current branch completes hidden, then replays it as current on show", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      void middleware(branchListRequested() as never);
      dispatchMock.mockImplementation((action: { type: string }) => {
        if (action.type === "revisions/revisionHistoryRequested") {
          void middleware(action as never);
        }
      });

      const revisionHistorySends = () =>
        ipcProvider.sendCalls.filter(
          (c) => c.commandName === (LoreCommands.REVISION_HISTORY as string)
        );
      const completeWithEntry = (commandId: string) => {
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.REVISION_HISTORY_ENTRY, {
            revision: "rev-1",
            revisionNumber: 1,
            parent: ["", ""],
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.METADATA, {
            key: "timestamp",
            value: { data: "1700000000" },
          })
        );
        ipcProvider.triggerCallback(
          createLorePayload(commandId, LoreEventTag.COMPLETE, {})
        );
      };
      const cutoffDispatches = () =>
        dispatchMock.mock.calls.filter(
          ([action]) =>
            (action as UnknownAction).type ===
            "revisionsSlice/setCurrentCutoffDate"
        );

      ipcProvider.triggerCallback(
        createLorePayload("cmd-list", LoreEventTag.BRANCH_LIST_ENTRY, {
          location: LoreBranchLocation.LOCAL,
          id: "branch-current",
          name: "current",
          category: "default",
          latest: "abc123",
          stack: [],
          creator: "user-1",
          created: 1700000000,
          isCurrent: true,
        })
      );
      expect(revisionHistorySends()).toHaveLength(1);

      hide();
      completeWithEntry(revisionHistorySends()[0].commandId);

      expect(cutoffDispatches()).toHaveLength(0);
      expect(loadedDispatches()).toHaveLength(0);

      void middleware(setGraphVisibility(true) as never);

      expect(revisionHistorySends()).toHaveLength(2);

      mockedState = createMockState();
      completeWithEntry(revisionHistorySends()[1].commandId);

      expect(cutoffDispatches()).toHaveLength(1);
      expect(cutoffDispatches()[0][0]).toEqual(
        expect.objectContaining({ payload: 1700000000 })
      );
    });

    it("drops deferred first loads when the branch list reloads", () => {
      const middleware = createIPCMiddleware(ipcProvider)(storeMock)(nextMock);
      const commandId = startBranchFetch(middleware, "branch-1");

      hide();
      ipcProvider.triggerCallback(
        createLorePayload(commandId, LoreEventTag.COMPLETE, { status: 2 })
      );
      drainBranchArrivals();
      void middleware(branchListRequested() as never);
      void middleware(setGraphVisibility(true) as never);

      expect(revisionHistoryRequests()).toHaveLength(0);
    });
  });
});

describe("local-only list mode", () => {
  let storeMock: Pick<Store, "dispatch" | "getState">;
  let dispatchMock: ReturnType<typeof vi.fn>;
  let ipcProvider: ReturnType<typeof createMockIpcProvider>;
  let mockedState: ReturnType<typeof createMockState>;

  const localEntry = {
    location: LoreBranchLocation.LOCAL,
    id: "branch-1",
    name: "branch-1",
    category: "default",
    latest: "rev-1",
    stack: [],
    creator: "user-1",
    created: 1700000000,
    isCurrent: false,
  };

  beforeEach(() => {
    vi.resetAllMocks();
    dispatchMock = vi.fn();
    mockedState = createMockState();
    storeMock = { dispatch: dispatchMock, getState: () => mockedState };
    ipcProvider = createMockIpcProvider();
    const resetMiddleware = createIPCMiddleware(ipcProvider)(storeMock)(
      vi.fn()
    );
    void resetMiddleware(branchListRequested());
    ipcProvider.sendCalls.length = 0;
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  const setLocalOnly = () => {
    mockedState.revisionsSlice = {
      ...(mockedState.revisionsSlice as Record<string, unknown>),
      remoteListExpected: false,
      branchListEndedLocations: { local: false, remote: false },
    };
  };

  it("sends one local BRANCH_LIST when remote branches are disabled and explicit local and remote lists otherwise", () => {
    const middleware = createIPCMiddleware(ipcProvider)(storeMock)(vi.fn());

    void middleware(branchListRequested({ remoteBranchesEnabled: false }));
    void middleware(branchListRequested({ remoteBranchesEnabled: true }));
    void middleware(branchListRequested());

    expect(ipcProvider.sendCalls.map((c) => c.args)).toEqual([
      { Local: true },
      { Local: true },
      { Remote: true },
      { Local: true },
      { Remote: true },
    ]);
  });

  it("drops REMOTE list events with one warning and treats LOCAL END as the last end", () => {
    setLocalOnly();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    createIPCMiddleware(ipcProvider)(storeMock)(vi.fn());

    ipcProvider.triggerCallback(
      createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_ENTRY, {
        ...localEntry,
        location: LoreBranchLocation.REMOTE,
      })
    );
    ipcProvider.triggerCallback(
      createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.REMOTE,
        count: 1,
      })
    );
    expect(dispatchMock).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);

    ipcProvider.triggerCallback(
      createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_ENTRY, localEntry)
    );
    ipcProvider.triggerCallback(
      createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.LOCAL,
        count: 1,
      })
    );

    const types = dispatchMock.mock.calls.map(([a]) => a.type);
    expect(types).toContain("branchesSlice/loreBranchListEntries");
    expect(types).toContain(loreBranchListEnd.type);
    expect(types).not.toContain(remoteArchiveDetectionStarted.type);
    expect(types).not.toContain(branchInfoRequested.type);
  });

  it("keeps both-lists mode waiting for the REMOTE END", () => {
    createIPCMiddleware(ipcProvider)(storeMock)(vi.fn());
    mockedState.branchesSlice = {
      ...(mockedState.branchesSlice as Record<string, unknown>),
      list: { local: [localEntry], remote: [] },
    };

    ipcProvider.triggerCallback(
      createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.LOCAL,
        count: 1,
      })
    );
    let types = dispatchMock.mock.calls.map(([a]) => a.type);
    expect(types).not.toContain(remoteArchiveDetectionStarted.type);

    ipcProvider.triggerCallback(
      createLorePayload("cmd-1", LoreEventTag.BRANCH_LIST_END, {
        location: LoreBranchLocation.REMOTE,
        count: 0,
      })
    );
    types = dispatchMock.mock.calls.map(([a]) => a.type);
    expect(types).toContain(remoteArchiveDetectionStarted.type);
  });
});
