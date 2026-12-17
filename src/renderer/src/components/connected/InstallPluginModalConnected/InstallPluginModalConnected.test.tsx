// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { buttonClasses, FolderCodeIcon } from "@epicgames/eds-react";
import { configureStore } from "@reduxjs/toolkit";
import pluginsScreenReducer, {
  initialStateValue,
  installProgress,
} from "@renderer/state/slices/pluginsScreenSlice";
import i18n from "@renderer/utils/i18n";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Provider } from "react-redux";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { InstallPluginModalConnected } from "./InstallPluginModalConnected";

import type {
  IPluginsScreenInstallState,
  IStagedInstall,
} from "@renderer/state/slices/pluginsScreenSlice";
import type { OpenFileOptions } from "@shared/fs";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

const DEVTOOL: PluginRecord = {
  id: "devtool",
  version: "0.0.1",
  source: "dev",
  userDisabled: false,
  phase: "active",
  hasReadme: false,
  needsRestart: false,
};

let api: {
  openFile: ReturnType<typeof vi.fn>;
  pluginMgmtInstall: ReturnType<typeof vi.fn>;
  pluginMgmtInspect: ReturnType<typeof vi.fn>;
  pluginMgmtList: ReturnType<typeof vi.fn>;
  pluginMgmtLinkDev: ReturnType<typeof vi.fn>;
};
let originalApi: typeof window.api;
let originalElectron: typeof window.electron;
let getPathForFile: ReturnType<typeof vi.fn>;

beforeAll(() => {
  // jsdom lacks CSS.escape (react-aria) and ResizeObserver (EDS
  // ModalContent's overflow measurement); both run on mount.
  if (typeof globalThis.CSS === "undefined") {
    (globalThis as { CSS?: { escape: (s: string) => string } }).CSS = {
      escape: (s: string) => s,
    };
  } else if (typeof globalThis.CSS.escape !== "function") {
    globalThis.CSS.escape = (s: string) => s;
  }

  if (typeof globalThis.ResizeObserver === "undefined") {
    globalThis.ResizeObserver = class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    } as unknown as typeof ResizeObserver;
  }
});

beforeEach(() => {
  vi.clearAllMocks();
  api = {
    openFile: vi.fn(() => Promise.resolve({ canceled: true, path: null })),
    pluginMgmtInstall: vi.fn(() =>
      Promise.resolve({ status: "installed", pluginId: "p" })
    ),
    pluginMgmtInspect: vi.fn(() =>
      Promise.resolve({ status: "valid", pluginId: "p", version: "1.0.0" })
    ),
    pluginMgmtList: vi.fn(() => Promise.resolve([])),
    pluginMgmtLinkDev: vi.fn(() =>
      Promise.resolve({ status: "linked", pluginId: "devtool" })
    ),
  };
  originalApi = window.api;
  window.api = api as unknown as typeof window.api;

  getPathForFile = vi.fn((file: File) => `/dropped/${file.name}`);
  originalElectron = window.electron;
  window.electron = {
    webUtils: { getPathForFile },
  } as unknown as typeof window.electron;
});

afterEach(() => {
  window.api = originalApi;
  window.electron = originalElectron;
});

function makeStore(install: Partial<IPluginsScreenInstallState> = {}) {
  return configureStore({
    reducer: { pluginsScreen: pluginsScreenReducer },
    preloadedState: {
      pluginsScreen: {
        ...initialStateValue,
        install: { ...initialStateValue.install, open: true, ...install },
      },
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }),
  });
}

type Store = ReturnType<typeof makeStore>;

function renderModal(store: Store) {
  return render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <InstallPluginModalConnected />
      </I18nextProvider>
    </Provider>
  );
}

function makeStaged(
  installId: string,
  overrides: Partial<IStagedInstall> = {}
): IStagedInstall {
  return {
    installId,
    path: `/tmp/${installId}.zip`,
    fileName: `${installId}.zip`,
    size: 2048,
    origin: "drop",
    status: "staged",
    ...overrides,
  };
}

// EDSProvider lazy-loads react-aria's I18nProvider under Suspense, so nothing
// inside the modal is in the DOM until after a tick.
const findDropZone = () => screen.findByTestId("install-plugin-drop-zone");

const findBrowse = () =>
  screen.findByTestId("install-plugin-browse") as Promise<HTMLButtonElement>;

const findInstall = () =>
  screen.findByTestId("install-plugin-install") as Promise<HTMLButtonElement>;

