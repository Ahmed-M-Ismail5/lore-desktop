// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// The rendered half of the reload contract: the unit suite asserts on the
// contribution registry, this one mounts the host surfaces that read it — an
// OverridableSlot, the repository-tabs selector, and PluginPageHost's
// keep-alive page mount — so a regression that empties the DOM fails here even
// when the registry bookkeeping looks right.
//
// The trap it guards: main's reload emits an unlabelled `unload` push right
// after the reasoned deactivation, so retained contributions must be dropped
// only by the replacement's commit or by an unreasoned deactivation.

import {
  PluginDataStoreContext,
  PluginIdContext,
} from "@lore-vcs/desktop-plugins-sdk/internal";
import { definePluginRenderer } from "@lore-vcs/desktop-plugins-sdk/renderer";
import { configureStore } from "@reduxjs/toolkit";
import { OverridableSlot } from "@renderer/components/plugins/OverridableSlot";
import { PluginPageHost } from "@renderer/components/plugins/PluginPageHost";
import { PluginPageRoute } from "@renderer/components/plugins/PluginPageRoute";
import { __resetLazyPluginSurfaceCacheForTests } from "@renderer/components/plugins/PluginSurfaceRenderer";
import { ipcEvent } from "@shared/ipcEvents";
import { act, render, screen, within } from "@testing-library/react";
import {
  useContext,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
} from "react";
import { Provider } from "react-redux";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useRepositoryTabs } from "../../state/selectors/repositoryTabsSelector";
import pluginContributionsReducer from "../../state/slices/pluginContributionsSlice";
import {
  contributionRegistry,
  __resetContributionRegistryForTests,
} from "../contributionRegistry";
import { __resetPluginBridgeRegistryForTests } from "../pluginBridgeRegistry";
import { __resetPluginDataStoreRegistryForTests } from "../pluginDataStoreRegistry";
import { __resetPluginPortRegistryForTests } from "../pluginPortRegistry";
import { __resetRendererEntryRegistryForTests } from "../rendererEntryRegistry";
import { RendererPluginRuntime } from "../RendererPluginRuntime";
import { importRendererEntry, setRendererImport } from "./rendererImportSeam";

import type { RepositoryTabsSelectorArgs } from "../../state/selectors/repositoryTabsSelector";
import type { ContributionEntry } from "../contributionRegistry";
import type { RendererIpcBridge } from "../RendererPluginRuntime";
import type { RendererRegistrar } from "@lore-vcs/desktop-plugins-sdk/renderer";
import type { ReactElement } from "react";

// OverridableSlot logs unreachable-null contributions through electron-log,
// which has no jsdom-safe default export.
vi.mock("electron-log", () => {
  const fns = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { default: fns, ...fns };
});

vi.mock("../pluginPathRegistry", () => ({
  getPluginPath: (id: string) => `/mock/path/${id}`,
  setPluginPaths: vi.fn(),
  setPluginPath: vi.fn(),
  removePluginPath: vi.fn(),
}));

const PLUGIN = "@test/reload";
const RENDERER = "dist/renderer.js";
const PLUGIN_PATH = "/abs/p";
const SLOT = "toolbar.right";
const PAGE_TAG = "page:hello";
const SCOPE = "repository-tabs";
// The route PluginPageRoute matches for PAGE_TAG's page, with PLUGIN encoded
// the way NavigationTabs builds the link.
const PAGE_ROUTE = "/repository/repo-1/page/%40test%2Freload/hello";
// Distinct from every chip's text so a frame containing a chip cannot satisfy
// the tab assertion by substring.
const TAB_LABEL = "Hello Tab";
// PluginErrorBoundary's fallback. Its presence means the kept subtree stopped
// being able to render.
const FAILED = "[Plugin failed]";

// ---------------------------------------------------------------------------
// Fixture UI
// ---------------------------------------------------------------------------

