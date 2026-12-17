// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { configureStore } from "@reduxjs/toolkit";
import i18n from "@renderer/utils/i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  confirmationDialog,
  ConfirmationDialogResponse,
} from "./confirmationDialog";
import {
  disablePlugin,
  enablePlugin,
  installPlugin,
  inspectStagedPlugin,
  installStagedFiles,
  linkDevPlugin,
  loadPlugins,
  revealPlugin,
  stageAndInspectFiles,
  toBareErrorMessage,
  uninstallPlugin,
  unlinkDevPlugin,
} from "./pluginsManagement";
import pluginsScreenReducer, {
  closeInstallModal,
  closePluginsScreen,
  initialStateValue,
  removeStagedInstall,
  setInstallRunning,
} from "../slices/pluginsScreenSlice";

import type * as ConfirmationDialogModule from "./confirmationDialog";
import type { IStagedInstall } from "../slices/pluginsScreenSlice";
import type { RootState } from "../store";
import type { UnknownAction } from "@reduxjs/toolkit";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

vi.mock("@renderer/utils/i18n", () => ({
  default: { t: vi.fn((k: string) => k) },
}));

vi.mock("./confirmationDialog", async (importOriginal) => {
  const actual = await importOriginal<typeof ConfirmationDialogModule>();
  return {
    ...actual,
    confirmationDialog: vi.fn(() => ({ __kind: "confirm" })),
  };
});

function makeRecord(id: string): PluginRecord {
  return {
    id,
    version: "1.0.0",
    source: "user",
    userDisabled: false,
    phase: null,
    hasReadme: false,
    needsRestart: false,
  };
}

const ALPHA = makeRecord("alpha");
const BETA = makeRecord("beta");

// Only the confirm action needs an unwrappable result; the thunk's own
// lifecycle actions pass straight through.
function makeDispatch(response: ConfirmationDialogResponse) {
  return vi.fn((action: { __kind?: string }) => {
    if (action?.__kind === "confirm") {
      return { unwrap: () => Promise.resolve({ response }) };
    }
    return action;
  });
}

const GENERATION = 7;

function makeGetState(records: PluginRecord[]) {
  return vi.fn(
    () =>
      ({
        pluginsScreen: { records, snapshotGeneration: GENERATION },
      }) as unknown as RootState
  );
}

let api: {
  pluginMgmtList: ReturnType<typeof vi.fn>;
  pluginMgmtEnable: ReturnType<typeof vi.fn>;
  pluginMgmtDisable: ReturnType<typeof vi.fn>;
  pluginMgmtUninstall: ReturnType<typeof vi.fn>;
  pluginMgmtInstall: ReturnType<typeof vi.fn>;
  pluginMgmtInspect: ReturnType<typeof vi.fn>;
  pluginMgmtReveal: ReturnType<typeof vi.fn>;
  pluginMgmtLinkDev: ReturnType<typeof vi.fn>;
  pluginMgmtUnlinkDev: ReturnType<typeof vi.fn>;
};

const INSTALL_ARG = {
  zipPath: "/tmp/beta.zip",
  origin: "picker" as const,
  installId: "i1",
};
let originalApi: typeof window.api;

beforeEach(() => {
  vi.clearAllMocks();
  api = {
    pluginMgmtList: vi.fn(() => Promise.resolve([ALPHA])),
    pluginMgmtEnable: vi.fn(() => Promise.resolve()),
    pluginMgmtDisable: vi.fn(() => Promise.resolve()),
    pluginMgmtUninstall: vi.fn(() => Promise.resolve()),
    pluginMgmtInstall: vi.fn(() =>
      Promise.resolve({ status: "installed", pluginId: "beta" })
    ),
    pluginMgmtInspect: vi.fn(() =>
      Promise.resolve({ status: "valid", pluginId: "beta", version: "1.0.0" })
    ),
    pluginMgmtReveal: vi.fn(() => Promise.resolve()),
    pluginMgmtLinkDev: vi.fn(() =>
      Promise.resolve({ status: "linked", pluginId: "beta" })
    ),
    pluginMgmtUnlinkDev: vi.fn(() => Promise.resolve()),
  };
  originalApi = window.api;
  window.api = api as unknown as typeof window.api;
});