const findLinkDev = () =>
  screen.findByTestId("install-plugin-link-dev") as Promise<HTMLButtonElement>;

const findCancel = () =>
  screen.findByRole("button", {
    name: i18n.t("cancel"),
  }) as Promise<HTMLButtonElement>;

const items = (store: Store) => store.getState().pluginsScreen.install.items;

const makeFile = (name: string, size = 10) =>
  new File([new Uint8Array(size)], name, { type: "application/zip" });

const pick = async (filePath: string) => {
  api.openFile.mockResolvedValue({ canceled: false, path: filePath });
  fireEvent.click(await findBrowse());
};

const drop = (zone: HTMLElement, files: File[]) =>
  fireEvent.drop(zone, { dataTransfer: { files } });

describe("InstallPluginModalConnected", () => {
  it("renders the eyebrow, the drop zone and a disabled Install button", async () => {
    expect(i18n.t("plugins.install.title")).toBe("Add plugin");
    renderModal(makeStore());

    const zone = await findDropZone();
    expect(screen.getByText(i18n.t("plugins.install.title"))).toBeTruthy();
    expect(
      within(zone).getByText(i18n.t("plugins.install.dropHeading"))
    ).toBeTruthy();
    expect(
      within(zone).getByText(i18n.t("plugins.install.dropHint"))
    ).toBeTruthy();
    expect(zone.getAttribute("aria-label")).toBe(
      i18n.t("plugins.aria.dropZone")
    );
    expect((await findInstall()).disabled).toBe(true);
  });

  it("stages dropped files through webUtils and enables Install", async () => {
    const store = makeStore();
    renderModal(store);
    const zone = await findDropZone();

    drop(zone, [makeFile("a.zip", 2048), makeFile("b.zip", 4096)]);

    expect(getPathForFile).toHaveBeenCalledTimes(2);
    expect(items(store)).toMatchObject([
      {
        path: "/dropped/a.zip",
        fileName: "a.zip",
        size: 2048,
        origin: "drop",
        status: "staged",
      },
      {
        path: "/dropped/b.zip",
        fileName: "b.zip",
        size: 4096,
        origin: "drop",
        status: "staged",
      },
    ]);
    expect(api.pluginMgmtInspect).not.toHaveBeenCalled();
    expect(items(store)[0].installId).not.toBe(items(store)[1].installId);

    const rows = await screen.findAllByTestId("staged-install-row");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("a.zip")).toBeTruthy();
    expect(within(rows[0]).getByText("2.0 KB")).toBeTruthy();
    expect((await findInstall()).disabled).toBe(false);
    expect(api.pluginMgmtInstall).not.toHaveBeenCalled();
  });

  it("shows the validation error on an invalid row and keeps Install disabled", async () => {
    api.pluginMgmtInspect.mockResolvedValue({
      status: "invalid",
      error: "The zip does not contain a plugin manifest",
    });
    const store = makeStore();
    renderModal(store);

    await pick("/picked/bad.zip");

    expect(
      await screen.findByText("The zip does not contain a plugin manifest")
    ).toBeTruthy();
    expect(items(store)[0].status).toBe("invalid");
    expect((await findInstall()).disabled).toBe(true);
  });

  it("shows the plugin id and version on a valid row", async () => {
    api.pluginMgmtInspect.mockResolvedValue({
      status: "valid",
      pluginId: "@acme/demo",
      version: "1.2.3",
    });
    renderModal(makeStore());

    await pick("/picked/ok.zip");

    expect(await screen.findByText("@acme/demo v1.2.3")).toBeTruthy();
    await waitFor(async () =>
      expect((await findInstall()).disabled).toBe(false)
    );
  });

  it("says what a valid row replaces", async () => {
    api.pluginMgmtInspect.mockResolvedValue({
      status: "valid",
      pluginId: "@acme/demo",
      version: "1.2.3",
      existingVersion: "1.0.0",
    });
    renderModal(makeStore());

    await pick("/picked/ok.zip");

    expect(
      await screen.findByText("@acme/demo v1.2.3, replaces v1.0.0")
    ).toBeTruthy();
  });

  it("shows validating while inspection is pending and keeps Install disabled", async () => {
    api.pluginMgmtInspect.mockImplementation(() => new Promise(() => {}));
    renderModal(makeStore());

    await pick("/picked/slow.zip");

    expect(
      await screen.findByText(i18n.t("plugins.install.phase.validating"))
    ).toBeTruthy();
    expect((await findInstall()).disabled).toBe(true);
  });

  it("refuses a non-zip drop with the explanation and keeps Install disabled", async () => {
    const store = makeStore();
    renderModal(store);

    drop(await findDropZone(), [makeFile("notes.txt")]);

    expect(items(store)[0].status).toBe("refused");
    const row = await screen.findByTestId("staged-install-row");
    expect(within(row).getByText("notes.txt")).toBeTruthy();
    expect(
      within(row).getByText(i18n.t("plugins.install.refused"))
    ).toBeTruthy();
    expect((await findInstall()).disabled).toBe(true);
  });

  it("removes a staged row from its X button", async () => {
    const store = makeStore({ items: [makeStaged("a"), makeStaged("b")] });
    renderModal(store);

    fireEvent.click(
      await screen.findByRole("button", {
        name: i18n.t("plugins.install.remove", { file: "a.zip" }),
      })
    );

    expect(items(store).map((item) => item.installId)).toEqual(["b"]);
  });

  it("toggles the drag-over state on enter and leave", async () => {
    renderModal(makeStore());
    const zone = await findDropZone();
    expect(zone.hasAttribute("data-drag-over")).toBe(false);

    fireEvent.dragEnter(zone, { dataTransfer: { files: [] } });
    expect(zone.hasAttribute("data-drag-over")).toBe(true);

    fireEvent.dragLeave(zone);
    expect(zone.hasAttribute("data-drag-over")).toBe(false);

    fireEvent.dragOver(zone, { dataTransfer: { files: [] } });
    expect(zone.hasAttribute("data-drag-over")).toBe(true);

    drop(zone, []);
    expect(zone.hasAttribute("data-drag-over")).toBe(false);
  });

  it("prevents the document from navigating on a drop outside the zone while open", async () => {
    const { unmount } = renderModal(makeStore());
    await findDropZone();

    const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(dropEvent);
    expect(dropEvent.defaultPrevented).toBe(true);

    const overEvent = new Event("dragover", {
      bubbles: true,
      cancelable: true,
    });
    document.body.dispatchEvent(overEvent);
    expect(overEvent.defaultPrevented).toBe(true);

    unmount();
    const afterEvent = new Event("drop", { bubbles: true, cancelable: true });
    document.body.dispatchEvent(afterEvent);
    expect(afterEvent.defaultPrevented).toBe(false);
  });

  it("opens the zip picker from the browse link and stages the pick", async () => {
    api.openFile.mockResolvedValue({
      canceled: false,
      path: "/Users/me/Downloads/picked.zip",
    });
    const store = makeStore();
    renderModal(store);

    fireEvent.click(await findBrowse());

    await waitFor(() => expect(api.openFile).toHaveBeenCalledTimes(1));
    const options = api.openFile.mock.calls[0][0] as OpenFileOptions;
    expect(options.filters).toHaveLength(1);
    expect(options.filters?.[0].extensions).toEqual(["zip"]);
    expect(options.filters?.[0].name).toBe(i18n.t("plugins.install.filter"));

    await waitFor(() => expect(items(store)[0]?.status).toBe("staged"));
    expect(items(store)[0]).toMatchObject({
      path: "/Users/me/Downloads/picked.zip",
      fileName: "picked.zip",
      size: null,
      origin: "picker",
      status: "staged",
    });
    expect(api.pluginMgmtInstall).not.toHaveBeenCalled();
  });

  it("stages nothing when the picker is cancelled", async () => {
    const store = makeStore();
    renderModal(store);

    fireEvent.click(await findBrowse());

    await waitFor(() => expect(api.openFile).toHaveBeenCalledTimes(1));
    expect(items(store)).toEqual([]);
    expect(store.getState().pluginsScreen.install.open).toBe(true);
  });

  it("shows a picker failure inline and keeps the modal usable", async () => {
    api.openFile.mockRejectedValue(
      new Error(
        "Error invoking remote method 'dialog:openFile': Error: no display"
      )
    );
    const store = makeStore();
    renderModal(store);

    fireEvent.click(await findBrowse());

    const errorText = await screen.findByTestId("install-plugin-error");
    expect(errorText.textContent).toContain("no display");
    expect(api.pluginMgmtInstall).not.toHaveBeenCalled();
    expect((await findBrowse()).disabled).toBe(false);
  });

  it("installs the staged files in order and closes once all are installed", async () => {
    api.pluginMgmtInstall
      .mockResolvedValueOnce({ status: "installed", pluginId: "a" })
      .mockResolvedValueOnce({ status: "installed", pluginId: "b" });
    const store = makeStore({ items: [makeStaged("a"), makeStaged("b")] });
    renderModal(store);

    fireEvent.click(await findInstall());

    await waitFor(() =>
      expect(store.getState().pluginsScreen.install.open).toBe(false)
    );
    expect(api.pluginMgmtInstall.mock.calls.map((call) => call[0])).toEqual([
      { zipPath: "/tmp/a.zip", origin: "drop", installId: "a" },
      { zipPath: "/tmp/b.zip", origin: "drop", installId: "b" },
    ]);
    expect(store.getState().pluginsScreen.selectedId).toBe("b");
  });

  it("blocks closing, dropping and Install while the queue is running", async () => {
    let resolveInstall: (value: {
      status: string;
      pluginId: string;
    }) => void = () => {};
    api.pluginMgmtInstall.mockImplementation(
      () =>
        new Promise<{ status: string; pluginId: string }>((resolve) => {
          resolveInstall = resolve;
        })
    );
    const store = makeStore({ items: [makeStaged("a")] });
    renderModal(store);

    fireEvent.click(await findInstall());

    await waitFor(() =>
      expect(store.getState().pluginsScreen.install.running).toBe(true)
    );
    expect((await findInstall()).disabled).toBe(true);
    expect((await findCancel()).disabled).toBe(true);
    expect((await findBrowse()).disabled).toBe(true);

    fireEvent.click(await findCancel());
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(store.getState().pluginsScreen.install.open).toBe(true);

    drop(await findDropZone(), [makeFile("late.zip")]);
    expect(items(store)).toHaveLength(1);

    await act(async () => {
      resolveInstall({ status: "installed", pluginId: "a" });
    });
    await waitFor(() =>
      expect(store.getState().pluginsScreen.install.open).toBe(false)
    );
  });

  it("shows a determinate bar only while extracting", async () => {
    api.pluginMgmtInstall.mockImplementation(() => new Promise(() => {}));
    const store = makeStore({ items: [makeStaged("a")] });
    renderModal(store);

    fireEvent.click(await findInstall());
    await waitFor(() => expect(items(store)[0].status).toBe("installing"));

    // The label includes the value text ("…37%") once the bar is determinate.
    const label = i18n.t("plugins.install.installingFile", { file: "a.zip" });
    const bar = () =>
      screen.getByRole("progressbar", {
        name: (name) => name.startsWith(label),
      });
    expect(bar().hasAttribute("aria-valuenow")).toBe(false);

    act(() => {
      store.dispatch(installProgress({ installId: "a", phase: "validating" }));
    });
    expect(bar().hasAttribute("aria-valuenow")).toBe(false);
    expect(
      screen.getByText(i18n.t("plugins.install.phase.validating"))
    ).toBeTruthy();

    act(() => {
      store.dispatch(
        installProgress({ installId: "a", phase: "extracting", percent: 37 })
      );
    });
    expect(bar().getAttribute("aria-valuenow")).toBe("37");
    expect(screen.getByText("37%")).toBeTruthy();

    act(() => {
      store.dispatch(installProgress({ installId: "a", phase: "checking" }));
    });
    expect(bar().hasAttribute("aria-valuenow")).toBe(false);
    expect(
      screen.getByText(i18n.t("plugins.install.phase.checking"))
    ).toBeTruthy();
  });

  it("keeps a failed row with its message and leaves the modal open", async () => {
    api.pluginMgmtInstall.mockRejectedValue(new Error("bad zip"));
    const store = makeStore({ items: [makeStaged("a")] });
    renderModal(store);

    fireEvent.click(await findInstall());

    await waitFor(() => expect(items(store)[0].status).toBe("failed"));
    const row = await screen.findByTestId("staged-install-row");
    expect(within(row).getByText(/bad zip/)).toBeTruthy();
    expect(
      within(row).getByRole("button", {
        name: i18n.t("plugins.install.remove", { file: "a.zip" }),
      })
    ).toBeTruthy();
    expect(store.getState().pluginsScreen.install.open).toBe(true);
    expect(store.getState().pluginsScreen.install.running).toBe(false);
    expect((await findCancel()).disabled).toBe(false);
  });

  it("renders installed and cancelled rows with their status copy", async () => {
    renderModal(
      makeStore({
        items: [
          makeStaged("a", { status: "installed", percent: 100 }),
          makeStaged("b", { status: "cancelled" }),
        ],
      })
    );

    const rows = await screen.findAllByTestId("staged-install-row");
    expect(
      within(rows[0]).getByText(i18n.t("plugins.install.installed"))
    ).toBeTruthy();
    expect(
      within(rows[0]).getByRole("progressbar").getAttribute("aria-valuenow")
    ).toBe("100");
    expect(
      within(rows[1]).getByText(i18n.t("plugins.install.cancelled"))
    ).toBeTruthy();
  });

  it("dedupes a file dropped twice", async () => {
    const store = makeStore();
    renderModal(store);
    const zone = await findDropZone();

    drop(zone, [makeFile("a.zip")]);
    drop(zone, [makeFile("a.zip")]);

    expect(items(store)).toHaveLength(1);
  });

  it("offers the dev-link action under the drop zone, not in the footer", async () => {
    expect(i18n.t("plugins.linkDev")).toBe(
      "Link a plugin folder (development)"
    );
    renderModal(makeStore());

    const zone = await findDropZone();
    const link = await findLinkDev();
    expect(link).toBe(
      screen.getByRole("button", { name: i18n.t("plugins.linkDev") })
    );
    expect(zone.nextElementSibling?.contains(link)).toBe(true);
    expect(link.disabled).toBe(false);
  });

  // A small ghost button here read as plain text, so QA reached for the
  // zip-only browse picker instead.
  it("renders the dev-link action as a full-size outline button with a folder icon", async () => {
    renderModal(makeStore());

    const link = await findLinkDev();
    expect(link.classList).toContain(buttonClasses.variant.outline);
    expect(link.classList).toContain(buttonClasses.size.md);
    // EDS icons carry no identifying attribute, so the reference icon is
    // rendered on its own and its path compared.
    const { container: reference } = render(<FolderCodeIcon />);
    const expectedPath = reference.querySelector("path")?.getAttribute("d");
    expect(expectedPath).toBeTruthy();
    expect(link.querySelector("svg path")?.getAttribute("d")).toBe(
      expectedPath
    );
  });

  it("links a dev folder with no renderer-chosen path, then closes and selects it", async () => {
    api.pluginMgmtList.mockResolvedValue([DEVTOOL]);
    const store = makeStore();
    renderModal(store);

    fireEvent.click(await findLinkDev());

    await waitFor(() =>
      expect(store.getState().pluginsScreen.install.open).toBe(false)
    );
    expect(api.pluginMgmtLinkDev).toHaveBeenCalledTimes(1);
    // Main owns the folder dialog, so the renderer sends nothing.
    expect(api.pluginMgmtLinkDev).toHaveBeenCalledWith();
    expect(store.getState().pluginsScreen.selectedId).toBe("devtool");
    expect(store.getState().pluginsScreen.records).toEqual([DEVTOOL]);
  });

  it("leaves the modal untouched when the folder dialog is dismissed", async () => {
    api.pluginMgmtLinkDev.mockResolvedValue({ status: "canceled" });
    const store = makeStore();
    renderModal(store);
    const link = await findLinkDev();

    await act(async () => {
      fireEvent.click(link);
    });

    expect(api.pluginMgmtLinkDev).toHaveBeenCalledTimes(1);
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
    expect(store.getState().pluginsScreen.install.open).toBe(true);
    expect(store.getState().pluginsScreen.install.error).toBeNull();
    expect(screen.queryByTestId("install-plugin-error")).toBeNull();
  });

  it("shows a refused dev link inline and keeps the modal usable", async () => {
    api.pluginMgmtLinkDev.mockRejectedValue(
      new Error(
        "Error invoking remote method 'plugin-mgmt:link-dev': Error: boom"
      )
    );
    const store = makeStore();
    renderModal(store);

    fireEvent.click(await findLinkDev());

    const errorText = await screen.findByTestId("install-plugin-error");
    expect(errorText.textContent).toContain("boom");
    expect(errorText.textContent).not.toContain("invoking remote method");
    expect(store.getState().pluginsScreen.install.open).toBe(true);
    expect((await findLinkDev()).disabled).toBe(false);
  });

  it("disables the dev-link action while the install queue runs", async () => {
    renderModal(makeStore({ items: [makeStaged("a")], running: true }));

    expect((await findLinkDev()).disabled).toBe(true);
  });

  it("closes the modal when Cancel is clicked", async () => {
    const store = makeStore();
    renderModal(store);

    fireEvent.click(await findCancel());

    expect(store.getState().pluginsScreen.install.open).toBe(false);
  });
});