// A data-using contribution: it reads through its per-plugin store, so it
// cannot render without one — which is how the DOM shows whether the data
// plane survived underneath the retained UI. This is what useBridge() does for
// the bridge; the bridge is legitimately null between a teardown and the
// replacement's activation, so the store is the signal that must hold.
function chipWith(text: string): () => ReactElement {
  return function Chip(): ReactElement {
    const pluginId = useContext(PluginIdContext);
    const store = useContext(PluginDataStoreContext);
    if (!pluginId || !store) {
      throw new Error("no per-plugin data store in context");
    }
    return <span data-testid="chip">{text}</span>;
  };
}

const ChipV1 = chipWith("Hello v1");
const ChipV2 = chipWith("Hello v2");
const ChipV3 = chipWith("Hello v3");

function provideChipAndPage(
  chip: () => ReactElement
): (reg: RendererRegistrar<never>) => undefined {
  return (reg) => {
    reg.provide(SLOT, chip, { mode: "append" });
    reg.provide(PAGE_TAG, chip, {
      nav: { scope: SCOPE, label: TAB_LABEL, icon: "GitIcon" },
    });
    return undefined;
  };
}

function subscribeSlot(onChange: () => void): () => void {
  const disposable = contributionRegistry.subscribe(SLOT, onChange);
  return () => disposable.dispose();
}

function getSlotSnapshot(): readonly ContributionEntry[] {
  return contributionRegistry.get(SLOT);
}

function subscribePages(onChange: () => void): () => void {
  const disposable = contributionRegistry.subscribePages(SCOPE, onChange);
  return () => disposable.dispose();
}

function getPagesSnapshot(): readonly ContributionEntry[] {
  return contributionRegistry.getPages(SCOPE);
}

// Committed DOM text, one entry per render pass in which the slot or the
// page set changed. The probe subscribes to the same two stores the host
// surfaces do, so it commits in the same React pass — an empty frame for
// either shows up here.
const domFrames: string[] = [];

function DomProbe(): null {
  const entries = useSyncExternalStore(subscribeSlot, getSlotSnapshot);
  const pages = useSyncExternalStore(subscribePages, getPagesSnapshot);
  useEffect(() => {
    domFrames.push(document.body.textContent ?? "");
  }, [entries, pages]);
  return null;
}

// Same idea for the page surface, but recorded from a LAYOUT effect: React
// has applied that commit's DOM mutations and has not yet run
// PluginPageHost's pruning effect, so a frame the host left empty is visible
// here rather than papered over by the follow-up commit.
const pageFrames: string[] = [];

function PageDomProbe(): null {
  const pages = useSyncExternalStore(subscribePages, getPagesSnapshot);
  useLayoutEffect(() => {
    pageFrames.push(document.body.textContent ?? "");
  }, [pages]);
  return null;
}

function pageBodyWith(text: string): () => ReactElement {
  return function PageBody(): ReactElement {
    return <div data-testid="page-body">{text}</div>;
  };
}

const PageV1 = pageBodyWith("page v1");
const PageV2 = pageBodyWith("page v2");

// A keep-alive page and nothing else, so the page surface is the only thing
// the reload can change.
function provideKeepAlivePage(
  body: () => ReactElement
): (reg: RendererRegistrar<never>) => undefined {
  return (reg) => {
    reg.provide(PAGE_TAG, body, {
      nav: { scope: SCOPE, label: TAB_LABEL, icon: "GitIcon" },
      keepAlive: true,
    });
    return undefined;
  };
}

// Lifted from tabViewContributions.integration.test.tsx: the built-in tabs need
// every field, and resolveIcon keeps @epicgames/eds-react out of this suite.
const selectorArgs: RepositoryTabsSelectorArgs = {
  repoId: "repo-1",
  branchName: "main",
  fileBrowserIcon: null,
  revisionsIcon: null,
  branchesIcon: null,
  fileBrowserLabel: "File Browser",
  revisionsLabel: "Revisions",
  branchesLabel: "Branches",
  fileBrowserPath: "/repository/repo-1/files-browser/tree/main/",
  revisionsPath: "/repository/repo-1/revisions",
  branchesPath: "/repository/repo-1/branches",
  branchesViewLabel: "List view",
  branchesViewDescription: "Displays branches as a list",
  resolveIcon: () => null,
};