afterEach(() => {
  window.api = originalApi;
});

describe("loadPlugins", () => {
  it("fulfils with the list from main", async () => {
    api.pluginMgmtList.mockResolvedValue([ALPHA, BETA]);

    const result = await loadPlugins()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    if (!loadPlugins.fulfilled.match(result)) {
      throw new Error("expected loadPlugins to fulfil");
    }
    expect(result.payload).toEqual({
      records: [ALPHA, BETA],
      generation: GENERATION,
    });
  });

  it("rejects with the bare message when the IPC call fails", async () => {
    api.pluginMgmtList.mockRejectedValue(
      new Error(
        "Error invoking remote method 'plugin-mgmt:list': Error: No handler registered"
      )
    );

    const result = await loadPlugins()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    if (!loadPlugins.rejected.match(result)) {
      throw new Error("expected loadPlugins to reject");
    }
    expect(result.payload).toBe("No handler registered");
  });

  it("carries the request generation on the rejection", async () => {
    api.pluginMgmtList.mockRejectedValue(new Error("no handler"));

    const result = await loadPlugins()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    if (!loadPlugins.rejected.match(result)) {
      throw new Error("expected loadPlugins to reject");
    }
    // The slice drops a failure older than the latest broadcast, so it needs
    // the generation the request was made under rather than the current one.
    expect(result.meta.generation).toBe(GENERATION);
  });

  it("passes an unwrapped message through unchanged", async () => {
    api.pluginMgmtList.mockRejectedValue(new Error("plain failure"));

    const result = await loadPlugins()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    if (!loadPlugins.rejected.match(result)) {
      throw new Error("expected loadPlugins to reject");
    }
    expect(result.payload).toBe("plain failure");
  });
});

describe("toBareErrorMessage", () => {
  it("strips Electron's invoke wrapper, with or without the Error: prefix", () => {
    expect(
      toBareErrorMessage(
        new Error(
          "Error invoking remote method 'plugin-mgmt:install': Error: bad zip"
        )
      )
    ).toBe("bad zip");
    expect(
      toBareErrorMessage(
        new Error("Error invoking remote method 'dialog:openFile': cancelled")
      )
    ).toBe("cancelled");
  });

  it("strips nested wrappers and never returns a blank message", () => {
    expect(
      toBareErrorMessage(
        new Error(
          "Error invoking remote method 'a': Error: Error invoking remote method 'b': Error: deep"
        )
      )
    ).toBe("deep");
    expect(toBareErrorMessage(new Error(""))).toBe("Error");
    expect(
      toBareErrorMessage(
        new Error("Error invoking remote method 'plugin-mgmt:list': Error: ")
      )
    ).toBe("Error");
  });

  it("leaves other messages and non-Error values alone", () => {
    expect(toBareErrorMessage(new Error("bad zip"))).toBe("bad zip");
    expect(toBareErrorMessage("stringy")).toBe("stringy");
  });
});

describe("enablePlugin / disablePlugin", () => {
  it("enables then refetches the list", async () => {
    api.pluginMgmtList.mockResolvedValue([ALPHA, BETA]);

    const result = await enablePlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    expect(api.pluginMgmtEnable).toHaveBeenCalledWith("alpha");
    if (!enablePlugin.fulfilled.match(result)) {
      throw new Error("expected enablePlugin to fulfil");
    }
    expect(result.payload).toEqual({
      records: [ALPHA, BETA],
      generation: GENERATION,
    });
  });

  it("disables then refetches the list", async () => {
    const result = await disablePlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    expect(api.pluginMgmtDisable).toHaveBeenCalledWith("alpha");
    if (!disablePlugin.fulfilled.match(result)) {
      throw new Error("expected disablePlugin to fulfil");
    }
    expect(result.payload).toEqual({
      records: [ALPHA],
      generation: GENERATION,
    });
  });
});

