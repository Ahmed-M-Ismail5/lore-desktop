// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { buttonClasses } from "@epicgames/eds-react";
import { configureStore } from "@reduxjs/toolkit";
import { resetResizableSessionSizes } from "@renderer/hooks/useResizable";
import confirmationDialogReducer from "@renderer/state/slices/confirmationDialogSlice";
import observabilityReducer from "@renderer/state/slices/observabilitySlice";
import pluginsScreenReducer, {
  initialStateValue,
  openPluginsScreen,
  setPluginRecords,
} from "@renderer/state/slices/pluginsScreenSlice";
import updatesReducer, {
  initialStateValue as updatesInitialState,
} from "@renderer/state/slices/updatesSlice";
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

import { PluginsScreenConnected } from "./PluginsScreenConnected";
import { SettingsMenuConnected } from "../SettingsMenuConnected";

import type { IPluginsScreenState } from "@renderer/state/slices/pluginsScreenSlice";
import type { PluginRecord } from "@shared/plugins/pluginRecord";

const ALPHA: PluginRecord = {
  id: "alpha",
  version: "1.2.3",
  description: "Alpha desc",
  source: "user",
  userDisabled: false,
  phase: "active",
  hasReadme: true,
  needsRestart: false,
};

const BETA: PluginRecord = {
  id: "beta",
  version: "0.1.0",
  source: "user",
  userDisabled: true,
  phase: null,
  error: "boom",
  hasReadme: false,
  needsRestart: true,
};

const CORE: PluginRecord = {
  id: "core",
  version: "9.0.0",
  source: "bundled",
  userDisabled: false,
  phase: "active",
  hasReadme: false,
  needsRestart: false,
};

const DEV: PluginRecord = {
  id: "devtool",
  version: "0.0.1",
  description: "Dev desc",
  source: "dev",
  userDisabled: false,
  phase: "active",
  hasReadme: false,
  needsRestart: false,
};

const RECORDS = [ALPHA, BETA, CORE, DEV];

let api: {
  pluginMgmtList: ReturnType<typeof vi.fn>;
  pluginMgmtReadme: ReturnType<typeof vi.fn>;
  pluginMgmtEnable: ReturnType<typeof vi.fn>;
  pluginMgmtDisable: ReturnType<typeof vi.fn>;
  pluginMgmtUninstall: ReturnType<typeof vi.fn>;
  pluginMgmtUnlinkDev: ReturnType<typeof vi.fn>;
  pluginMgmtReveal: ReturnType<typeof vi.fn>;
  loadAppSettings: ReturnType<typeof vi.fn>;
  saveAppSettings: ReturnType<typeof vi.fn>;
};
let originalApi: typeof window.api;

beforeAll(() => {
  // jsdom lacks CSS.escape (react-aria, EDS Menu) and ResizeObserver (Radix,
  // EDS Tooltip); both run on mount.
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
  api = {
    pluginMgmtList: vi.fn(() => Promise.resolve(RECORDS)),
    pluginMgmtReadme: vi.fn(() => Promise.resolve("# Alpha README")),
    pluginMgmtEnable: vi.fn(() => Promise.resolve()),
    pluginMgmtDisable: vi.fn(() => Promise.resolve()),
    pluginMgmtUninstall: vi.fn(() => Promise.resolve()),
    pluginMgmtUnlinkDev: vi.fn(() => Promise.resolve()),
    pluginMgmtReveal: vi.fn(() => Promise.resolve()),
    loadAppSettings: vi.fn(() => Promise.resolve({})),
    saveAppSettings: vi.fn(() => Promise.resolve()),
  };
  originalApi = window.api;
  window.api = api as unknown as typeof window.api;
});

afterEach(() => {
  window.api = originalApi;
});

const makeStore = (overrides: Partial<IPluginsScreenState> = {}) =>
  configureStore({
    reducer: {
      pluginsScreen: pluginsScreenReducer,
      confirmationDialog: confirmationDialogReducer,
    },
    preloadedState: {
      pluginsScreen: {
        ...initialStateValue,
        open: true,
        listStatus: "loaded",
        records: RECORDS,
        ...overrides,
      },
    },
    middleware: (getDefaultMiddleware) =>
      getDefaultMiddleware({ serializableCheck: false }),
  });

const renderScreen = (store: ReturnType<typeof makeStore>) =>
  render(
    <Provider store={store}>
      <I18nextProvider i18n={i18n}>
        <PluginsScreenConnected />
      </I18nextProvider>
    </Provider>
  );

const getRow = (id: string) => {
  const row = document.querySelector(`[data-plugin-id="${id}"]`);
  if (!(row instanceof HTMLElement)) throw new Error(`no row for ${id}`);
  return row;
};

const openRowMenu = async (id: string) => {
  fireEvent.click(
    await within(getRow(id)).findByRole("button", {
      name: i18n.t("plugins.actions"),
    })
  );
  return screen.findByRole("menu");
};

// The label sits in a span inside the EDS Button, so the disabled flag is read
// off the button the label belongs to.
const paneButton = (label: string) => {
  const button = within(screen.getByTestId("plugin-detail-pane"))
    .getByText(label)
    .closest("button");
  if (!button) throw new Error(`no ${label} button in the detail pane`);
  return button;
};

// A dispatched mutation reaches window.api within a microtask, so draining the
// queue is what makes a "never called" assertion mean anything.
const flushMutations = () =>
  act(async () => {
    await Promise.resolve();
  });

// react-aria marks a disabled menu item with aria-disabled and omits the
// attribute entirely when it is live, so the raw value is what gets asserted.
const rowMenuItemDisabled = async (id: string, label: string) => {
  const menu = await openRowMenu(id);
  return within(menu)
    .getByText(label)
    .closest('[role="menuitem"]')
    ?.getAttribute("aria-disabled");
};