// The page declares no nav.contributesTo, so it becomes its own tab group.
function TabLabels(): ReactElement {
  const groups = useRepositoryTabs(selectorArgs);
  return (
    <ul data-testid="tabs">
      {groups.map((group) => (
        <li key={group.id}>{group.label}</li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let ipc: RendererIpcBridge;

function makeIpc(): RendererIpcBridge {
  return {
    invoke: vi.fn().mockResolvedValue({
      activePlugins: [],
      pluginPaths: {},
      installedPlugins: [],
    }),
    send: vi.fn(),
    on: vi.fn().mockReturnValue(() => {}),
    off: vi.fn(),
  };
}

async function boot() {
  const runtime = new RendererPluginRuntime({
    ipcRenderer: ipc,
    importRendererEntry,
  });
  const store = configureStore({
    reducer: { pluginContributions: pluginContributionsReducer },
    middleware: (gdm) => gdm().concat(runtime.middlewares),
  });
  runtime.bindStore(store);
  await runtime.start();
  return { runtime, store };
}

type BootedStore = Awaited<ReturnType<typeof boot>>["store"];

function renderHost(store: BootedStore) {
  return render(
    <Provider store={store}>
      <OverridableSlot tag={SLOT} />
      <TabLabels />
      <DomProbe />
    </Provider>
  );
}

// The page half of the same host: PluginPageHost owns a keep-alive page's
// mount, and PluginPageRoute is what registers it.
function renderPageHost(store: BootedStore) {
  return render(
    <Provider store={store}>
      <MemoryRouter initialEntries={[PAGE_ROUTE]}>
        <PluginPageHost>
          <PageDomProbe />
          <Routes>
            <Route
              path="/repository/:repositoryId/page/:pluginId/:pageId"
              element={<PluginPageRoute />}
            />
          </Routes>
        </PluginPageHost>
      </MemoryRouter>
    </Provider>
  );
}

function makeEntry(
  register: (reg: RendererRegistrar<never>) => undefined
): ReturnType<typeof definePluginRenderer> {
  return definePluginRenderer(() => ({ register }));
}

function chipModule(chip: () => ReactElement): { default: unknown } {
  return { default: makeEntry(provideChipAndPage(chip)) };
}

function pageModule(body: () => ReactElement): { default: unknown } {
  return { default: makeEntry(provideKeepAlivePage(body)) };
}

// Hands out one queued outcome per import, in push order: a module object
// resolves, an Error rejects the way a broken rebuild does.
function importQueue(items: readonly unknown[]): () => Promise<unknown> {
  const queue = [...items];
  return () => {
    const next = queue.shift();
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  };
}

function pushEntryMessage(payload: unknown): void {
  const calls = vi.mocked(ipc.on).mock.calls;
  const call = calls.find(
    ([channel]) => channel === ipcEvent.PLUGIN_RENDERER_ENTRY
  );
  if (!call) {
    throw new Error("PLUGIN_RENDERER_ENTRY listener was never installed");
  }
  call[1](payload);
}

function pushEntry(action: string, generation: number): void {
  pushEntryMessage({
    pluginId: PLUGIN,
    action,
    renderer: RENDERER,
    pluginPath: PLUGIN_PATH,
    generation,
  });
}

// The bridge and data-store registries notify synchronously, so each of these
// dispatches re-renders the mounted contributions.
function dispatch(
  store: BootedStore,
  action: { type: string; payload: unknown }
): void {
  act(() => {
    store.dispatch(action);
  });
}

function retireForReload(store: BootedStore, generation: number): void {
  dispatch(store, {
    type: "plugins/deactivated",
    payload: { pluginId: PLUGIN, reason: "reload" },
  });
  pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation });
}

function announceAndActivate(store: BootedStore, epoch: number): void {
  dispatch(store, {
    type: "plugins/accessAnnounce",
    payload: { pluginId: PLUGIN, access: [], epoch },
  });
  dispatch(store, {
    type: "plugins/activated",
    payload: {
      pluginId: PLUGIN,
      access: [],
      version: "0.1.0",
      source: "dev" as const,
      trust: "unsigned" as const,
      epoch,
    },
  });
}

// setTimeout(0) rather than a fixed number of microtask hops: the entry chain
// awaits an unknown number of times (teardown, then the import, then the
// commit), and a macrotask turn drains them all. No fake timers here.
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

// Unmount before shutdown: shutdown disposes the per-plugin stores, and a
// still-mounted chip would re-render without one.
async function teardownHost(
  runtime: RendererPluginRuntime,
  view: { unmount: () => void }
): Promise<void> {
  await act(async () => {
    view.unmount();
    await runtime.shutdown();
  });
}

function chips(): HTMLElement[] {
  return screen.queryAllByTestId("chip");
}

function tabLabels(): (string | null)[] {
  return within(screen.getByTestId("tabs"))
    .queryAllByRole("listitem")
    .map((li) => li.textContent);
}

// Every checkpoint between retire's unload push and the next commit asserts
// the same three things. The chip cannot render without its data store, so an
// error-boundary fallback here means the kept UI lost the data plane under it.
function expectChipAndTab(text: string): void {
  expect(screen.queryByText(FAILED)).toBeNull();
  expect(chips()).toHaveLength(1);
  expect(chips()[0].textContent).toBe(text);
  expect(tabLabels()).toContain(TAB_LABEL);
}

let originalDev: boolean;

beforeEach(() => {
  originalDev = import.meta.env.DEV;
  (import.meta.env as unknown as { DEV: boolean }).DEV = true;
  domFrames.length = 0;
  pageFrames.length = 0;
  ipc = makeIpc();
  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window.electron = { ipcRenderer: ipc };
});

afterEach(() => {
  (import.meta.env as unknown as { DEV: boolean }).DEV = originalDev;
  setRendererImport(null);
  __resetRendererEntryRegistryForTests();
  __resetPluginBridgeRegistryForTests();
  __resetPluginDataStoreRegistryForTests();
  __resetPluginPortRegistryForTests();
  __resetContributionRegistryForTests();
  __resetLazyPluginSurfaceCacheForTests();
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("rendered UI across main's reload sequence", () => {
  it("keeps the chip and the tab on screen when the rebuild cannot be imported", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(
      vi.fn(importQueue([chipModule(ChipV1), new Error("rebuild blew up")]))
    );

    const { runtime, store } = await boot();
    const view = renderHost(store);

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expectChipAndTab("Hello v1");

    retireForReload(store, 1);
    await settle();
    expectChipAndTab("Hello v1");

    announceAndActivate(store, 2);
    expectChipAndTab("Hello v1");
    pushEntry("reload", 2);
    await settle();

    expectChipAndTab("Hello v1");
    expect(ipc.send).toHaveBeenCalledWith(
      ipcEvent.PLUGIN_RENDERER_ERROR,
      expect.objectContaining({ pluginId: PLUGIN, stage: "import" })
    );

    warnSpy.mockRestore();
    await teardownHost(runtime, view);
  });

  it("swaps the chip for the rebuild's without an empty frame", async () => {
    setRendererImport(
      vi.fn(importQueue([chipModule(ChipV1), chipModule(ChipV2)]))
    );

    const { runtime, store } = await boot();
    const view = renderHost(store);

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expectChipAndTab("Hello v1");
    // Everything from here is the reload under test.
    domFrames.length = 0;

    retireForReload(store, 1);
    await settle();
    expectChipAndTab("Hello v1");
    announceAndActivate(store, 2);
    pushEntry("reload", 2);
    await settle();

    expectChipAndTab("Hello v2");
    expect(screen.queryByText("Hello v1")).toBeNull();
    // Every committed frame carried a chip and the tab: both halves of the
    // commit land in one tick, so React never rendered the gap.
    expect(domFrames.length).toBeGreaterThan(0);
    expect(
      domFrames.filter(
        (text) =>
          !text.includes(TAB_LABEL) ||
          (!text.includes("Hello v1") && !text.includes("Hello v2"))
      )
    ).toEqual([]);
    expect(domFrames.filter((text) => text.includes(FAILED))).toEqual([]);

    await teardownHost(runtime, view);
  });

  it("renders exactly one chip when the rebuild after a failure arrives as a load", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setRendererImport(
      vi.fn(
        importQueue([
          chipModule(ChipV1),
          new Error("rebuild blew up"),
          chipModule(ChipV3),
        ])
      )
    );

    const { runtime, store } = await boot();
    const view = renderHost(store);

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expectChipAndTab("Hello v1");

    retireForReload(store, 1);
    await settle();
    expectChipAndTab("Hello v1");
    announceAndActivate(store, 2);
    expectChipAndTab("Hello v1");
    pushEntry("reload", 2);
    await settle();
    expectChipAndTab("Hello v1");

    retireForReload(store, 2);
    await settle();
    expectChipAndTab("Hello v1");
    announceAndActivate(store, 3);
    expectChipAndTab("Hello v1");
    pushEntry("load", 3);
    await settle();

    expectChipAndTab("Hello v3");
    expect(screen.queryByText("Hello v1")).toBeNull();
    expect(tabLabels().filter((l) => l === TAB_LABEL)).toHaveLength(1);
    expect(domFrames.filter((text) => text.includes(FAILED))).toEqual([]);

    warnSpy.mockRestore();
    await teardownHost(runtime, view);
  });

  it("removes the chip and the tab when the plugin is disabled", async () => {
    setRendererImport(vi.fn(importQueue([chipModule(ChipV1)])));

    const { runtime, store } = await boot();
    const view = renderHost(store);

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    expectChipAndTab("Hello v1");

    dispatch(store, {
      type: "plugins/deactivated",
      payload: { pluginId: PLUGIN },
    });
    pushEntryMessage({ pluginId: PLUGIN, action: "unload", generation: 1 });
    await settle();

    expect(chips()).toHaveLength(0);
    expect(screen.queryByText("Hello v1")).toBeNull();
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(tabLabels()).not.toContain(TAB_LABEL);

    await teardownHost(runtime, view);
  });
});

describe("rendered keep-alive page across main's reload sequence", () => {
  it("swaps a keep-alive page body for the rebuild's with no frame that renders neither", async () => {
    setRendererImport(
      vi.fn(importQueue([pageModule(PageV1), pageModule(PageV2)]))
    );

    const { runtime, store } = await boot();
    const view = renderPageHost(store);

    pushEntry("load", 1);
    await settle();
    announceAndActivate(store, 1);
    await settle();
    await screen.findByText("page v1");

    // The reasoned deactivation unregisters the bridge, and a page surface
    // renders nothing without one, so the kept page is off screen until the
    // replacement instance activates — PLUGIN_ACTIVATED is what re-registers
    // it. The no-empty-frame claim is about the staged commit, so the frame
    // log starts once that activation has landed.
    retireForReload(store, 1);
    await settle();
    announceAndActivate(store, 2);
    await settle();
    await screen.findByText("page v1");
    pageFrames.length = 0;

    pushEntry("reload", 2);
    await settle();

    // The host read the live contribution, not the keep-alive entry it
    // registered for V1 — which the pruning effect never drops, because the
    // commit's two halves land in one tick.
    await screen.findByText("page v2");
    expect(screen.queryByText("page v1")).toBeNull();
    expect(screen.getAllByTestId("page-body")).toHaveLength(1);
    expect(screen.queryByText(FAILED)).toBeNull();
    expect(pageFrames.length).toBeGreaterThan(0);
    expect(
      pageFrames.filter(
        (text) => !text.includes("page v1") && !text.includes("page v2")
      )
    ).toEqual([]);

    await teardownHost(runtime, view);
  });
});