describe("enablePlugin / disablePlugin rejections", () => {
  it.each([
    ["enablePlugin", enablePlugin, "pluginMgmtEnable"] as const,
    ["disablePlugin", disablePlugin, "pluginMgmtDisable"] as const,
  ])(
    "%s rejects with the bare message and skips the refetch",
    async (_, thunk, method) => {
      api[method].mockRejectedValue(
        new Error("Error invoking remote method 'x': Error: not installed")
      );

      const result = await thunk("alpha")(
        makeDispatch(ConfirmationDialogResponse.CONFIRM),
        makeGetState([ALPHA]),
        undefined
      );

      if (!thunk.rejected.match(result)) {
        throw new Error("expected the thunk to reject");
      }
      expect(result.payload).toBe("not installed");
      expect(api.pluginMgmtList).not.toHaveBeenCalled();
    }
  );
});

describe("uninstallPlugin", () => {
  it("does nothing when the confirmation is cancelled", async () => {
    const result = await uninstallPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CANCEL),
      makeGetState([ALPHA]),
      undefined
    );

    expect(api.pluginMgmtUninstall).not.toHaveBeenCalled();
    if (!uninstallPlugin.fulfilled.match(result)) {
      throw new Error("expected uninstallPlugin to fulfil");
    }
    expect(result.payload).toBeNull();
  });

  it("uninstalls and refetches once confirmed", async () => {
    api.pluginMgmtList.mockResolvedValue([BETA]);

    const result = await uninstallPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA, BETA]),
      undefined
    );

    expect(api.pluginMgmtUninstall).toHaveBeenCalledWith("alpha");
    if (!uninstallPlugin.fulfilled.match(result)) {
      throw new Error("expected uninstallPlugin to fulfil");
    }
    expect(result.payload).toEqual({
      records: [BETA],
      generation: GENERATION,
    });
  });

  it("rejects with the bare message when the uninstall fails after confirm", async () => {
    api.pluginMgmtUninstall.mockRejectedValue(
      new Error("Error invoking remote method 'x': Error: locked")
    );

    const result = await uninstallPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    if (!uninstallPlugin.rejected.match(result)) {
      throw new Error("expected uninstallPlugin to reject");
    }
    expect(result.payload).toBe("locked");
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
  });

  it("asks with a critical confirm button", async () => {
    await uninstallPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CANCEL),
      makeGetState([ALPHA]),
      undefined
    );

    expect(confirmationDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "plugins.uninstall.title",
        confirmButtonText: "plugins.uninstall.confirm",
        confirmButtonVariant: "critical",
      })
    );
  });
});

describe("installPlugin", () => {
  it("installs in one phase and reports the installed id", async () => {
    api.pluginMgmtList.mockResolvedValue([ALPHA, BETA]);

    const dispatch = makeDispatch(ConfirmationDialogResponse.CONFIRM);
    const result = await installPlugin(INSTALL_ARG)(
      dispatch,
      makeGetState([ALPHA]),
      undefined
    );

    expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1);
    expect(api.pluginMgmtInstall).toHaveBeenCalledWith(INSTALL_ARG);
    expect(confirmationDialog).not.toHaveBeenCalled();
    if (!installPlugin.fulfilled.match(result)) {
      throw new Error("expected installPlugin to fulfil");
    }
    expect(result.payload).toEqual({
      status: "installed",
      records: [ALPHA, BETA],
      pluginId: "beta",
      generation: GENERATION,
    });
  });

  // Main asks in its own dialog; a decline comes back as "declined".
  it("reports cancelled when main's confirmation is declined", async () => {
    api.pluginMgmtInstall.mockResolvedValue({
      status: "declined",
      pluginId: "alpha",
    });

    const dispatch = makeDispatch(ConfirmationDialogResponse.CONFIRM);
    const result = await installPlugin(INSTALL_ARG)(
      dispatch,
      makeGetState([ALPHA]),
      undefined
    );

    expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1);
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
    expect(confirmationDialog).not.toHaveBeenCalled();
    if (!installPlugin.fulfilled.match(result)) {
      throw new Error("expected installPlugin to fulfil");
    }
    expect(result.payload).toEqual({ status: "cancelled" });
  });

  it("rejects when the install IPC call fails", async () => {
    api.pluginMgmtInstall.mockRejectedValue(new Error("bad zip"));

    const result = await installPlugin(INSTALL_ARG)(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([]),
      undefined
    );

    if (!installPlugin.rejected.match(result)) {
      throw new Error("expected installPlugin to reject");
    }
    expect(result.payload).toBe("bad zip");
  });
});

