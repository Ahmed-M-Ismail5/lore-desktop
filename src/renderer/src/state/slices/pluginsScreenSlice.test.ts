// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { beforeEach, describe, expect, it } from "vitest";

import pluginsScreenReducer, {
  closeInstallModal,
  closePluginsScreen,
  dismissMutationError,
  initialStateValue,
  installProgress,
  openInstallModal,
  openPluginsScreen,
  REFUSED_INSTALL_KEY,
  removeStagedInstall,
  setInstallError,
  setInstallRunning,
  setPluginRecords,
  setSelectedPlugin,
  stageInstallFiles,
  toggleHideDisabled,
  type IPluginsScreenInstallState,
  type IPluginsScreenState,
  type IStagedInstall,
} from "./pluginsScreenSlice";
import { sliceTester } from "../../utils/sliceTester";
import {
  disablePlugin,
  enablePlugin,
  installPlugin,
  linkDevPlugin,
  loadPlugins,
  revealPlugin,
  uninstallPlugin,
  unlinkDevPlugin,
} from "../actions/pluginsManagement";

import type { Tester } from "../../utils/sliceTester";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

function makeRecord(id: string, overrides: Partial<PluginRecord> = {}) {
  return {
    id,
    version: "1.0.0",
    source: "user",
    userDisabled: false,
    phase: null,
    hasReadme: false,
    needsRestart: false,
    ...overrides,
  } as PluginRecord;
}

const ALPHA = makeRecord("alpha");
const BETA = makeRecord("beta");

// RTK's rejected-action shape, built from the real creators so a renamed thunk
// breaks these tests rather than silently skipping the matcher.
function rejectedAction(
  type: string,
  message: string,
  payload?: string,
  arg?: unknown
) {
  return {
    type,
    meta: {
      requestId: "req",
      arg,
      aborted: false,
      condition: false,
      rejectedWithValue: payload !== undefined,
    },
    error: payload !== undefined ? { message: "Rejected" } : { message },
    payload,
  };
}

// loadPlugins is the only thunk that rejects with meta: rejectWithValue
// carries the generation its request was made under.
function rejectedLoadAction(payload: string, generation: number) {
  const action = rejectedAction(loadPlugins.rejected.type, "ignored", payload);
  return { ...action, meta: { ...action.meta, generation } };
}

function fulfilledAction(type: string, payload: unknown, arg?: unknown) {
  return {
    type,
    meta: { requestId: "req", arg, requestStatus: "fulfilled" },
    payload,
  };
}

function pendingAction(type: string, arg?: unknown) {
  return {
    type,
    meta: { requestId: "req", arg, requestStatus: "pending" },
    payload: undefined,
  };
}

const INSTALL_ARG = {
  zipPath: "/tmp/beta.zip",
  origin: "picker",
  installId: "i1",
};

function makeStaged(
  installId: string,
  overrides: Partial<IStagedInstall> = {}
): IStagedInstall {
  return {
    installId,
    path: `/tmp/${installId}.zip`,
    fileName: `${installId}.zip`,
    size: 1024,
    origin: "drop",
    status: "staged",
    ...overrides,
  };
}

function withInstall(
  install: Partial<IPluginsScreenInstallState>
): IPluginsScreenState {
  return {
    ...initialStateValue,
    install: { ...initialStateValue.install, open: true, ...install },
  };
}