describe("PluginsScreenConnected", () => {
  it("renders nothing while closed", () => {
    renderScreen(makeStore({ open: false }));

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("labels the dialog and the list with translated copy", () => {
    renderScreen(makeStore());

    expect(
      screen.getByRole("dialog", { name: i18n.t("plugins.aria.screen") })
    ).toBeTruthy();
    expect(
      screen.getByRole("list", { name: i18n.t("plugins.aria.list") })
    ).toBeTruthy();
  });

  it("lists every plugin by name and version, without its source, and shows the installed count", () => {
    renderScreen(makeStore());

    expect(i18n.t("plugins.title")).toBe("Plugins");
    expect(screen.getByText("Plugins")).toBeTruthy();
    for (const record of RECORDS) {
      const row = getRow(record.id);
      const title = within(row).getByTestId("plugin-row-title");
      const version = within(row).getByTestId("plugin-row-version");
      expect(title.textContent).toBe(record.id);
      expect(version.textContent).toBe(`v${record.version}`);
      // Same line as the id, directly after it, so a long id truncates
      // before the version rather than wrapping it onto another line.
      expect(title.nextElementSibling).toBe(version);
      // A dev link is the one source the row does call out, as a tag.
      if (record.source === "dev") continue;
      expect(
        within(row).queryByText(i18n.t(`plugins.source.${record.source}`))
      ).toBeNull();
    }
    expect(screen.getByTestId("plugins-installed-count").textContent).toBe("4");
  });

  it("renders the header as Add, Refresh, Close icon buttons with no filter toggle", () => {
    renderScreen(makeStore());
    const header = screen.getByRole("dialog").querySelector("header");
    if (!header) throw new Error("no header");

    expect(
      within(header)
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"))
    ).toEqual([
      i18n.t("plugins.add"),
      i18n.t("plugins.refresh"),
      i18n.t("plugins.close"),
    ]);
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(i18n.t("plugins.refresh"))).toBeNull();
    expect(screen.queryByText(i18n.t("plugins.add"))).toBeNull();
  });

  it("shows the description on the second line, replaced by the error when set", () => {
    renderScreen(makeStore());

    expect(
      within(getRow("alpha")).getByTestId("plugin-row-description").textContent
    ).toBe("Alpha desc");
    expect(
      within(getRow("beta")).getByTestId("plugin-row-description").textContent
    ).toBe("Error: boom");
    expect(
      within(getRow("core")).queryByTestId("plugin-row-description")
    ).toBeNull();
  });

  it("prefers the error over the description when a plugin has both", () => {
    renderScreen(
      makeStore({ records: [{ ...BETA, description: "Beta desc" }] })
    );
    const row = getRow("beta");

    expect(within(row).getByTestId("plugin-row-description").textContent).toBe(
      "Error: boom"
    );
    expect(within(row).queryByText("Beta desc")).toBeNull();
  });

  // Emotion's css prop is not compiled in this vitest project, so the fade
  // itself cannot be read back; what can be checked is that the tags sit on
  // the title line and the menu trigger is outside both faded text wrappers.
  it("marks a disabled plugin with inline tags on the title line, menu outside the text", async () => {
    renderScreen(makeStore());
    const row = getRow("beta");
    const title = within(row).getByTestId("plugin-row-title");
    const description = within(row).getByTestId("plugin-row-description");
    const titleRow = title.parentElement;
    if (!titleRow) throw new Error("no title row");

    expect(within(titleRow).getByText("Disabled")).toBeTruthy();
    expect(within(titleRow).getByText("Restart to apply")).toBeTruthy();
    expect(within(getRow("alpha")).queryByText("Disabled")).toBeNull();

    const menuButton = await within(titleRow).findByRole("button", {
      name: i18n.t("plugins.actions"),
    });
    expect(title.contains(menuButton)).toBe(false);
    expect(description.contains(menuButton)).toBe(false);
  });

  it("shows the load error with the raw message", () => {
    renderScreen(
      makeStore({ listStatus: "error", listError: "No handler registered" })
    );

    expect(screen.getByText(i18n.t("plugins.loadError"))).toBeTruthy();
    expect(screen.getByText("No handler registered")).toBeTruthy();
  });

  it("distinguishes an empty list from a filtered-out list", () => {
    const { unmount } = renderScreen(makeStore({ records: [] }));
    expect(screen.getByText(i18n.t("plugins.empty"))).toBeTruthy();
    unmount();

    renderScreen(makeStore({ records: [BETA], hideDisabled: true }));
    expect(screen.getByText(i18n.t("plugins.empty.filtered"))).toBeTruthy();
  });

  it("hides disabled plugins when the funnel is pressed and reports it as pressed", () => {
    const store = makeStore();
    renderScreen(store);
    const funnel = screen.getByRole("button", {
      name: i18n.t("plugins.hideDisabled"),
    });
    expect(funnel.getAttribute("aria-pressed")).toBe("false");

    fireEvent.click(funnel);

    expect(store.getState().pluginsScreen.hideDisabled).toBe(true);
    expect(funnel.getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByText("beta")).toBeNull();
    expect(screen.getByText("alpha")).toBeTruthy();

    fireEvent.click(funnel);
    expect(funnel.getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByText("beta")).toBeTruthy();
  });

  it("selects a plugin and renders its README", async () => {
    const store = makeStore();
    renderScreen(store);

    fireEvent.click(getRow("alpha"));

    expect(store.getState().pluginsScreen.selectedId).toBe("alpha");
    expect(api.pluginMgmtReadme).toHaveBeenCalledWith("alpha");
    expect(await screen.findByText("Alpha README")).toBeTruthy();
  });

  it("selects a plugin from the keyboard and marks it current", () => {
    const store = makeStore();
    renderScreen(store);

    fireEvent.keyDown(getRow("core"), { key: "Enter" });
    expect(store.getState().pluginsScreen.selectedId).toBe("core");
    expect(getRow("core").getAttribute("role")).toBe("listitem");
    expect(getRow("core").getAttribute("aria-current")).toBe("true");
    expect(getRow("alpha").hasAttribute("aria-current")).toBe(false);

    fireEvent.keyDown(getRow("devtool"), { key: " " });
    expect(store.getState().pluginsScreen.selectedId).toBe("devtool");
  });

  it("falls back to the description, or the no-description copy, without a README", () => {
    const { unmount } = renderScreen(makeStore({ selectedId: "beta" }));

    expect(api.pluginMgmtReadme).not.toHaveBeenCalled();
    const pane = screen.getByTestId("plugin-detail-pane");
    expect(
      within(pane).getByText(i18n.t("plugins.noDescription"))
    ).toBeTruthy();
    expect(within(pane).getByText("Restart to apply")).toBeTruthy();
    unmount();

    renderScreen(makeStore({ selectedId: "devtool" }));
    expect(
      within(screen.getByTestId("plugin-detail-pane")).getByText("Dev desc")
    ).toBeTruthy();
  });

  it("falls back to the description when the README fails to load", async () => {
    api.pluginMgmtReadme.mockRejectedValue(new Error("gone"));
    renderScreen(makeStore({ selectedId: "alpha" }));

    expect(
      await within(screen.getByTestId("plugin-detail-pane")).findByText(
        "Alpha desc"
      )
    ).toBeTruthy();
  });

  it("refetches the README when the selected plugin is replaced by a new version", async () => {
    const store = makeStore({ selectedId: "alpha" });
    renderScreen(store);
    await screen.findByText("Alpha README");
    expect(api.pluginMgmtReadme).toHaveBeenCalledTimes(1);

    api.pluginMgmtReadme.mockResolvedValue("# Alpha README v2");
    act(() => {
      store.dispatch(setPluginRecords([{ ...ALPHA, version: "2.0.0" }]));
    });

    expect(await screen.findByText("Alpha README v2")).toBeTruthy();
    expect(api.pluginMgmtReadme).toHaveBeenCalledTimes(2);
  });

  it("offers Uninstall in the detail pane only for user plugins", async () => {
    const store = makeStore({ selectedId: "core" });
    renderScreen(store);
    const pane = screen.getByTestId("plugin-detail-pane");

    expect(within(pane).queryByText(i18n.t("plugins.uninstall"))).toBeNull();
    expect(within(pane).getByText(i18n.t("plugins.disable"))).toBeTruthy();

    fireEvent.click(getRow("devtool"));
    expect(within(pane).queryByText(i18n.t("plugins.uninstall"))).toBeNull();

    fireEvent.click(getRow("alpha"));

    expect(within(pane).getByText(i18n.t("plugins.uninstall"))).toBeTruthy();
    await screen.findByText("Alpha README");
  });

  it("styles Browse plugin as outline like Disable/Enable and keeps Uninstall critical", async () => {
    renderScreen(makeStore({ selectedId: "alpha" }));

    const { outline, critical } = buttonClasses.variant;
    expect(paneButton(i18n.t("plugins.reveal")).classList).toContain(outline);
    expect(paneButton(i18n.t("plugins.disable")).classList).toContain(outline);
    expect(paneButton(i18n.t("plugins.uninstall")).classList).toContain(
      critical
    );
    await screen.findByText("Alpha README");
  });

  it("colours the Development tag the same neutral grey in the row and the detail pane", async () => {
    renderScreen(
      makeStore({
        selectedId: "devtool",
        records: [{ ...DEV, userDisabled: true, needsRestart: true }],
      })
    );
    const tagRoot = (scope: HTMLElement, label: string) => {
      const root = within(scope).getByText(label).parentElement;
      if (!root) throw new Error(`no ${label} tag`);
      return root;
    };
    const row = getRow("devtool");
    const pane = screen.getByTestId("plugin-detail-pane");

    // Disabled is explicitly neutral in both places, so it is the reference.
    for (const scope of [row, pane]) {
      expect(tagRoot(scope, "Development").className).toBe(
        tagRoot(scope, "Disabled").className
      );
      expect(tagRoot(scope, "Restart to apply").className).not.toBe(
        tagRoot(scope, "Disabled").className
      );
    }
    await expectDevTagTooltip(row);
  });

  it("places the detail-pane actions in the title row", async () => {
    renderScreen(makeStore({ selectedId: "alpha" }));
    const actions = screen.getByTestId("plugin-detail-actions");
    const titleRow = actions.parentElement;
    if (!titleRow) throw new Error("no title row");

    expect(within(titleRow).getByText("alpha")).toBeTruthy();
    expect(
      within(actions)
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toEqual([
      i18n.t("plugins.reveal"),
      i18n.t("plugins.disable"),
      i18n.t("plugins.uninstall"),
    ]);
    await screen.findByText("Alpha README");
  });

  it("reveals the plugin folder from the detail pane and from the row menu, for every source", async () => {
    renderScreen(makeStore({ selectedId: "core" }));
    const pane = screen.getByTestId("plugin-detail-pane");

    fireEvent.click(within(pane).getByText(i18n.t("plugins.reveal")));
    await waitFor(() =>
      expect(api.pluginMgmtReveal).toHaveBeenCalledWith("core")
    );

    const menu = await openRowMenu("devtool");
    const labels = within(menu)
      .getAllByRole("menuitem")
      .map((item) => item.textContent);
    expect(labels).toEqual([
      i18n.t("plugins.disable"),
      i18n.t("plugins.reveal"),
      i18n.t("plugins.unlink"),
    ]);
    fireEvent.click(within(menu).getByText(i18n.t("plugins.reveal")));

    await waitFor(() =>
      expect(api.pluginMgmtReveal).toHaveBeenCalledWith("devtool")
    );
    expect(api.pluginMgmtReveal).toHaveBeenCalledTimes(2);
  });

  it("keeps the screen usable when reveal is refused by main", async () => {
    api.pluginMgmtReveal.mockRejectedValue(
      new Error("Error invoking remote method 'x': Error: not installed")
    );
    const store = makeStore({ selectedId: "alpha" });
    renderScreen(store);

    fireEvent.click(
      within(screen.getByTestId("plugin-detail-pane")).getByText(
        i18n.t("plugins.reveal")
      )
    );

    await waitFor(() => expect(api.pluginMgmtReveal).toHaveBeenCalledTimes(1));
    expect(store.getState().pluginsScreen.open).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
    await screen.findByText("Alpha README");
  });

  it("offers Uninstall in the row menu only for user plugins", async () => {
    renderScreen(makeStore());

    const coreMenu = await openRowMenu("core");
    expect(
      within(coreMenu).queryByText(i18n.t("plugins.uninstall"))
    ).toBeNull();
    expect(within(coreMenu).getByText(i18n.t("plugins.disable"))).toBeTruthy();

    fireEvent.keyDown(coreMenu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const devMenu = await openRowMenu("devtool");
    expect(within(devMenu).queryByText(i18n.t("plugins.uninstall"))).toBeNull();
    fireEvent.keyDown(devMenu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const alphaMenu = await openRowMenu("alpha");
    expect(
      within(alphaMenu).getByText(i18n.t("plugins.uninstall"))
    ).toBeTruthy();
  });

  it("tags a dev link on its title line", () => {
    renderScreen(makeStore());
    const title = within(getRow("devtool")).getByTestId("plugin-row-title");
    const titleRow = title.parentElement;
    if (!titleRow) throw new Error("no title row");

    expect(within(titleRow).getByText("Development")).toBeTruthy();
    expect(within(getRow("alpha")).queryByText("Development")).toBeNull();
    expect(within(getRow("core")).queryByText("Development")).toBeNull();
  });

  it("offers Unlink instead of Uninstall in a dev link's row menu", async () => {
    renderScreen(makeStore());

    const devMenu = await openRowMenu("devtool");
    expect(
      within(devMenu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent)
    ).toEqual([
      i18n.t("plugins.disable"),
      i18n.t("plugins.reveal"),
      i18n.t("plugins.unlink"),
    ]);

    fireEvent.keyDown(devMenu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const alphaMenu = await openRowMenu("alpha");
    expect(within(alphaMenu).queryByText(i18n.t("plugins.unlink"))).toBeNull();
    expect(
      within(alphaMenu).getByText(i18n.t("plugins.uninstall"))
    ).toBeTruthy();
  });

  it("unlinks a dev plugin from its row menu once confirmed and clears the selection", async () => {
    const store = makeStore({ selectedId: "devtool" });
    renderScreen(store);

    const menu = await openRowMenu("devtool");
    fireEvent.click(within(menu).getByText(i18n.t("plugins.unlink")));

    await waitFor(() =>
      expect(store.getState().confirmationDialog.open).toBe(true)
    );
    const dialog = store.getState().confirmationDialog;
    expect(dialog.title).toBe(
      i18n.t("plugins.unlink.title", { name: "devtool" })
    );
    expect(dialog.confirmButtonText).toBe(i18n.t("plugins.unlink.confirm"));
    expect(dialog.confirmButtonVariant).toBe("critical");
    expect(api.pluginMgmtUnlinkDev).not.toHaveBeenCalled();

    // The refetched snapshot no longer carries the plugin, which is what
    // drops the selection.
    api.pluginMgmtList.mockResolvedValue([ALPHA, BETA, CORE]);
    await act(async () => {
      dialog.onConfirm?.();
    });

    await waitFor(() =>
      expect(api.pluginMgmtUnlinkDev).toHaveBeenCalledWith("devtool")
    );
    await waitFor(() =>
      expect(store.getState().pluginsScreen.selectedId).toBeNull()
    );
    expect(document.querySelector('[data-plugin-id="devtool"]')).toBeNull();
    expect(screen.queryByTestId("plugin-detail-pane")).toBeNull();
    expect(screen.getByText(i18n.t("plugins.selectPrompt"))).toBeTruthy();
  });

  it("leaves a dev link in place when the unlink confirmation is cancelled", async () => {
    const store = makeStore({ selectedId: "devtool" });
    renderScreen(store);

    const menu = await openRowMenu("devtool");
    fireEvent.click(within(menu).getByText(i18n.t("plugins.unlink")));

    await waitFor(() =>
      expect(store.getState().confirmationDialog.open).toBe(true)
    );
    await act(async () => {
      store.getState().confirmationDialog.onCancel?.();
    });

    expect(api.pluginMgmtUnlinkDev).not.toHaveBeenCalled();
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
    expect(store.getState().pluginsScreen.selectedId).toBe("devtool");
    expect(getRow("devtool")).toBeTruthy();
  });

  it("offers Unlink in the detail pane for a dev link, Uninstall for a user plugin", async () => {
    renderScreen(makeStore({ selectedId: "devtool" }));
    const pane = screen.getByTestId("plugin-detail-pane");
    const actions = screen.getByTestId("plugin-detail-actions");

    expect(
      within(actions)
        .getAllByRole("button")
        .map((button) => button.textContent)
    ).toEqual([
      i18n.t("plugins.reveal"),
      i18n.t("plugins.disable"),
      i18n.t("plugins.unlink"),
    ]);
    // The source tag already reads "Development"; the pane does not repeat it.
    expect(within(pane).getAllByText("Development")).toHaveLength(1);

    fireEvent.click(getRow("alpha"));

    expect(within(pane).getByText(i18n.t("plugins.uninstall"))).toBeTruthy();
    expect(within(pane).queryByText(i18n.t("plugins.unlink"))).toBeNull();
    await screen.findByText("Alpha README");
  });

  it("unlinks from the detail pane through the confirmation dialog", async () => {
    const store = makeStore({ selectedId: "devtool" });
    renderScreen(store);

    fireEvent.click(
      within(screen.getByTestId("plugin-detail-pane")).getByText(
        i18n.t("plugins.unlink")
      )
    );

    await waitFor(() =>
      expect(store.getState().confirmationDialog.open).toBe(true)
    );
    expect(api.pluginMgmtUnlinkDev).not.toHaveBeenCalled();

    await act(async () => {
      store.getState().confirmationDialog.onConfirm?.();
    });

    await waitFor(() =>
      expect(api.pluginMgmtUnlinkDev).toHaveBeenCalledWith("devtool")
    );
  });

  it("enables a disabled plugin from its row menu", async () => {
    renderScreen(makeStore());

    const menu = await openRowMenu("beta");
    fireEvent.click(within(menu).getByText(i18n.t("plugins.enable")));

    await waitFor(() =>
      expect(api.pluginMgmtEnable).toHaveBeenCalledWith("beta")
    );
  });

  it("keeps the screen open when Escape only dismisses a row menu", async () => {
    const store = makeStore();
    renderScreen(store);

    const menu = await openRowMenu("core");
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    expect(store.getState().pluginsScreen.open).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("disables and enables from the detail-pane buttons", async () => {
    const store = makeStore({ selectedId: "core" });
    renderScreen(store);
    const pane = screen.getByTestId("plugin-detail-pane");

    fireEvent.click(within(pane).getByText(i18n.t("plugins.disable")));
    await waitFor(() =>
      expect(api.pluginMgmtDisable).toHaveBeenCalledWith("core")
    );
    await waitFor(() => expect(api.pluginMgmtList).toHaveBeenCalledTimes(1));

    fireEvent.click(getRow("beta"));
    fireEvent.click(within(pane).getByText(i18n.t("plugins.enable")));
    await waitFor(() =>
      expect(api.pluginMgmtEnable).toHaveBeenCalledWith("beta")
    );
    await waitFor(() => expect(api.pluginMgmtList).toHaveBeenCalledTimes(2));
  });

  it("disables both toggle controls for a plugin whose toggle is in flight", async () => {
    renderScreen(makeStore({ selectedId: "beta", pendingToggleIds: ["beta"] }));

    const paneToggle = within(screen.getByTestId("plugin-detail-pane"))
      .getByText(i18n.t("plugins.enable"))
      .closest("button");
    expect(paneToggle?.disabled).toBe(true);

    const betaMenu = await openRowMenu("beta");
    expect(
      within(betaMenu)
        .getByText(i18n.t("plugins.enable"))
        .closest('[role="menuitem"]')
        ?.getAttribute("aria-disabled")
    ).toBe("true");

    fireEvent.keyDown(betaMenu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    // The flag is per plugin: every other row's toggle stays live.
    const alphaMenu = await openRowMenu("alpha");
    expect(
      within(alphaMenu)
        .getByText(i18n.t("plugins.disable"))
        .closest('[role="menuitem"]')
        ?.hasAttribute("aria-disabled")
    ).toBe(false);
  });

  // The test above reads the attributes; this one drives the controls, so the
  // handler guards behind them are covered too. Either layer alone satisfies
  // the behaviour that matters: no second request for the same plugin.
  it("sends nothing when either toggle control is activated while the toggle is in flight", async () => {
    const store = makeStore({
      selectedId: "beta",
      pendingToggleIds: ["beta"],
    });
    renderScreen(store);

    fireEvent.click(paneButton(i18n.t("plugins.enable")));
    await flushMutations();

    expect(api.pluginMgmtEnable).not.toHaveBeenCalled();
    expect(api.pluginMgmtDisable).not.toHaveBeenCalled();

    const menu = await openRowMenu("beta");
    const item = within(menu)
      .getByText(i18n.t("plugins.enable"))
      .closest('[role="menuitem"]');
    if (!(item instanceof HTMLElement)) throw new Error("no toggle menu item");

    // Both routes into the item: the click the pointer would send and the
    // Enter a keyboard user on the focused item would.
    fireEvent.click(item);
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.keyUp(item, { key: "Enter" });
    await flushMutations();

    expect(api.pluginMgmtEnable).not.toHaveBeenCalled();
    expect(api.pluginMgmtDisable).not.toHaveBeenCalled();
    // Nothing was dispatched, so the request already in flight is still the
    // only one, and no refetch was queued behind it.
    expect(store.getState().pluginsScreen.pendingToggleIds).toEqual(["beta"]);
    expect(api.pluginMgmtList).not.toHaveBeenCalled();
  });

  it("opens the confirmation dialog when Uninstall is chosen", async () => {
    const store = makeStore({ selectedId: "alpha" });
    renderScreen(store);
    const pane = screen.getByTestId("plugin-detail-pane");
    await screen.findByText("Alpha README");

    fireEvent.click(within(pane).getByText(i18n.t("plugins.uninstall")));

    expect(store.getState().confirmationDialog.open).toBe(true);
    expect(api.pluginMgmtUninstall).not.toHaveBeenCalled();
  });

  it("moves focus to the close button and closes on Escape", () => {
    const store = makeStore();
    renderScreen(store);

    expect(document.activeElement).toBe(
      screen.getByTestId("plugins-close-button")
    );

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    expect(store.getState().pluginsScreen.open).toBe(false);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays mounted on Escape and disables the close button while installs are running", () => {
    const store = makeStore({
      install: { ...initialStateValue.install, open: true, running: true },
    });
    renderScreen(store);

    const close = screen.getByTestId("plugins-close-button");
    expect((close as HTMLButtonElement).disabled).toBe(true);

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.click(close);

    expect(store.getState().pluginsScreen.open).toBe(true);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("returns focus to the Settings trigger after closing", async () => {
    const store = configureStore({
      reducer: {
        pluginsScreen: pluginsScreenReducer,
        confirmationDialog: confirmationDialogReducer,
        updates: updatesReducer,
        observability: observabilityReducer,
      },
      preloadedState: {
        pluginsScreen: { ...initialStateValue, records: RECORDS },
        updates: updatesInitialState,
      },
      middleware: (getDefaultMiddleware) =>
        getDefaultMiddleware({ serializableCheck: false }),
    });
    render(
      <Provider store={store}>
        <I18nextProvider i18n={i18n}>
          <SettingsMenuConnected />
          <PluginsScreenConnected />
        </I18nextProvider>
      </Provider>
    );

    const trigger = await screen.findByTestId("settings-menu-button");
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByText(i18n.t("settings.menu.plugins")));
    await waitFor(() => expect(store.getState().pluginsScreen.open).toBe(true));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByTestId("plugins-close-button")
      )
    );

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });

    await waitFor(() => expect(document.activeElement).toBe(trigger), {
      timeout: 3000,
    });
  });

  it("closes from the X button", () => {
    const store = makeStore();
    renderScreen(store);

    fireEvent.click(screen.getByTestId("plugins-close-button"));

    expect(store.getState().pluginsScreen.open).toBe(false);
  });

  it("shows no search box when no plugins are installed", () => {
    renderScreen(makeStore({ records: [] }));

    expect(
      screen.queryByPlaceholderText(i18n.t("plugins.search.placeholder"))
    ).toBeNull();
  });

  it("refreshes the list and opens the install modal from the header", async () => {
    const store = makeStore();
    renderScreen(store);

    fireEvent.click(
      screen.getByRole("button", { name: i18n.t("plugins.refresh") })
    );
    expect(api.pluginMgmtList).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(store.getState().pluginsScreen.listStatus).toBe("loaded")
    );

    fireEvent.click(screen.getByTestId("plugins-add-button"));
    expect(store.getState().pluginsScreen.install.open).toBe(true);
  });

  it("surfaces a failed row mutation as a dismissable banner above the list", async () => {
    api.pluginMgmtDisable.mockRejectedValue(
      new Error(
        "Error invoking remote method 'plugin-mgmt:disable': Error: not installed"
      )
    );
    const store = makeStore();
    renderScreen(store);

    const menu = await openRowMenu("alpha");
    fireEvent.click(within(menu).getByText(i18n.t("plugins.disable")));

    const banner = await screen.findByTestId("plugins-mutation-error");
    expect(banner.textContent).toContain("alpha: not installed");
    expect(banner.textContent).not.toContain("invoking remote method");
    // The rejection also releases the toggle, so a retry is possible.
    expect(store.getState().pluginsScreen.pendingToggleIds).toEqual([]);

    const list = screen.getByRole("list", {
      name: i18n.t("plugins.aria.list"),
    });
    expect(
      banner.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const dismiss = within(banner).getByRole("button", {
      name: i18n.t("plugins.aria.dismissError"),
    });
    dismiss.focus();
    expect(document.activeElement).toBe(dismiss);

    fireEvent.click(dismiss);

    expect(screen.queryByTestId("plugins-mutation-error")).toBeNull();
    expect(store.getState().pluginsScreen.mutationError).toBeNull();
    // Dismissing removed the focused element; focus must stay in the screen.
    expect(document.activeElement).toBe(
      screen.getByTestId("plugins-close-button")
    );
  });

  // The release matters as much as the lock: a toggle that stayed disabled
  // after its request settled would leave the plugin stuck at its old state.
  it("releases both toggle controls after a failed toggle settles", async () => {
    api.pluginMgmtDisable.mockRejectedValue(
      new Error(
        "Error invoking remote method 'plugin-mgmt:disable': Error: not installed"
      )
    );
    const store = makeStore({ selectedId: "alpha" });
    renderScreen(store);
    await screen.findByText("Alpha README");

    fireEvent.click(paneButton(i18n.t("plugins.disable")));

    await waitFor(() =>
      expect(api.pluginMgmtDisable).toHaveBeenCalledWith("alpha")
    );
    await screen.findByTestId("plugins-mutation-error");
    expect(store.getState().pluginsScreen.pendingToggleIds).toEqual([]);

    // The snapshot never arrived, so the label is still Disable; only the
    // disabled flag should have changed back.
    expect(paneButton(i18n.t("plugins.disable")).disabled).toBe(false);
    expect(
      await rowMenuItemDisabled("alpha", i18n.t("plugins.disable"))
    ).not.toBe("true");
  });

  // The mocked refetch returns the same records, so the label stays Disable
  // here; what is being read is the disabled flag either side of the request.
  it("releases both toggle controls after a successful toggle settles", async () => {
    const store = makeStore({ selectedId: "core" });
    renderScreen(store);

    fireEvent.click(paneButton(i18n.t("plugins.disable")));

    await waitFor(() =>
      expect(api.pluginMgmtDisable).toHaveBeenCalledWith("core")
    );
    await waitFor(() =>
      expect(store.getState().pluginsScreen.pendingToggleIds).toEqual([])
    );

    expect(paneButton(i18n.t("plugins.disable")).disabled).toBe(false);
    expect(
      await rowMenuItemDisabled("core", i18n.t("plugins.disable"))
    ).not.toBe("true");
  });

  it("clears the banner once the next mutation succeeds", async () => {
    const store = makeStore({
      mutationError: { pluginId: "beta", message: "not installed" },
    });
    renderScreen(store);
    expect(screen.getByTestId("plugins-mutation-error")).toBeTruthy();

    const menu = await openRowMenu("beta");
    fireEvent.click(within(menu).getByText(i18n.t("plugins.enable")));

    await waitFor(() =>
      expect(api.pluginMgmtEnable).toHaveBeenCalledWith("beta")
    );
    await waitFor(() =>
      expect(screen.queryByTestId("plugins-mutation-error")).toBeNull()
    );
  });
});

// Mirrors the component's own tab-order query so the edges are derived from
// the rendered DOM rather than pinned to ids; each test also names the element
// it expects to find at the edge it exercises.
const TABBABLE_SELECTOR =
  "a[href], button, input, select, textarea, [tabindex]";

// The root has to be passed in while an overlay is open: react-aria hides the
// rest of the page with aria-hidden, which takes the dialog out of reach of
// getByRole.
const tabbableInDialog = (root: HTMLElement = screen.getByRole("dialog")) =>
  Array.from(root.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) => element.tabIndex >= 0 && !element.hasAttribute("disabled")
  );

// A row's cog lives behind the lazy react-aria provider EDSProvider loads
// without `noI18nProvider`, so it is only in the tab order once that resolves.
const findRowMenuButton = (id: string) =>
  within(getRow(id)).findByRole("button", { name: i18n.t("plugins.actions") });

describe("PluginsScreenConnected — list column resize", () => {
  const getHandle = () =>
    screen.getByRole("separator", {
      name: i18n.t("plugins.aria.resizeList"),
    });

  const getListColumn = () => {
    const column = getHandle().parentElement!;
    column.getBoundingClientRect = () =>
      ({ left: 0, width: parseFloat(column.style.width) || 382 }) as DOMRect;
    return column;
  };

  beforeEach(() => {
    resetResizableSessionSizes();
    window.innerWidth = 1200;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
  });

  it("restores the saved list width when the screen opens", async () => {
    api.loadAppSettings.mockResolvedValue({ pluginsScreenSidebarWidth: 450 });
    renderScreen(makeStore());

    await waitFor(() => expect(getListColumn().style.width).toBe("450px"));
  });

  it("drags the list column within its bounds and saves the width on release", async () => {
    api.loadAppSettings.mockResolvedValue({ theme: "dark" });
    renderScreen(makeStore());
    await flushMutations();
    const column = getListColumn();
    const handle = getHandle();

    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 100 });
    expect(column.style.width).toBe("360px");
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 1100 });
    expect(column.style.width).toBe("600px");
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 500 });
    expect(api.saveAppSettings).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });

    expect(api.saveAppSettings).toHaveBeenCalledWith({
      pluginsScreenSidebarWidth: 500,
    });
  });

  it("keeps the width chosen this session when the screen is reopened", async () => {
    const view = renderScreen(makeStore());
    await flushMutations();
    getListColumn();
    const handle = getHandle();
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    await act(async () => {
      fireEvent.keyUp(handle, { key: "ArrowRight" });
    });
    view.unmount();

    api.loadAppSettings.mockResolvedValue({});
    renderScreen(makeStore());

    expect(getListColumn().style.width).toBe("398px");
  });
});