describe("installStagedFiles", () => {
  function makeStaged(
    installId: string,
    status: IStagedInstall["status"] = "staged"
  ): IStagedInstall {
    return {
      installId,
      path: `/tmp/${installId}.zip`,
      fileName: `${installId}.zip`,
      size: 1,
      origin: "drop",
      status,
    };
  }

  // The real reducer owns the queue; only the IPC boundary and the
  // confirmation dialog (mocked at module scope) are faked. Thunks are run
  // with this dispatch so their nested dispatches also land in the store.
  function makeQueue(items: IStagedInstall[]) {
    const store = configureStore({
      reducer: { pluginsScreen: pluginsScreenReducer },
      preloadedState: {
        pluginsScreen: {
          ...initialStateValue,
          open: true,
          install: { open: true, items, running: false, error: null },
        },
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }),
    });
    const log: string[] = [];
    const dispatch = (action: unknown): unknown => {
      if (typeof action === "function") {
        return (action as (d: unknown, g: unknown, e: unknown) => unknown)(
          dispatch,
          store.getState,
          undefined
        );
      }
      if ((action as { __kind?: string }).__kind === "confirm") {
        return {
          unwrap: () =>
            Promise.resolve({ response: ConfirmationDialogResponse.CANCEL }),
        };
      }
      if (installPlugin.pending.match(action)) {
        log.push(`install:${action.meta.arg.installId}`);
      } else if (setInstallRunning.match(action)) {
        log.push(`running:${action.payload}`);
      } else if (closeInstallModal.match(action)) {
        log.push("close");
      }
      return store.dispatch(action as UnknownAction);
    };
    const install = () => store.getState().pluginsScreen.install;
    return { dispatch, getState: store.getState, log, install };
  }

  const run = (queue: ReturnType<typeof makeQueue>) =>
    installStagedFiles()(queue.dispatch as never, queue.getState, undefined);

  it("installs staged files one after another, in order, and closes when all succeed", async () => {
    let resolveFirst: (v: {
      status: string;
      pluginId: string;
    }) => void = () => {};
    api.pluginMgmtInstall
      .mockImplementationOnce(
        () =>
          new Promise<{ status: string; pluginId: string }>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ status: "installed", pluginId: "b" });
    const queue = makeQueue([makeStaged("a"), makeStaged("b")]);

    const done = run(queue);
    await vi.waitFor(() =>
      expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1)
    );
    expect(api.pluginMgmtInstall).toHaveBeenCalledWith({
      zipPath: "/tmp/a.zip",
      origin: "drop",
      installId: "a",
    });
    expect(queue.install().running).toBe(true);
    expect(queue.install().items.map((i) => i.status)).toEqual([
      "installing",
      "staged",
    ]);

    resolveFirst({ status: "installed", pluginId: "a" });
    await done;

    expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(2);
    expect(api.pluginMgmtInstall).toHaveBeenLastCalledWith({
      zipPath: "/tmp/b.zip",
      origin: "drop",
      installId: "b",
    });
    expect(queue.log).toEqual([
      "running:true",
      "install:a",
      "install:b",
      "running:false",
      "close",
    ]);
    expect(queue.install().open).toBe(false);
    expect(queue.getState().pluginsScreen.selectedId).toBe("b");
    expect(queue.getState().pluginsScreen.recentlyInstalledIds).toEqual([
      "b",
      "a",
    ]);
  });

  it("keeps the screen open when it is closed mid-queue and still installs every file", async () => {
    let resolveFirst: (v: {
      status: string;
      pluginId: string;
    }) => void = () => {};
    api.pluginMgmtInstall
      .mockImplementationOnce(
        () =>
          new Promise<{ status: string; pluginId: string }>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockResolvedValueOnce({ status: "installed", pluginId: "b" })
      .mockResolvedValueOnce({ status: "installed", pluginId: "c" });
    const queue = makeQueue([
      makeStaged("a"),
      makeStaged("b"),
      makeStaged("c"),
    ]);

    const done = run(queue);
    await vi.waitFor(() =>
      expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1)
    );

    queue.dispatch(closePluginsScreen());
    expect(queue.getState().pluginsScreen.open).toBe(true);
    expect(queue.install().items).toHaveLength(3);

    resolveFirst({ status: "installed", pluginId: "a" });
    await done;

    expect(
      api.pluginMgmtInstall.mock.calls.map((call) => call[0].installId)
    ).toEqual(["a", "b", "c"]);
    // The modal only closes itself once every row is installed.
    expect(queue.install().open).toBe(false);
    expect(queue.getState().pluginsScreen.recentlyInstalledIds).toEqual([
      "c",
      "b",
      "a",
    ]);
    expect(queue.getState().pluginsScreen.open).toBe(true);

    queue.dispatch(closePluginsScreen());
    expect(queue.getState().pluginsScreen.open).toBe(false);
  });

  it("continues after a failure and leaves the modal open", async () => {
    api.pluginMgmtInstall
      .mockRejectedValueOnce(new Error("bad zip"))
      .mockResolvedValueOnce({ status: "installed", pluginId: "b" });
    const queue = makeQueue([makeStaged("a"), makeStaged("b")]);

    await run(queue);

    expect(queue.log).toEqual([
      "running:true",
      "install:a",
      "install:b",
      "running:false",
    ]);
    expect(queue.install().open).toBe(true);
    expect(queue.install().running).toBe(false);
    expect(queue.install().items).toMatchObject([
      { status: "failed", error: "bad zip" },
      { status: "installed", pluginId: "b", percent: 100 },
    ]);
  });

  it("leaves the modal open when main's confirmation is declined", async () => {
    api.pluginMgmtInstall.mockResolvedValueOnce({
      status: "declined",
      pluginId: "a",
    });
    const queue = makeQueue([makeStaged("a")]);

    await run(queue);

    expect(queue.install().items[0].status).toBe("cancelled");
    expect(queue.install().open).toBe(true);
    expect(queue.log).toEqual(["running:true", "install:a", "running:false"]);
  });

  it("skips refused and already-settled items and does not close over them", async () => {
    const queue = makeQueue([
      makeStaged("a"),
      makeStaged("b", "refused"),
      makeStaged("c", "cancelled"),
    ]);

    await run(queue);

    expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1);
    expect(queue.install().open).toBe(false);
  });

  it("closes when the attempted rows installed, ignoring invalid and cancelled ones", async () => {
    api.pluginMgmtInstall
      .mockResolvedValueOnce({ status: "installed", pluginId: "a" })
      .mockResolvedValueOnce({ status: "declined", pluginId: "b" });
    const queue = makeQueue([
      makeStaged("a"),
      makeStaged("b"),
      makeStaged("c", "invalid"),
      makeStaged("d", "refused"),
    ]);

    await run(queue);

    expect(queue.log).toContain("close");
    expect(queue.install().open).toBe(false);
  });

  it("stays open when an install failed even though others succeeded", async () => {
    api.pluginMgmtInstall
      .mockResolvedValueOnce({ status: "installed", pluginId: "a" })
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ status: "installed", pluginId: "c" });
    const queue = makeQueue([
      makeStaged("a"),
      makeStaged("b"),
      makeStaged("c"),
      makeStaged("d", "refused"),
    ]);

    await run(queue);

    expect(queue.log).not.toContain("close");
    expect(queue.install().open).toBe(true);
  });

  it("stays open while another row is still validating", async () => {
    api.pluginMgmtInstall.mockResolvedValueOnce({
      status: "installed",
      pluginId: "a",
    });
    const queue = makeQueue([makeStaged("a"), makeStaged("b", "validating")]);

    await run(queue);

    expect(queue.install().open).toBe(true);
  });

  it("leaves a row that became ready mid-batch for the next press", async () => {
    let resolveFirst: (v: {
      status: string;
      pluginId: string;
    }) => void = () => {};
    api.pluginMgmtInstall.mockImplementationOnce(
      () =>
        new Promise<{ status: string; pluginId: string }>((resolve) => {
          resolveFirst = resolve;
        })
    );
    const queue = makeQueue([makeStaged("a"), makeStaged("b", "validating")]);

    const done = run(queue);
    await vi.waitFor(() =>
      expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1)
    );
    queue.dispatch(
      inspectStagedPlugin.fulfilled(
        { status: "valid", pluginId: "b", version: "1.0.0" },
        "req",
        { installId: "b", zipPath: "/tmp/b.zip", origin: "picker" }
      )
    );
    expect(queue.install().items.find((i) => i.installId === "b")?.status).toBe(
      "staged"
    );
    resolveFirst({ status: "installed", pluginId: "a" });
    await done;

    expect(api.pluginMgmtInstall).toHaveBeenCalledTimes(1);
    expect(queue.log).not.toContain("close");
    expect(queue.install().open).toBe(true);
  });

  it("does nothing but toggle running when the queue is empty", async () => {
    const queue = makeQueue([]);

    await run(queue);

    expect(api.pluginMgmtInstall).not.toHaveBeenCalled();
    expect(queue.log).toEqual(["running:true", "running:false"]);
    expect(queue.install().open).toBe(true);
  });
});