describe("pluginsScreenSlice", () => {
  let tester: Tester<IPluginsScreenState>;

  beforeEach(() => {
    tester = sliceTester(pluginsScreenReducer);
  });

  it("opens the screen", () => {
    tester(initialStateValue, openPluginsScreen(), {
      ...initialStateValue,
      open: true,
    });
  });

  it("closing resets install state and recent installs but keeps selection and records", () => {
    const state: IPluginsScreenState = {
      ...initialStateValue,
      open: true,
      selectedId: "alpha",
      hideDisabled: true,
      records: [ALPHA],
      listStatus: "loaded",
      recentlyInstalledIds: ["alpha"],
      install: {
        open: true,
        items: [makeStaged("i1")],
        running: false,
        error: "boom",
      },
    };

    tester(state, closePluginsScreen(), {
      ...state,
      open: false,
      recentlyInstalledIds: [],
      install: initialStateValue.install,
    });
  });

  it("ignores closing the screen while the install queue is running, then allows it", () => {
    const running: IPluginsScreenState = {
      ...initialStateValue,
      open: true,
      install: {
        open: true,
        items: [makeStaged("i1", { status: "installing" })],
        running: true,
        error: null,
      },
    };
    tester(running, closePluginsScreen(), running);

    const settled = pluginsScreenReducer(running, setInstallRunning(false));
    tester(settled, closePluginsScreen(), {
      ...initialStateValue,
      open: false,
    });
  });

  it("sets the selected plugin", () => {
    tester(initialStateValue, setSelectedPlugin("alpha"), {
      ...initialStateValue,
      selectedId: "alpha",
    });
  });

  it("clears the selected plugin", () => {
    tester(
      { ...initialStateValue, selectedId: "alpha" },
      setSelectedPlugin(null),
      initialStateValue
    );
  });

  it("toggles hideDisabled", () => {
    tester(initialStateValue, toggleHideDisabled(), {
      ...initialStateValue,
      hideDisabled: true,
    });
    tester(
      { ...initialStateValue, hideDisabled: true },
      toggleHideDisabled(),
      initialStateValue
    );
  });

  it("opens the install modal clean", () => {
    tester(
      {
        ...initialStateValue,
        install: {
          open: false,
          items: [makeStaged("i1", { status: "failed" })],
          running: false,
          error: "boom",
        },
      },
      openInstallModal(),
      withInstall({})
    );
  });

  it("closes the install modal and drops its items when nothing is running", () => {
    tester(
      withInstall({ items: [makeStaged("i1")], error: "boom" }),
      closeInstallModal(),
      initialStateValue
    );
  });

  it("refuses to close the install modal while the queue is running", () => {
    const state = withInstall({ items: [makeStaged("i1")], running: true });
    tester(state, closeInstallModal(), state);
  });

  it("applies a snapshot and clears a selection that vanished", () => {
    tester(
      {
        ...initialStateValue,
        selectedId: "alpha",
        records: [ALPHA, BETA],
        listStatus: "error",
        listError: "stale",
      },
      setPluginRecords([BETA]),
      {
        ...initialStateValue,
        selectedId: null,
        records: [BETA],
        listStatus: "loaded",
        listError: null,
        snapshotGeneration: 1,
      }
    );
  });

  it("keeps a selection that survives the snapshot", () => {
    tester(
      { ...initialStateValue, selectedId: "beta", records: [ALPHA, BETA] },
      setPluginRecords([BETA]),
      {
        ...initialStateValue,
        selectedId: "beta",
        records: [BETA],
        listStatus: "loaded",
        snapshotGeneration: 1,
      }
    );
  });

  it("marks the list loading while loadPlugins is pending", () => {
    tester(initialStateValue, pendingAction(loadPlugins.pending.type), {
      ...initialStateValue,
      listStatus: "loading",
    });
  });

  it("stores the list when loadPlugins fulfils for the current generation", () => {
    tester(
      { ...initialStateValue, listStatus: "loading", snapshotGeneration: 3 },
      fulfilledAction(loadPlugins.fulfilled.type, {
        records: [ALPHA, BETA],
        generation: 3,
      }),
      {
        ...initialStateValue,
        records: [ALPHA, BETA],
        listStatus: "loaded",
        snapshotGeneration: 3,
      }
    );
  });

  // "loading" here belongs to a second request, started after the broadcast
  // and still in flight: the superseded response must not end its load.
  it("drops a list that resolved after a newer broadcast, touching nothing", () => {
    const racing: IPluginsScreenState = {
      ...initialStateValue,
      listStatus: "loading",
      records: [BETA],
      snapshotGeneration: 4,
    };

    tester(
      racing,
      fulfilledAction(loadPlugins.fulfilled.type, {
        records: [ALPHA, BETA],
        generation: 3,
      }),
      racing
    );
  });

  it("stores a picker failure as the install error", () => {
    tester(
      withInstall({}),
      setInstallError("dialog unavailable"),
      withInstall({
        error: "dialog unavailable",
      })
    );
  });

  // Neither of the next two carries a generation: a thunk that threw or was
  // aborted rejects without custom meta, and that is treated as current so a
  // real failure always reaches the user.
  it("prefers the bare rejectWithValue message when loadPlugins rejects", () => {
    tester(
      { ...initialStateValue, listStatus: "loading" },
      rejectedAction(loadPlugins.rejected.type, "ignored", "no handler"),
      {
        ...initialStateValue,
        listStatus: "error",
        listError: "no handler",
      }
    );
  });

  it("falls back to error.message when loadPlugins rejects without a value", () => {
    tester(
      { ...initialStateValue, listStatus: "loading" },
      rejectedAction(loadPlugins.rejected.type, "thrown"),
      {
        ...initialStateValue,
        listStatus: "error",
        listError: "thrown",
      }
    );
  });

  it("shows the error when loadPlugins rejects for the current generation", () => {
    tester(
      {
        ...initialStateValue,
        listStatus: "loading",
        snapshotGeneration: 4,
      },
      rejectedLoadAction("no handler", 4),
      {
        ...initialStateValue,
        listStatus: "error",
        listError: "no handler",
        snapshotGeneration: 4,
      }
    );
  });

  // Same race on the failure path: a second request is still loading, so the
  // stale rejection may not end its load any more than show its error.
  it("drops a stale rejection whole, leaving a newer request loading", () => {
    const racing: IPluginsScreenState = {
      ...initialStateValue,
      listStatus: "loading",
      records: [BETA],
      snapshotGeneration: 4,
    };

    tester(racing, rejectedLoadAction("no handler", 3), racing);
  });

  // The reported case: a broadcast lands mid-request and the request then
  // fails. Its error must not paint over the records the broadcast delivered.
  it("keeps a broadcast's records when the request it raced then rejects", () => {
    const afterBroadcast = pluginsScreenReducer(
      { ...initialStateValue, listStatus: "loading" },
      setPluginRecords([ALPHA, BETA])
    );
    expect(afterBroadcast.snapshotGeneration).toBe(1);

    tester(afterBroadcast, rejectedLoadAction("no handler", 0), {
      ...afterBroadcast,
      records: [ALPHA, BETA],
      listStatus: "loaded",
      listError: null,
    });
  });

  it("leaves records alone when uninstall was cancelled", () => {
    const state: IPluginsScreenState = {
      ...initialStateValue,
      selectedId: "alpha",
      records: [ALPHA, BETA],
      listStatus: "loaded",
    };

    tester(state, fulfilledAction(uninstallPlugin.fulfilled.type, null), state);
  });

  it("applies the refetched snapshot when uninstall confirmed", () => {
    tester(
      {
        ...initialStateValue,
        selectedId: "alpha",
        records: [ALPHA, BETA],
        listStatus: "loaded",
      },
      fulfilledAction(uninstallPlugin.fulfilled.type, {
        records: [BETA],
        generation: 0,
      }),
      {
        ...initialStateValue,
        selectedId: null,
        records: [BETA],
        listStatus: "loaded",
      }
    );
  });

  it("leaves records alone when the unlink confirmation was cancelled", () => {
    const linked = (): IPluginsScreenState => ({
      ...initialStateValue,
      selectedId: "alpha",
      records: [ALPHA, BETA],
      listStatus: "loaded",
    });

    tester(
      linked(),
      fulfilledAction(unlinkDevPlugin.fulfilled.type, null, "alpha"),
      linked()
    );
  });

  it("drops the selection when the unlinked plugin left the snapshot", () => {
    tester(
      {
        ...initialStateValue,
        selectedId: "alpha",
        records: [ALPHA, BETA],
        listStatus: "loaded",
      },
      fulfilledAction(
        unlinkDevPlugin.fulfilled.type,
        { records: [BETA], generation: 0 },
        "alpha"
      ),
      {
        ...initialStateValue,
        selectedId: null,
        records: [BETA],
        listStatus: "loaded",
      }
    );
  });

  it("applies the snapshot, pins and selects the linked id and closes the modal", () => {
    tester(
      {
        ...withInstall({ error: "boom" }),
        selectedId: "alpha",
        records: [ALPHA],
        listStatus: "loaded",
        recentlyInstalledIds: ["alpha"],
      },
      fulfilledAction(linkDevPlugin.fulfilled.type, {
        status: "linked",
        pluginId: "beta",
        records: [ALPHA, BETA],
        generation: 0,
      }),
      {
        ...initialStateValue,
        selectedId: "beta",
        records: [ALPHA, BETA],
        listStatus: "loaded",
        recentlyInstalledIds: ["beta", "alpha"],
      }
    );
  });

  it("keeps the modal open on a link while the install queue is running", () => {
    const next = pluginsScreenReducer(
      {
        ...withInstall({
          items: [makeStaged("i1", { status: "installing" })],
          running: true,
        }),
        records: [ALPHA],
        listStatus: "loaded",
      },
      fulfilledAction(linkDevPlugin.fulfilled.type, {
        status: "linked",
        pluginId: "beta",
        records: [ALPHA, BETA],
        generation: 0,
      })
    );

    expect(next.install.open).toBe(true);
    expect(next.install.running).toBe(true);
    expect(next.install.items).toHaveLength(1);
    expect(next.records).toEqual([ALPHA, BETA]);
    expect(next.recentlyInstalledIds).toEqual(["beta"]);
    expect(next.selectedId).toBe("beta");
  });

  it("changes nothing when the link folder dialog was dismissed", () => {
    tester(
      {
        ...withInstall({ error: "boom" }),
        selectedId: "alpha",
        records: [ALPHA],
        listStatus: "loaded",
        recentlyInstalledIds: ["alpha"],
      },
      fulfilledAction(linkDevPlugin.fulfilled.type, { status: "canceled" }),
      {
        ...withInstall({ error: "boom" }),
        selectedId: "alpha",
        records: [ALPHA],
        listStatus: "loaded",
        recentlyInstalledIds: ["alpha"],
      }
    );
  });

  it("shows a link failure inline and leaves the modal open", () => {
    tester(
      withInstall({}),
      rejectedAction(
        linkDevPlugin.rejected.type,
        "ignored",
        "already installed as user"
      ),
      withInstall({ error: "already installed as user" })
    );
    tester(
      withInstall({}),
      rejectedAction(linkDevPlugin.rejected.type, "thrown"),
      withInstall({ error: "thrown" })
    );
  });

  it("clears a previous link failure when the next attempt starts", () => {
    tester(
      withInstall({ error: "already installed as user" }),
      pendingAction(linkDevPlugin.pending.type),
      withInstall({})
    );
  });

  it("stages zips, refuses anything else and dedupes by path", () => {
    const existing = makeStaged("i0", { path: "/tmp/dup.zip" });
    const inputs = [
      {
        installId: "a",
        path: "/tmp/a.zip",
        fileName: "a.zip",
        size: 10,
        origin: "drop" as const,
      },
      {
        installId: "b",
        path: "/tmp/B.ZIP",
        fileName: "B.ZIP",
        size: 10,
        origin: "drop" as const,
      },
      {
        installId: "c",
        path: "/tmp/c.txt",
        fileName: "c.txt",
        size: 10,
        origin: "drop" as const,
      },
      {
        installId: "d",
        path: "",
        fileName: "d.zip",
        size: null,
        origin: "picker" as const,
      },
      {
        installId: "e",
        path: "/tmp/dup.zip",
        fileName: "dup.zip",
        size: 10,
        origin: "drop" as const,
      },
    ];

    tester(
      withInstall({ items: [existing], error: "old" }),
      stageInstallFiles(inputs),
      withInstall({
        items: [
          existing,
          { ...inputs[0], status: "staged" },
          { ...inputs[1], status: "staged" },
          { ...inputs[2], status: "refused", error: REFUSED_INSTALL_KEY },
          { ...inputs[3], status: "refused", error: REFUSED_INSTALL_KEY },
        ],
      })
    );
  });

  it("sends a picked zip to inspection and stages a dropped one directly", () => {
    const base = { size: 1, path: "", fileName: "" };
    const picked = {
      ...base,
      installId: "p",
      path: "/tmp/p.zip",
      fileName: "p.zip",
      origin: "picker" as const,
    };
    const dropped = {
      ...base,
      installId: "d",
      path: "/tmp/d.zip",
      fileName: "d.zip",
      origin: "drop" as const,
    };
    tester(
      withInstall({ items: [] }),
      stageInstallFiles([picked, dropped]),
      withInstall({
        items: [
          { ...picked, status: "validating" },
          { ...dropped, status: "staged" },
        ],
      })
    );
  });

  it("ignores staging while the queue is running", () => {
    const state = withInstall({ running: true });
    tester(
      state,
      stageInstallFiles([
        {
          installId: "a",
          path: "/tmp/a.zip",
          fileName: "a.zip",
          size: 1,
          origin: "drop",
        },
      ]),
      state
    );
  });

  it("removes a staged, refused, failed or cancelled item but never a running one", () => {
    const removable: IStagedInstall["status"][] = [
      "staged",
      "refused",
      "failed",
      "cancelled",
      "installed",
    ];
    for (const status of removable) {
      tester(
        withInstall({
          items: [makeStaged("i1", { status }), makeStaged("i2")],
        }),
        removeStagedInstall("i1"),
        withInstall({ items: [makeStaged("i2")] })
      );
    }
    const running = withInstall({
      items: [makeStaged("i1", { status: "installing" })],
    });
    tester(running, removeStagedInstall("i1"), running);
  });

  it("ignores removal of an unknown install id", () => {
    const state = withInstall({ items: [makeStaged("i1")] });
    tester(state, removeStagedInstall("nope"), state);
  });

  it("tracks running", () => {
    tester(
      withInstall({}),
      setInstallRunning(true),
      withInstall({ running: true })
    );
  });

  it("ignores progress for an unknown install id", () => {
    const state = withInstall({
      items: [makeStaged("i1", { status: "installing" })],
    });
    tester(
      state,
      installProgress({ installId: "ghost", phase: "extracting", percent: 50 }),
      state
    );
  });

  it("applies phase and percent, never letting percent fall back", () => {
    const installing = makeStaged("i1", { status: "installing" });
    tester(
      withInstall({ items: [installing] }),
      installProgress({ installId: "i1", phase: "extracting", percent: 40 }),
      withInstall({
        items: [{ ...installing, phase: "extracting", percent: 40 }],
      })
    );
    tester(
      withInstall({
        items: [{ ...installing, phase: "extracting", percent: 40 }],
      }),
      installProgress({ installId: "i1", phase: "extracting", percent: 30 }),
      withInstall({
        items: [{ ...installing, phase: "extracting", percent: 40 }],
      })
    );
    tester(
      withInstall({
        items: [{ ...installing, phase: "extracting", percent: 40 }],
      }),
      installProgress({ installId: "i1", phase: "checking" }),
      withInstall({
        items: [{ ...installing, phase: "checking", percent: 40 }],
      })
    );
  });

  it("fails the item on a failed progress event and keeps installing on done", () => {
    const installing = makeStaged("i1", {
      status: "installing",
      phase: "installing",
    });
    tester(
      withInstall({ items: [installing] }),
      installProgress({ installId: "i1", phase: "failed", message: "corrupt" }),
      withInstall({
        items: [
          {
            ...installing,
            status: "failed",
            phase: "failed",
            error: "corrupt",
          },
        ],
      })
    );
    tester(
      withInstall({ items: [installing] }),
      installProgress({ installId: "i1", phase: "done" }),
      withInstall({ items: [{ ...installing, phase: "done" }] })
    );
  });

  it("marks the item installing and resets a previous attempt when installPlugin is pending", () => {
    tester(
      withInstall({
        items: [
          makeStaged("i1", {
            status: "failed",
            phase: "failed",
            percent: 60,
            error: "boom",
          }),
          makeStaged("i2"),
        ],
      }),
      pendingAction(installPlugin.pending.type, INSTALL_ARG),
      withInstall({
        items: [makeStaged("i1", { status: "installing" }), makeStaged("i2")],
      })
    );
  });

  it("completes the item, pins the new id and selects it on a successful install", () => {
    const state: IPluginsScreenState = {
      ...withInstall({
        items: [makeStaged("i1", { status: "installing" })],
        running: true,
      }),
      selectedId: "alpha",
      records: [ALPHA],
      listStatus: "loaded",
      recentlyInstalledIds: ["alpha"],
    };
    const next = pluginsScreenReducer(
      state,
      fulfilledAction(
        installPlugin.fulfilled.type,
        {
          status: "installed",
          records: [ALPHA, BETA],
          pluginId: "beta",
          generation: 0,
        },
        INSTALL_ARG
      )
    );

    expect(next.selectedId).toBe("beta");
    expect(next.records).toEqual([ALPHA, BETA]);
    expect(next.recentlyInstalledIds).toEqual(["beta", "alpha"]);
    expect(next.install.open).toBe(true);
    expect(next.install.items).toEqual([
      makeStaged("i1", { status: "installed", pluginId: "beta", percent: 100 }),
    ]);
  });

  it("still completes the item and pins the id when the install list is stale", () => {
    const state: IPluginsScreenState = {
      ...withInstall({ items: [makeStaged("i1", { status: "installing" })] }),
      records: [ALPHA, BETA],
      listStatus: "loaded",
      snapshotGeneration: 2,
    };
    const next = pluginsScreenReducer(
      state,
      fulfilledAction(
        installPlugin.fulfilled.type,
        {
          status: "installed",
          records: [ALPHA],
          pluginId: "beta",
          generation: 1,
        },
        INSTALL_ARG
      )
    );

    expect(next.records).toEqual([ALPHA, BETA]);
    expect(next.selectedId).toBe("beta");
    expect(next.recentlyInstalledIds).toEqual(["beta"]);
    expect(next.install.items[0].status).toBe("installed");
  });

  it("marks the item cancelled when main's confirmation was declined", () => {
    tester(
      withInstall({ items: [makeStaged("i1", { status: "installing" })] }),
      fulfilledAction(
        installPlugin.fulfilled.type,
        { status: "cancelled" },
        INSTALL_ARG
      ),
      withInstall({ items: [makeStaged("i1", { status: "cancelled" })] })
    );
  });

  it("fails the item with the bare message when install rejects", () => {
    tester(
      withInstall({ items: [makeStaged("i1", { status: "installing" })] }),
      rejectedAction(
        installPlugin.rejected.type,
        "ignored",
        "bad zip",
        INSTALL_ARG
      ),
      withInstall({
        items: [makeStaged("i1", { status: "failed", error: "bad zip" })],
      })
    );
  });

  it("touches no row when a lifecycle action names an unknown id, but still applies a real install", () => {
    const state: IPluginsScreenState = {
      ...withInstall({ items: [makeStaged("i1")] }),
      selectedId: "alpha",
      records: [ALPHA],
      listStatus: "loaded",
      recentlyInstalledIds: ["alpha"],
    };
    const unknown = { ...INSTALL_ARG, installId: "zz" };

    tester(state, pendingAction(installPlugin.pending.type, unknown), state);
    tester(
      state,
      fulfilledAction(
        installPlugin.fulfilled.type,
        { status: "cancelled" },
        unknown
      ),
      state
    );
    tester(
      state,
      rejectedAction(installPlugin.rejected.type, "ignored", "bad", unknown),
      state
    );
    // The plugin did land on disk, so the snapshot, pin and selection are
    // real even though no staged row claims the result.
    tester(
      state,
      fulfilledAction(
        installPlugin.fulfilled.type,
        {
          status: "installed",
          records: [ALPHA, BETA],
          pluginId: "beta",
          generation: 0,
        },
        unknown
      ),
      {
        ...state,
        selectedId: "beta",
        records: [ALPHA, BETA],
        recentlyInstalledIds: ["beta", "alpha"],
      }
    );
  });

  it("stores the plugin id and the bare message when a row mutation rejects", () => {
    const rejections = [
      { type: enablePlugin.rejected.type, id: "alpha" },
      { type: disablePlugin.rejected.type, id: "beta" },
      { type: uninstallPlugin.rejected.type, id: "alpha" },
      { type: unlinkDevPlugin.rejected.type, id: "devtool" },
      { type: revealPlugin.rejected.type, id: "core" },
    ];

    for (const { type, id } of rejections) {
      tester(
        initialStateValue,
        rejectedAction(type, "ignored", "not installed", id),
        {
          ...initialStateValue,
          mutationError: { pluginId: id, message: "not installed" },
        }
      );
    }
  });

  it("falls back to error.message, then to empty, when no value was rejected with", () => {
    tester(
      initialStateValue,
      rejectedAction(enablePlugin.rejected.type, "thrown", undefined, "alpha"),
      {
        ...initialStateValue,
        mutationError: { pluginId: "alpha", message: "thrown" },
      }
    );

    const withoutAnyMessage = {
      ...rejectedAction(
        enablePlugin.rejected.type,
        "thrown",
        undefined,
        "alpha"
      ),
      error: {},
    };

    tester(initialStateValue, withoutAnyMessage, {
      ...initialStateValue,
      mutationError: { pluginId: "alpha", message: "" },
    });
  });

  it("clears a mutation error on every successful mutation", () => {
    const failed = (): IPluginsScreenState => ({
      ...initialStateValue,
      records: [ALPHA, BETA],
      listStatus: "loaded",
      mutationError: { pluginId: "beta", message: "not installed" },
    });
    const listResult = { records: [ALPHA, BETA], generation: 0 };

    // One action per clearing matcher: dropping the clear from any of them
    // fails here rather than silently losing the behaviour.
    const clearing = [
      fulfilledAction(enablePlugin.fulfilled.type, listResult, "beta"),
      fulfilledAction(disablePlugin.fulfilled.type, listResult, "beta"),
      fulfilledAction(uninstallPlugin.fulfilled.type, listResult, "beta"),
      fulfilledAction(unlinkDevPlugin.fulfilled.type, listResult, "beta"),
      fulfilledAction(revealPlugin.fulfilled.type, undefined, "beta"),
    ];

    for (const action of clearing) {
      tester(failed(), action, { ...failed(), mutationError: null });
    }

    tester(
      failed(),
      fulfilledAction(linkDevPlugin.fulfilled.type, {
        status: "linked",
        pluginId: "beta",
        ...listResult,
      }),
      {
        ...failed(),
        mutationError: null,
        selectedId: "beta",
        recentlyInstalledIds: ["beta"],
      }
    );
  });

  it("clears a mutation error when a staged install completes", () => {
    const failed: IPluginsScreenState = {
      ...withInstall({ items: [makeStaged("i1", { status: "installing" })] }),
      records: [ALPHA],
      listStatus: "loaded",
      mutationError: { pluginId: "beta", message: "not installed" },
    };

    const next = pluginsScreenReducer(
      failed,
      fulfilledAction(
        installPlugin.fulfilled.type,
        {
          status: "installed",
          records: [ALPHA, BETA],
          pluginId: "beta",
          generation: 0,
        },
        INSTALL_ARG
      )
    );

    expect(next.mutationError).toBeNull();
    expect(next.install.items[0].status).toBe("installed");
  });

  it("keeps a mutation error through a cancellation and a background snapshot", () => {
    const failed: IPluginsScreenState = {
      ...initialStateValue,
      records: [ALPHA, BETA],
      listStatus: "loaded",
      mutationError: { pluginId: "beta", message: "not installed" },
    };

    tester(
      failed,
      fulfilledAction(uninstallPlugin.fulfilled.type, null, "beta"),
      failed
    );
    tester(
      failed,
      fulfilledAction(unlinkDevPlugin.fulfilled.type, null, "beta"),
      failed
    );
    // A snapshot the user did not ask for must not hide an unseen error.
    tester(failed, setPluginRecords([ALPHA]), {
      ...failed,
      records: [ALPHA],
      snapshotGeneration: 1,
    });
  });

  it("starts with no toggle in flight", () => {
    expect(initialStateValue.pendingToggleIds).toEqual([]);
  });

  it("marks a plugin's toggle pending once, however many times it is sent", () => {
    const pending = pluginsScreenReducer(
      initialStateValue,
      pendingAction(enablePlugin.pending.type, "alpha")
    );
    expect(pending.pendingToggleIds).toEqual(["alpha"]);

    tester(pending, pendingAction(enablePlugin.pending.type, "alpha"), pending);
  });

  // Disable shares markTogglePending with enable, but the matcher is its own:
  // dropping it would leave a disable in flight with both controls live.
  it("marks a plugin's toggle pending when disable is sent", () => {
    tester(
      initialStateValue,
      pendingAction(disablePlugin.pending.type, "alpha"),
      { ...initialStateValue, pendingToggleIds: ["alpha"] }
    );
  });

  it("clears the pending toggle when enable fulfils, with the snapshot", () => {
    tester(
      {
        ...initialStateValue,
        pendingToggleIds: ["alpha", "beta"],
        mutationError: { pluginId: "alpha", message: "not installed" },
      },
      fulfilledAction(
        enablePlugin.fulfilled.type,
        { records: [ALPHA, BETA], generation: 0 },
        "alpha"
      ),
      {
        ...initialStateValue,
        pendingToggleIds: ["beta"],
        records: [ALPHA, BETA],
        listStatus: "loaded",
      }
    );
  });

  it("clears the pending toggle when disable fulfils, with the snapshot", () => {
    tester(
      {
        ...initialStateValue,
        pendingToggleIds: ["alpha", "beta"],
        mutationError: { pluginId: "beta", message: "not installed" },
      },
      fulfilledAction(
        disablePlugin.fulfilled.type,
        { records: [ALPHA, BETA], generation: 0 },
        "beta"
      ),
      {
        ...initialStateValue,
        pendingToggleIds: ["alpha"],
        records: [ALPHA, BETA],
        listStatus: "loaded",
      }
    );
  });

  it("clears the pending toggle when disable rejects, and shows the failure", () => {
    tester(
      { ...initialStateValue, pendingToggleIds: ["beta"] },
      rejectedAction(
        disablePlugin.rejected.type,
        "ignored",
        "not installed",
        "beta"
      ),
      {
        ...initialStateValue,
        mutationError: { pluginId: "beta", message: "not installed" },
      }
    );
  });

  // Completes the matrix: both thunks are now pinned on all three of pending,
  // fulfilled and rejected, and both settled paths are shown releasing only
  // the id they name.
  it("clears the pending toggle when enable rejects, and shows the failure", () => {
    tester(
      { ...initialStateValue, pendingToggleIds: ["alpha", "beta"] },
      rejectedAction(
        enablePlugin.rejected.type,
        "ignored",
        "not installed",
        "alpha"
      ),
      {
        ...initialStateValue,
        pendingToggleIds: ["beta"],
        mutationError: { pluginId: "alpha", message: "not installed" },
      }
    );
  });

  it("dismisses a mutation error", () => {
    tester(
      {
        ...initialStateValue,
        mutationError: { pluginId: "beta", message: "not installed" },
      },
      dismissMutationError(),
      initialStateValue
    );
  });

  it("clears a mutation error when the screen opens or closes, but not while installs run", () => {
    const failed: IPluginsScreenState = {
      ...initialStateValue,
      open: true,
      mutationError: { pluginId: "beta", message: "not installed" },
    };

    tester(failed, closePluginsScreen(), { ...initialStateValue, open: false });
    tester({ ...failed, open: false }, openPluginsScreen(), {
      ...initialStateValue,
      open: true,
    });

    const running: IPluginsScreenState = {
      ...failed,
      install: { ...initialStateValue.install, open: true, running: true },
    };
    tester(running, closePluginsScreen(), running);
  });
});