describe("PluginsScreenConnected — focus wrap", () => {
  it("wraps Tab on the last control round to the first", async () => {
    renderScreen(makeStore());
    const lastRowMenu = await findRowMenuButton("devtool");
    const tabbable = tabbableInDialog();
    const first = tabbable[0];
    const resizeHandle = screen.getByRole("separator", {
      name: i18n.t("plugins.aria.resizeList"),
    });

    expect(first).toBe(screen.getByTestId("plugins-add-button"));
    expect(tabbable.slice(-2)).toEqual([lastRowMenu, resizeHandle]);

    const notPrevented = fireEvent.keyDown(resizeHandle, { key: "Tab" });

    expect(notPrevented).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it("wraps Shift+Tab on the first control round to the last, in the detail pane", async () => {
    renderScreen(makeStore({ selectedId: "alpha" }));
    await screen.findByText("Alpha README");
    await findRowMenuButton("devtool");
    const tabbable = tabbableInDialog();
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];
    const paneButtons = within(
      screen.getByTestId("plugin-detail-actions")
    ).getAllByRole("button");

    expect(first).toBe(screen.getByTestId("plugins-add-button"));
    expect(last).toBe(paneButtons[paneButtons.length - 1]);
    expect(last.textContent).toBe(i18n.t("plugins.uninstall"));

    const notPrevented = fireEvent.keyDown(first, {
      key: "Tab",
      shiftKey: true,
    });

    expect(notPrevented).toBe(false);
    expect(document.activeElement).toBe(last);
  });

  it("leaves Tab on a control in the middle of the screen to the browser", async () => {
    renderScreen(makeStore());
    await findRowMenuButton("devtool");
    const close = screen.getByTestId("plugins-close-button");
    expect(document.activeElement).toBe(close);

    const notPrevented = fireEvent.keyDown(
      screen.getByRole("button", { name: i18n.t("plugins.refresh") }),
      { key: "Tab" }
    );

    expect(notPrevented).toBe(true);
    expect(document.activeElement).toBe(close);
  });

  it("wraps Tab and Shift+Tab on the dialog itself into the screen", async () => {
    renderScreen(makeStore());
    await findRowMenuButton("devtool");
    const root = screen.getByRole("dialog");
    const tabbable = tabbableInDialog();
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];

    root.focus();
    expect(document.activeElement).toBe(root);
    expect(fireEvent.keyDown(root, { key: "Tab", shiftKey: true })).toBe(false);
    expect(document.activeElement).toBe(last);

    root.focus();
    expect(fireEvent.keyDown(root, { key: "Tab" })).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it("wraps Tab from a focused non-tabbable node after the last control", async () => {
    renderScreen(makeStore({ selectedId: "alpha" }));
    const beyondLast = await screen.findByText("Alpha README");
    await findRowMenuButton("devtool");
    const tabbable = tabbableInDialog();
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];

    expect(
      last.compareDocumentPosition(beyondLast) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    // Programmatic focus on a node the tab order skips — it is neither the
    // first nor the last tab stop, so only a document-order check catches it.
    beyondLast.setAttribute("tabindex", "-1");
    beyondLast.focus();
    expect(document.activeElement).toBe(beyondLast);

    const notPrevented = fireEvent.keyDown(beyondLast, { key: "Tab" });

    expect(notPrevented).toBe(false);
    expect(document.activeElement).toBe(first);
  });

  it("wraps Shift+Tab from a focused non-tabbable node before the first control", async () => {
    renderScreen(makeStore());
    await findRowMenuButton("devtool");
    const tabbable = tabbableInDialog();
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];
    const beforeFirst = screen.getByText(i18n.t("plugins.title"));

    expect(
      beforeFirst.compareDocumentPosition(first) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    beforeFirst.setAttribute("tabindex", "-1");
    beforeFirst.focus();
    expect(document.activeElement).toBe(beforeFirst);

    const notPrevented = fireEvent.keyDown(beforeFirst, {
      key: "Tab",
      shiftKey: true,
    });

    expect(notPrevented).toBe(false);
    expect(document.activeElement).toBe(last);
  });

  it("leaves a Tab inside a portaled row menu to the overlay that owns it", async () => {
    renderScreen(makeStore());
    const root = screen.getByRole("dialog");
    await findRowMenuButton("devtool");
    const menu = await openRowMenu("alpha");
    const items = within(menu).getAllByRole("menuitem");
    const tabbable = tabbableInDialog(root);
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];

    fireEvent.keyDown(items[0], { key: "Tab", shiftKey: true });
    expect(document.activeElement).not.toBe(last);

    fireEvent.keyDown(items[items.length - 1], { key: "Tab" });
    expect(document.activeElement).not.toBe(first);
  });

  it("wraps while an install is running, where Escape is a no-op", () => {
    const store = makeStore({
      records: [],
      install: { ...initialStateValue.install, open: true, running: true },
    });
    renderScreen(store);
    const tabbable = tabbableInDialog();
    const first = tabbable[0];
    const last = tabbable[tabbable.length - 1];

    expect(first).toBe(screen.getByTestId("plugins-add-button"));
    expect(tabbable.slice(-2)).toEqual([
      screen.getByRole("button", { name: i18n.t("plugins.hideDisabled") }),
      screen.getByRole("separator", {
        name: i18n.t("plugins.aria.resizeList"),
      }),
    ]);

    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(false);

    expect(document.activeElement).toBe(first);
    expect(store.getState().pluginsScreen.open).toBe(true);
  });
});

// Radix mounts a tooltip only while it is open and describes its trigger for
// exactly that long, so the copy is read back through aria-describedby. Role
// alone is ambiguous: focusing the close button on open leaves the header's
// own tooltip mounted. The pointer event is dispatched on the visible label
// and bubbles to the tag, which is the element Radix listens on.
const expectTagTooltip = async (
  scope: HTMLElement,
  tagLabel: string,
  tooltipCopy: string
) => {
  const label = within(scope).getByText(tagLabel);
  fireEvent.pointerMove(label);

  await waitFor(
    () => expect(label.closest("[aria-describedby]")).not.toBeNull(),
    { timeout: 3000 }
  );
  const tooltipId =
    label.closest("[aria-describedby]")?.getAttribute("aria-describedby") ?? "";

  expect(document.getElementById(tooltipId)?.textContent).toBe(tooltipCopy);
};

const expectDevTagTooltip = (scope: HTMLElement) =>
  expectTagTooltip(scope, "Development", i18n.t("plugins.tag.dev.tooltip"));

const expectRestartTagTooltip = (scope: HTMLElement) =>
  expectTagTooltip(
    scope,
    "Restart to apply",
    i18n.t("plugins.tag.restart.tooltip")
  );

describe("PluginsScreenConnected — Development tag tooltip", () => {
  it("explains the Development tag on a row", async () => {
    renderScreen(makeStore());

    await expectDevTagTooltip(getRow("devtool"));
  });

  it("explains the Development source tag in the detail pane", async () => {
    renderScreen(makeStore({ selectedId: "devtool" }));

    await expectDevTagTooltip(screen.getByTestId("plugin-detail-pane"));
  });
});

describe("PluginsScreenConnected — Restart to apply tag tooltip", () => {
  it("explains the Restart to apply tag on a row", async () => {
    renderScreen(makeStore());

    await expectRestartTagTooltip(getRow("beta"));
  });

  it("explains the Restart to apply tag in the detail pane", async () => {
    renderScreen(makeStore({ selectedId: "beta" }));

    await expectRestartTagTooltip(screen.getByTestId("plugin-detail-pane"));
  });
});

describe("PluginsScreenConnected — search", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const searchBox = () =>
    screen.getByPlaceholderText(
      i18n.t("plugins.search.placeholder")
    ) as HTMLInputElement;

  const type = (value: string) =>
    act(() => {
      fireEvent.change(searchBox(), { target: { value } });
    });

  const listedIds = () =>
    Array.from(document.querySelectorAll("[data-plugin-id]")).map((row) =>
      row.getAttribute("data-plugin-id")
    );

  it("narrows the list by id once the debounce elapses", () => {
    renderScreen(makeStore());
    expect(listedIds()).toEqual(["alpha", "beta", "core", "devtool"]);

    type("ALP");
    expect(searchBox().value).toBe("ALP");
    expect(listedIds()).toHaveLength(4);

    act(() => vi.advanceTimersByTime(299));
    expect(listedIds()).toHaveLength(4);

    act(() => vi.advanceTimersByTime(1));
    expect(listedIds()).toEqual(["alpha"]);
  });

  it("matches on the description as well as the id", () => {
    renderScreen(makeStore());

    type("dev desc");
    act(() => vi.advanceTimersByTime(300));

    expect(listedIds()).toEqual(["devtool"]);
  });

  it("combines with the hide-disabled filter", () => {
    renderScreen(makeStore({ hideDisabled: true }));

    type("e");
    act(() => vi.advanceTimersByTime(300));

    expect(listedIds()).toEqual(["alpha", "core", "devtool"]);
  });

  it("shows a no-matches message naming the trimmed query", () => {
    renderScreen(makeStore());

    type("  zzz ");
    act(() => vi.advanceTimersByTime(300));

    expect(listedIds()).toEqual([]);
    expect(
      screen.getByText(i18n.t("plugins.search.noResults", { query: "zzz" }))
    ).toBeTruthy();
    expect(screen.queryByText(i18n.t("plugins.empty"))).toBeNull();
  });

  it("restores the list the moment the clear button is pressed", () => {
    renderScreen(makeStore());

    type("core");
    act(() => vi.advanceTimersByTime(300));
    expect(listedIds()).toEqual(["core"]);

    act(() => {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("plugins.search.clear") })
      );
    });

    expect(searchBox().value).toBe("");
    expect(listedIds()).toEqual(["alpha", "beta", "core", "devtool"]);
  });

  it("drops a pending query when cleared before the debounce fires", () => {
    renderScreen(makeStore());

    type("core");
    act(() => {
      fireEvent.click(
        screen.getByRole("button", { name: i18n.t("plugins.search.clear") })
      );
    });
    act(() => vi.advanceTimersByTime(300));

    expect(listedIds()).toHaveLength(4);
  });

  it("starts with an empty search on every open", () => {
    const store = makeStore();
    renderScreen(store);

    type("core");
    act(() => vi.advanceTimersByTime(300));
    expect(listedIds()).toEqual(["core"]);

    act(() => {
      fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    });
    act(() => {
      store.dispatch(openPluginsScreen());
    });

    expect(searchBox().value).toBe("");
    expect(listedIds()).toHaveLength(4);
  });
});