describe("stageAndInspectFiles", () => {
  function setup() {
    const store = configureStore({
      reducer: { pluginsScreen: pluginsScreenReducer },
      preloadedState: {
        pluginsScreen: {
          ...initialStateValue,
          open: true,
          install: { ...initialStateValue.install, open: true },
        },
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }),
    });
    const stage = (inputs: Parameters<typeof stageAndInspectFiles>[0]) =>
      store.dispatch(stageAndInspectFiles(inputs));
    const items = () => store.getState().pluginsScreen.install.items;
    return { store, stage, items };
  }

  const input = (installId: string, path = `/tmp/${installId}.zip`) => ({
    installId,
    path,
    fileName: path.split("/").pop() ?? path,
    size: 1,
    origin: "picker" as const,
  });

  it("marks a valid zip ready with its id, version and replaced version", async () => {
    api.pluginMgmtInspect.mockResolvedValueOnce({
      status: "valid",
      pluginId: "@acme/demo",
      version: "2.0.0",
      existingVersion: "1.0.0",
      fingerprint: "abc123",
    });
    const { store, stage, items } = setup();

    await stage([input("a")]);

    expect(api.pluginMgmtInspect).toHaveBeenCalledWith({
      zipPath: "/tmp/a.zip",
      origin: "picker",
    });
    expect(items()[0]).toMatchObject({
      status: "staged",
      pluginId: "@acme/demo",
      version: "2.0.0",
      existingVersion: "1.0.0",
      fingerprint: "abc123",
    });

    await store.dispatch(installStagedFiles());
    expect(api.pluginMgmtInstall).toHaveBeenCalledWith(
      expect.objectContaining({ zipPath: "/tmp/a.zip", fingerprint: "abc123" })
    );
  });

  it("re-inspects a failed picker zip when it is selected again", async () => {
    api.pluginMgmtInspect
      .mockResolvedValueOnce({ status: "invalid", error: "changed" })
      .mockResolvedValueOnce({
        status: "valid",
        pluginId: "x",
        version: "1",
        fingerprint: "f2",
      });
    const { stage, items } = setup();

    await stage([input("a", "/tmp/a.zip")]);
    await stage([input("b", "/tmp/a.zip")]);

    expect(api.pluginMgmtInspect).toHaveBeenCalledTimes(2);
    expect(items()).toHaveLength(1);
    expect(items()[0]).toMatchObject({ installId: "b", status: "staged" });
  });

  it("flags an invalid zip with main's message", async () => {
    api.pluginMgmtInspect.mockResolvedValueOnce({
      status: "invalid",
      error: "bad manifest",
    });
    const { stage, items } = setup();

    await stage([input("a")]);

    expect(items()[0]).toMatchObject({
      status: "invalid",
      error: "bad manifest",
    });
  });

  it("flags a zip whose path main refused", async () => {
    api.pluginMgmtInspect.mockRejectedValueOnce(
      new Error("Invalid plugin zip path")
    );
    const { stage, items } = setup();

    await stage([input("a")]);

    expect(items()[0]).toMatchObject({
      status: "invalid",
      error: "Invalid plugin zip path",
    });
  });

  it("stages a dropped zip without asking main to inspect it", async () => {
    const { stage, items } = setup();

    await stage([{ ...input("a"), origin: "drop" }]);

    expect(api.pluginMgmtInspect).not.toHaveBeenCalled();
    expect(items()[0]).toMatchObject({ status: "staged", origin: "drop" });
  });

  it("submits a large batch in small waves", async () => {
    let inFlight = 0;
    let peak = 0;
    api.pluginMgmtInspect.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 0));
      inFlight -= 1;
      return { status: "valid", pluginId: "x", version: "1" };
    });
    const { stage, items } = setup();

    await stage(Array.from({ length: 10 }, (_, i) => input(`id${i}`)));

    expect(api.pluginMgmtInspect).toHaveBeenCalledTimes(10);
    expect(peak).toBeLessThanOrEqual(4);
    expect(items().every((item) => item.status === "staged")).toBe(true);
  });

  it("does not inspect refused files", async () => {
    const { stage, items } = setup();

    await stage([input("a", "/tmp/a.txt")]);

    expect(api.pluginMgmtInspect).not.toHaveBeenCalled();
    expect(items()[0].status).toBe("refused");
  });

  it("drops a result for a row removed meanwhile", async () => {
    let resolve: (v: unknown) => void = () => {};
    api.pluginMgmtInspect.mockImplementationOnce(
      () => new Promise((r) => (resolve = r))
    );
    const { store, stage, items } = setup();

    const done = stage([input("a")]);
    store.dispatch(removeStagedInstall("a"));
    resolve({ status: "valid", pluginId: "x", version: "1" });
    await done;

    expect(items()).toEqual([]);
  });
});

describe("linkDevPlugin", () => {
  it("links the folder main picked and refetches the list", async () => {
    api.pluginMgmtList.mockResolvedValue([ALPHA, BETA]);

    const result = await linkDevPlugin()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    // Main owns the folder dialog, so the renderer sends no path.
    expect(api.pluginMgmtLinkDev).toHaveBeenCalledWith();
    expect(api.pluginMgmtList).toHaveBeenCalledTimes(1);
    if (!linkDevPlugin.fulfilled.match(result)) {
      throw new Error("expected linkDevPlugin to fulfil");
    }
    expect(result.payload).toEqual({
      status: "linked",
      pluginId: "beta",
      records: [ALPHA, BETA],
      generation: GENERATION,
    });
  });

  it("does nothing when the folder dialog was dismissed", async () => {
    api.pluginMgmtLinkDev.mockResolvedValue({ status: "canceled" });

    const result = await linkDevPlugin()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    expect(api.pluginMgmtList).not.toHaveBeenCalled();
    if (!linkDevPlugin.fulfilled.match(result)) {
      throw new Error("expected linkDevPlugin to fulfil");
    }
    expect(result.payload).toEqual({ status: "canceled" });
  });

  it("rejects with the bare message when main refuses the folder", async () => {
    api.pluginMgmtLinkDev.mockRejectedValue(
      new Error(
        "Error invoking remote method 'plugin-mgmt:link-dev': Error: already installed as user"
      )
    );

    const result = await linkDevPlugin()(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    if (!linkDevPlugin.rejected.match(result)) {
      throw new Error("expected linkDevPlugin to reject");
    }
    expect(result.payload).toBe("already installed as user");
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
  });
});

describe("unlinkDevPlugin", () => {
  it("does nothing when the confirmation is cancelled", async () => {
    const result = await unlinkDevPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CANCEL),
      makeGetState([ALPHA]),
      undefined
    );

    expect(api.pluginMgmtUnlinkDev).not.toHaveBeenCalled();
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
    if (!unlinkDevPlugin.fulfilled.match(result)) {
      throw new Error("expected unlinkDevPlugin to fulfil");
    }
    expect(result.payload).toBeNull();
  });

  it("unlinks and refetches once confirmed", async () => {
    api.pluginMgmtList.mockResolvedValue([BETA]);

    const result = await unlinkDevPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA, BETA]),
      undefined
    );

    expect(api.pluginMgmtUnlinkDev).toHaveBeenCalledWith("alpha");
    expect(api.pluginMgmtList).toHaveBeenCalledTimes(1);
    if (!unlinkDevPlugin.fulfilled.match(result)) {
      throw new Error("expected unlinkDevPlugin to fulfil");
    }
    expect(result.payload).toEqual({
      records: [BETA],
      generation: GENERATION,
    });
  });

  it("rejects with the bare message when the unlink fails after confirm", async () => {
    api.pluginMgmtUnlinkDev.mockRejectedValue(
      new Error(
        "Error invoking remote method 'plugin-mgmt:unlink-dev': Error: not a dev link"
      )
    );

    const result = await unlinkDevPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    if (!unlinkDevPlugin.rejected.match(result)) {
      throw new Error("expected unlinkDevPlugin to reject");
    }
    expect(result.payload).toBe("not a dev link");
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
  });

  it("asks with a critical confirm button", async () => {
    await unlinkDevPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CANCEL),
      makeGetState([ALPHA]),
      undefined
    );

    expect(confirmationDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "plugins.unlink.title",
        confirmButtonText: "plugins.unlink.confirm",
        confirmButtonVariant: "critical",
      })
    );
    expect(vi.mocked(i18n.t)).toHaveBeenCalledWith("plugins.unlink.title", {
      name: "alpha",
    });
    expect(vi.mocked(i18n.t)).toHaveBeenCalledWith("plugins.unlink.text", {
      name: "alpha",
    });
  });
});

describe("revealPlugin", () => {
  it("asks main to reveal the plugin folder", async () => {
    const result = await revealPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    expect(api.pluginMgmtReveal).toHaveBeenCalledWith("alpha");
    expect(revealPlugin.fulfilled.match(result)).toBe(true);
  });

  it("rejects with the bare message when main refuses", async () => {
    api.pluginMgmtReveal.mockRejectedValue(
      new Error("Error invoking remote method 'x': Error: not installed")
    );

    const result = await revealPlugin("alpha")(
      makeDispatch(ConfirmationDialogResponse.CONFIRM),
      makeGetState([ALPHA]),
      undefined
    );

    if (!revealPlugin.rejected.match(result)) {
      throw new Error("expected revealPlugin to reject");
    }
    expect(result.payload).toBe("not installed");
  });
});
