// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// Tests for HtmlMountAdapter — the JsComponent tier,
// plus ctx.data (read, subscribe, authorization, dormant degradation).

import { defineJsComponent } from "@lore-vcs/desktop-plugins-sdk";
import {
  __resetContributionRegistryForTests,
  contributionRegistry,
} from "@renderer/plugins/contributionRegistry";
import {
  __resetPluginBridgeRegistryForTests,
  registerPluginBridge,
  unregisterPluginBridge,
} from "@renderer/plugins/pluginBridgeRegistry";
import {
  __resetPluginDataStoreRegistryForTests,
  registerPluginDataStore,
} from "@renderer/plugins/pluginDataStoreRegistry";
import { __registerHostEntryForTests } from "@renderer/plugins/storeLabelRegistry";
import { ipcEvent } from "@shared/ipcEvents";
import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OverridableSlot } from "../OverridableSlot";

import type {
  JsComponent,
  JsComponentContext,
  JsInstance,
  PluginBridge,
  PluginContract,
} from "@lore-vcs/desktop-plugins-sdk";
import type { PerPluginDataStore } from "@renderer/plugins/pluginDataStoreAdapter";

// electron-log mock: createPluginLog no longer imports it, but the mock
// lets the "does NOT call electronLog" test verify zero direct calls.
vi.mock("electron-log", () => {
  const fns = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  };
  return { default: fns, ...fns };
});

// createPluginLog routes through window.electron.ipcRenderer.invoke, not
// electron-log directly. The mock below provides the IPC surface and lets
// tests assert the envelope shape without a real Electron runtime.
const mockIpcInvoke = vi.fn().mockResolvedValue(undefined);

beforeEach(() => {
  __resetContributionRegistryForTests();
  __resetPluginBridgeRegistryForTests();
  __resetPluginDataStoreRegistryForTests();
  // Re-apply mockResolvedValue after vi.restoreAllMocks() in afterEach
  // resets the standalone vi.fn() to its bare implementation.
  mockIpcInvoke.mockReset().mockResolvedValue(undefined);
  // HtmlMountAdapter's createPluginLog reads window.electron.ipcRenderer at
  // call time. Provide the mock on the global window object so it is
  // available when ctx.log.* methods fire.
  const w = globalThis as unknown as { window: Record<string, unknown> };
  w.window.electron = { ipcRenderer: { invoke: mockIpcInvoke } };
});

afterEach(() => {
  __resetContributionRegistryForTests();
  __resetPluginBridgeRegistryForTests();
  __resetPluginDataStoreRegistryForTests();
  vi.restoreAllMocks();
});

async function flushAsync(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

// ---------------------------------------------------------------------------
// 60 rows — instance independence
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — instance independence", () => {
  it("mounts 60 independent instances with separate ctx and DOM", async () => {
    const ROW_COUNT = 60;
    const instances: Array<{
      el: HTMLElement;
      props: { readonly filePath: string; readonly nodeType: string };
      ctx: JsComponentContext<PluginContract>;
      instance: JsInstance<{
        readonly filePath: string;
        readonly nodeType: string;
      }>;
    }> = [];

    const factory: JsComponent<
      {
        readonly filePath: string;
        readonly nodeType: string;
      },
      PluginContract
    > = (el, props, ctx) => {
      const record = {
        el,
        props,
        ctx,
        instance: null as unknown as JsInstance<{
          readonly filePath: string;
          readonly nodeType: string;
        }>,
      };
      const inst: JsInstance<{
        readonly filePath: string;
        readonly nodeType: string;
      }> = {
        update(nextProps) {
          record.props = nextProps;
        },
        dispose() {
          /* stub */
        },
      };
      record.instance = inst;
      instances.push(record);
      // Write the file path into the DOM to verify per-instance content.
      el.textContent = props.filePath;
      return inst;
    };

    const branded = defineJsComponent(factory);

    // Register the contribution once — the slot renders it per row.
    contributionRegistry.provide("file-row.actions", {
      pluginId: "@test/js-rows",
      component: branded,
      mode: "append",
    });

    // Render 60 rows, each with its own OverridableSlot.
    const rows = Array.from({ length: ROW_COUNT }, (_, i) => ({
      filePath: `src/file-${i}.ts`,
      nodeType: "file",
    }));

    render(
      <div>
        {rows.map((row, i) => (
          <OverridableSlot
            key={i}
            tag="file-row.actions"
            filePath={row.filePath}
            nodeType={row.nodeType}
          >
            <span data-testid={`host-${i}`}>row {i}</span>
          </OverridableSlot>
        ))}
      </div>
    );

    await flushAsync();

    // Each row should have created its own instance.
    expect(instances).toHaveLength(ROW_COUNT);

    // All instances are distinct objects.
    const instanceSet = new Set(instances.map((r) => r.instance));
    expect(instanceSet.size).toBe(ROW_COUNT);

    // All ctx objects are distinct.
    const ctxSet = new Set(instances.map((r) => r.ctx));
    expect(ctxSet.size).toBe(ROW_COUNT);

    // All DOM containers are distinct.
    const elSet = new Set(instances.map((r) => r.el));
    expect(elSet.size).toBe(ROW_COUNT);

    // Each instance received the correct props.
    for (let i = 0; i < ROW_COUNT; i++) {
      expect(instances[i].props.filePath).toBe(`src/file-${i}.ts`);
    }
  });
});

// ---------------------------------------------------------------------------
// Prop change calls update, does not remount
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — update without remount", () => {
  it("calls update on prop change and preserves instance identity", async () => {
    let mountCount = 0;
    let lastInstance: JsInstance<{
      readonly filePath: string;
      readonly nodeType: string;
    }> | null = null;
    const updateCalls: Array<{
      readonly filePath: string;
      readonly nodeType: string;
    }> = [];

    const factory: JsComponent<
      {
        readonly filePath: string;
        readonly nodeType: string;
      },
      PluginContract
    > = (el, props, _ctx) => {
      mountCount++;
      el.textContent = props.filePath;
      const inst: JsInstance<{
        readonly filePath: string;
        readonly nodeType: string;
      }> = {
        update(nextProps) {
          updateCalls.push(nextProps);
          el.textContent = nextProps.filePath;
        },
        dispose() {
          /* stub */
        },
      };
      lastInstance = inst;
      return inst;
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("file-row.actions", {
      pluginId: "@test/js-update",
      component: branded,
      mode: "append",
    });

    const { rerender } = render(
      <OverridableSlot
        tag="file-row.actions"
        filePath="src/old.ts"
        nodeType="file"
      >
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(mountCount).toBe(1);
    const instanceAfterMount = lastInstance;

    // Change props — should call update, not remount.
    rerender(
      <OverridableSlot
        tag="file-row.actions"
        filePath="src/new.ts"
        nodeType="file"
      >
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Instance identity preserved — same object, not recreated.
    expect(lastInstance).toBe(instanceAfterMount);
    // Factory was NOT called again.
    expect(mountCount).toBe(1);
    // update() was called with the new props.
    expect(updateCalls.length).toBeGreaterThanOrEqual(1);
    const lastUpdate = updateCalls[updateCalls.length - 1];
    expect(lastUpdate.filePath).toBe("src/new.ts");
  });
});

// ---------------------------------------------------------------------------
// Mount-scoped ctx disposes subscriptions on unmount
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx subscription disposal", () => {
  it("disposes subscriptions registered via ctx.onDispose on unmount", async () => {
    const disposeSpy = vi.fn();

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.onDispose({ dispose: disposeSpy });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-dispose",
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(disposeSpy).not.toHaveBeenCalled();

    unmount();

    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });

  it("disposes multiple subscriptions in order", async () => {
    const order: number[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.onDispose({ dispose: () => order.push(1) });
      ctx.onDispose({ dispose: () => order.push(2) });
      ctx.onDispose({ dispose: () => order.push(3) });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-multi-dispose",
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    unmount();

    expect(order).toEqual([1, 2, 3]);
  });
});

// ---------------------------------------------------------------------------
// Double-mount dev warning
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — double-mount dev warning", () => {
  it("does NOT fire the double-mount warning under normal StrictMode remounting", async () => {
    // Vitest runs with import.meta.env.DEV = true by default, which
    // enables the dev warning path. React 19 StrictMode double-invokes
    // effects in dev: mount → unmount → mount. The adapter tracks this
    // via phaseRef and should NOT warn.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      el,
      _props,
      _ctx
    ) => {
      el.textContent = "mounted";
      return {
        dispose() {
          el.textContent = "";
        },
      };
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-strict",
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Filter for our specific warning.
    const doubleMountWarnings = (warnSpy.mock.calls as unknown[][]).filter(
      (c) =>
        typeof c[0] === "string" &&
        c[0].includes("[HtmlMountAdapter] double mount detected")
    );
    expect(doubleMountWarnings).toHaveLength(0);

    warnSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Basic rendering: JsComponent renders content in the DOM
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — basic rendering", () => {
  it("renders JsComponent content inside the slot", async () => {
    const factory: JsComponent<Record<string, never>, PluginContract> = (
      el,
      _props,
      _ctx
    ) => {
      const span = document.createElement("span");
      span.setAttribute("data-testid", "js-content");
      span.textContent = "Hello from JS";
      el.appendChild(span);
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-basic",
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span data-testid="host">Host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(screen.getByTestId("host")).toBeTruthy();
    expect(screen.getByTestId("js-content").textContent).toBe("Hello from JS");
  });
});

// ---------------------------------------------------------------------------
// Stub store — mirrors the OverridableSlot test's makeStubStore pattern.
// ---------------------------------------------------------------------------

const NOT_EXPOSED: Readonly<{ exposed: false; value: undefined }> =
  Object.freeze({ exposed: false, value: undefined });

function makeStubStore(): PerPluginDataStore & {
  __expose(key: string, value: unknown): void;
  __set(key: string, value: unknown): void;
} {
  const entries: Record<
    string,
    {
      exposed: boolean;
      value: unknown;
      cachedResult: { exposed: boolean; value: unknown };
      subs: Array<() => void>;
    }
  > = Object.create(null);

  return {
    get(_pluginId: string, key: string) {
      const e = entries[key];
      return e ? e.cachedResult : NOT_EXPOSED;
    },
    subscribe(_pluginId: string, key: string, cb: () => void) {
      let entry = entries[key];
      if (!entry) {
        entry = {
          exposed: false,
          value: undefined,
          cachedResult: NOT_EXPOSED as { exposed: boolean; value: unknown },
          subs: [],
        };
        entries[key] = entry;
      }
      entry.subs.push(cb);
      return () => {
        const idx = entry.subs.indexOf(cb);
        if (idx >= 0) entry.subs.splice(idx, 1);
      };
    },
    set(_pluginId: string, key: string, value: unknown) {
      const entry = entries[key];
      if (entry) {
        entry.value = value;
        entry.cachedResult = { exposed: true, value };
        for (const cb of [...entry.subs]) cb();
      }
    },
    trackHandle() {
      /* stub */
    },
    handleDataSubNext() {
      /* stub */
    },
    handleDataSubEnd() {
      /* stub */
    },
    getAsync(_pluginId: string, key: string) {
      const e = entries[key];
      return Promise.resolve(e && e.exposed ? e.cachedResult : NOT_EXPOSED);
    },
    handleDataNext() {
      /* stub */
    },
    handleDataError() {
      /* stub */
    },
    onKeyEnd() {
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      return { dispose() {} };
    },
    dispose() {
      /* stub */
    },
    __expose(key: string, value: unknown) {
      let entry = entries[key];
      if (!entry) {
        entry = {
          exposed: true,
          value,
          cachedResult: { exposed: true, value },
          subs: [],
        };
        entries[key] = entry;
      } else {
        entry.exposed = true;
        entry.value = value;
        entry.cachedResult = { exposed: true, value };
      }
      for (const cb of [...entry.subs]) cb();
    },
    __set(key: string, value: unknown) {
      const entry = entries[key];
      if (entry) {
        entry.value = value;
        entry.cachedResult = { exposed: true, value };
        for (const cb of [...entry.subs]) cb();
      }
    },
  };
}

// Stub store that denies foreign keys — returns NOT_EXPOSED for any key
// whose pluginId does not match the caller.
function makeDenyingStore(callerPluginId: string): PerPluginDataStore & {
  __expose(key: string, value: unknown): void;
} {
  const inner = makeStubStore();
  return {
    ...inner,
    get(pluginId: string, key: string) {
      if (pluginId !== callerPluginId) return NOT_EXPOSED;
      return inner.get(pluginId, key);
    },
    subscribe(pluginId: string, key: string, cb: () => void) {
      if (pluginId !== callerPluginId) return () => {};
      return inner.subscribe(pluginId, key, cb);
    },
    getAsync(pluginId: string, key: string) {
      if (pluginId !== callerPluginId) return Promise.resolve(NOT_EXPOSED);
      return inner.getAsync(pluginId, key);
    },
  };
}

// ---------------------------------------------------------------------------
// ctx.data — own key read
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx.data reads an own key", () => {
  it("ctx.data.get returns a Promise resolving to the current value of an own key", async () => {
    const pluginId = "@test/js-data-read";
    let capturedValue: unknown = "not-set";

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // get() now returns a Promise.
      void ctx.data.get("theme").then((v) => {
        capturedValue = v;
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    // Register store with an exposed key before mounting.
    const store = makeStubStore();
    store.__expose("theme", "dark");
    registerPluginDataStore(pluginId, store);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(capturedValue).toBe("dark");
  });
});

// ---------------------------------------------------------------------------
// ctx.data — foreign key without grant is indistinguishable from absent
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx.data foreign key denial", () => {
  it("a foreign key without a grant resolves to undefined, same as an absent key", async () => {
    const pluginId = "@test/js-data-deny";
    let foreignValue: unknown = "not-set";
    let absentValue: unknown = "not-set";

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // Foreign key — the denying store will block this.
      void ctx.data.get("plugin:@other/plugin/status").then((v) => {
        foreignValue = v;
      });
      // Absent own key — never exposed. Routes to bridge which is null
      // in this test, so resolves to undefined.
      void ctx.data.get("nonexistent").then((v) => {
        absentValue = v;
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    // Use a denying store that blocks foreign reads.
    const store = makeDenyingStore(pluginId);
    registerPluginDataStore(pluginId, store);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Both must be undefined — denial is indistinguishable from absence.
    expect(foreignValue).toBeUndefined();
    expect(absentValue).toBeUndefined();
    expect(foreignValue).toBe(absentValue);
  });
});

// ---------------------------------------------------------------------------
// ctx.data — subscription auto-disposed on unmount without onDispose
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx.data subscription auto-disposal", () => {
  it("disposes ctx.data subscriptions on unmount without the author calling onDispose", async () => {
    const pluginId = "@test/js-data-auto-dispose";
    const receivedValues: unknown[] = [];
    let _subDisposable: { dispose(): void } | null = null;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // Subscribe via ctx.data — do NOT register via onDispose.
      _subDisposable = ctx.data.on("counter", (value) => {
        receivedValues.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    const store = makeStubStore();
    store.__expose("counter", 0);
    registerPluginDataStore(pluginId, store);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Should have received the initial value (replay-1).
    expect(receivedValues).toContain(0);

    // Update the value — subscription should fire.
    act(() => {
      store.__set("counter", 42);
    });
    await flushAsync();
    expect(receivedValues).toContain(42);

    const valuesBeforeUnmount = [...receivedValues];

    // Unmount — subscription should be auto-disposed.
    unmount();

    // Update after unmount — subscription should NOT fire.
    store.__set("counter", 99);
    await flushAsync();

    // No new values after unmount.
    expect(receivedValues.length).toBe(valuesBeforeUnmount.length);
  });
});

// ---------------------------------------------------------------------------
// ctx.data — dormant plugin degradation and late store arrival
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx.data dormant plugin", () => {
  it("ctx.data degrades to undefined while dormant, then picks up the store without polling", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const pluginId = "@test/js-data-dormant";
    const receivedValues: unknown[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // get() returns a Promise that resolves to undefined when dormant.
      void ctx.data.get("status").then((v) => {
        receivedValues.push(v);
      });

      // on() delivers undefined immediately when dormant, then
      // picks up the real value when the store appears.
      ctx.data.on("status", (value) => {
        receivedValues.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    // No store registered — plugin is dormant.
    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Should have received undefined from both get() and subscribe().
    expect(
      receivedValues.filter((v) => v === undefined).length
    ).toBeGreaterThanOrEqual(1);

    // No timer should have been created — the dormant path uses a
    // registry subscription, not setInterval polling.
    expect(setIntervalSpy).not.toHaveBeenCalled();

    // Now register the store — simulating plugin activation.
    // The registry subscription fires synchronously on registerPluginDataStore.
    const store = makeStubStore();
    store.__expose("status", "online");

    act(() => {
      registerPluginDataStore(pluginId, store);
    });

    await flushAsync();

    // Should now have received the real value via the event-driven path.
    expect(receivedValues).toContain("online");

    setIntervalSpy.mockRestore();
  });

  it("unmounting while dormant tears down the registry subscription cleanly", async () => {
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
    const pluginId = "@test/js-data-dormant-unmount";
    const receivedValues: unknown[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.data.on("status", (value) => {
        receivedValues.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Dormant — received undefined, no timer.
    expect(receivedValues).toContain(undefined);
    expect(setIntervalSpy).not.toHaveBeenCalled();

    const valuesBeforeUnmount = [...receivedValues];

    // Unmount while still dormant — should tear down the registry subscription.
    unmount();

    // Late store arrival after unmount — should NOT deliver any value.
    const store = makeStubStore();
    store.__expose("status", "late-arrival");
    registerPluginDataStore(pluginId, store);

    await flushAsync();

    // No new values after unmount.
    expect(receivedValues.length).toBe(valuesBeforeUnmount.length);

    setIntervalSpy.mockRestore();
  });

  it("registering the store activates the subscription without a remount", async () => {
    const pluginId = "@test/js-data-dormant-no-remount";
    let mountCount = 0;
    const receivedValues: unknown[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      mountCount++;
      ctx.data.on("counter", (value) => {
        receivedValues.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(mountCount).toBe(1);
    expect(receivedValues).toContain(undefined);

    // Register store — subscription should activate without remount.
    const store = makeStubStore();
    store.__expose("counter", 42);

    act(() => {
      registerPluginDataStore(pluginId, store);
    });

    await flushAsync();

    // Value delivered without remount.
    expect(receivedValues).toContain(42);
    expect(mountCount).toBe(1);

    // Subsequent updates also work.
    act(() => {
      store.__set("counter", 100);
    });

    await flushAsync();

    expect(receivedValues).toContain(100);
    expect(mountCount).toBe(1);
  });

  // Before the fix, route()'s checkGrant returned
  // `!!store`, so while dormant a FOREIGN key resolved granted:false and `on`
  // returned NOOP_DISPOSABLE before reaching subscribeViaStore — the only
  // path that parks and re-attaches. The subscription was permanently inert,
  // never re-attaching after activation.
  //
  // The invariant is that dormancy is not denial, and the bug was
  // *asymmetric* — own keys parked correctly because resolveDataKey
  // short-circuits them with granted:true, which is exactly why this went
  // unnoticed (the sparkline only uses own keys). So the test subscribes to
  // BOTH kinds in one mount. With only the own key it passes against the
  // broken code; both together are what makes it able to see the defect.
  it("re-attaches BOTH an own-key and a foreign-key subscription made while dormant", async () => {
    const pluginId = "@test/js-dormant-foreign";
    const ownValues: unknown[] = [];
    const foreignValues: unknown[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.data.on("counter", (value) => {
        ownValues.push(value);
      });
      ctx.data.on("plugin:@test/other/shared", (value) => {
        foreignValues.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    // No store registered — the plugin is dormant at subscribe time.
    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Both degrade to undefined while dormant. Falsification note:
    // this foreign-key line is the FIRST to fail against the broken code, and
    // it fails as `expected [] to include undefined` — the array is empty, so
    // the callback was never invoked at all. That is the precise signature of
    // the defect: `on` returned NOOP_DISPOSABLE before reaching
    // subscribeViaStore, which is what delivers the dormant undefined. An
    // inert subscription is silent from the very first tick, not just late.
    expect(ownValues).toContain(undefined);
    expect(foreignValues).toContain(undefined);

    // Activation: the store arrives with both keys exposed.
    const store = makeStubStore();
    store.__expose("counter", 7);
    store.__expose("shared", "from-other-plugin");

    act(() => {
      registerPluginDataStore(pluginId, store);
    });

    await flushAsync();

    expect(ownValues).toContain(7);
    // The re-attachment proper: parked while dormant, live after activation.
    expect(foreignValues).toContain("from-other-plugin");

    // And the foreign subscription must be live, not a one-shot replay —
    // a re-attach that delivered once and then went deaf would still be a
    // defect, so drive an update through it.
    act(() => {
      store.__set("shared", "updated");
    });

    await flushAsync();

    expect(foreignValues).toContain("updated");
  });
});

// ---------------------------------------------------------------------------
// ctx.data.get always returns a Promise — every path
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx.data.get always returns a Promise", () => {
  it("returns a Promise for an own key (exposed)", async () => {
    const pluginId = "@test/js-data-promise-own";
    let result: unknown = "not-set";

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      const p = ctx.data.get("theme");
      // Must be a thenable.
      expect(p).toHaveProperty("then");
      expect(typeof (p as PromiseLike<unknown>).then).toBe("function");
      void (p as Promise<unknown>).then((v) => {
        result = v;
      });
      return {};
    };

    const branded = defineJsComponent(factory);
    const store = makeStubStore();
    store.__expose("theme", "dark");
    registerPluginDataStore(pluginId, store);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();
    expect(result).toBe("dark");
  });

  it("returns a Promise for a foreign plugin key (denied)", async () => {
    const pluginId = "@test/js-data-promise-denied";
    let result: unknown = "not-set";

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      const p = ctx.data.get("plugin:@other/plugin/status");
      expect(p).toHaveProperty("then");
      expect(typeof (p as PromiseLike<unknown>).then).toBe("function");
      void (p as Promise<unknown>).then((v) => {
        result = v;
      });
      return {};
    };

    const branded = defineJsComponent(factory);
    const store = makeDenyingStore(pluginId);
    registerPluginDataStore(pluginId, store);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();
    expect(result).toBeUndefined();
  });

  it("returns a Promise for a dormant plugin (no store)", async () => {
    const pluginId = "@test/js-data-promise-dormant";
    let result: unknown = "not-set";

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      const p = ctx.data.get("anything");
      expect(p).toHaveProperty("then");
      expect(typeof (p as PromiseLike<unknown>).then).toBe("function");
      void (p as Promise<unknown>).then((v) => {
        result = v;
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();
    expect(result).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Bridge arrival (dormant→active) should NOT remount the JsComponent
// ---------------------------------------------------------------------------
//
// DESIRED CONTRACT (this test asserts what SHOULD happen, not what currently
// happens): when a plugin transitions from dormant to active, the bridge
// registry fires and OverridableSlot's getBridge useCallback gets a new
// identity. Because getBridge is in HtmlMountAdapter's mount-effect deps,
// the effect re-runs — disposing and recreating the JsComponent instance.
//
// This is a defect: the instance should be preserved across bridge arrival,
// analogous to how prop changes go through update() without remounting.
// The factory should be called once; bridge arrival should NOT
// cause a dispose+recreate cycle.
//
// The chain:
//   1. bridge transitions null→object (pluginBridgeRegistry.ts:30)
//   2. getBridge = useCallback(() => bridge, [bridge]) gets new identity
//      (OverridableSlot.tsx:215)
//   3. HtmlMountAdapter's mount effect deps [branded, pluginId, getBridge]
//      detect the change (HtmlMountAdapter.tsx:415)
//   4. Cleanup runs: instance.dispose() called (HtmlMountAdapter.tsx:397)
//   5. Effect re-runs: factory called again (HtmlMountAdapter.tsx:379)
//
// Note: the false "double mount" warning does NOT fire because the cleanup
// transitions phaseRef from "mounted" to "idle" before the re-run, so the
// warning condition (phase === "mounted") is not met.
//
// This test will FAIL until the JsComponent tier rework decouples getBridge
// identity from the mount effect — e.g. by reading the bridge through a ref
// instead of a dependency.

function makeBridgeStub(pluginId: string): PluginBridge {
  return {
    pluginId,
    log: vi.fn(),
    commands: {
      register: vi.fn(() => ({ dispose: vi.fn() })),
      execute: vi.fn(async () => null),
    },
    events: {
      on: vi.fn(() => ({ dispose: vi.fn() })),
    },
    contributions: {
      statusBar: {
        add: vi.fn(() => ({ dispose: vi.fn() })),
        update: vi.fn(),
        remove: vi.fn(),
      },
    },
    data: {
      get: vi.fn(async () => null),
      on: vi.fn(() => ({ dispose: vi.fn() })),
    },
    dispose: vi.fn(),
  } as unknown as PluginBridge;
}

// ---------------------------------------------------------------------------
// Host-key get() must settle when bridge arrives after mount (dormant→active)
// ---------------------------------------------------------------------------
//
// Regression: registerPluginBridge calls notify() synchronously, before React
// re-renders. A subscribeToBridgeRegistry listener that reads the bridge via
// a render-derived value (getBridgeRef.current / readBridge) sees the stale
// null, returns early, and the promise never settles — it times out after
// DATA_GET_TIMEOUT_MS and resolves undefined. The fix reads the registry
// directly via getPluginBridge(pluginId), which is the source of truth at
// notification time. Same reason subscribeViaStore reads
// getPluginDataStore(pluginId) rather than a rendered value.

describe("HtmlMountAdapter — host-key get() settles on bridge arrival", () => {
  it("resolves with the real value when the bridge arrives after mount, without timeout", async () => {
    const pluginId = "@test/js-host-key-bridge-wait";
    const EXPECTED_VALUE = 42;
    let getPromise: Promise<unknown> | null = null;

    // Register a host entry so isHostDataKey recognises the key.
    const cleanupHostEntry = __registerHostEntryForTests(
      "test.hostBridgeWait",
      {
        selector: () => EXPECTED_VALUE,
      }
    );

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // Call get() on a host key while the plugin is dormant (no bridge).
      // This enters the bridge-wait path.
      getPromise = ctx.data.get("test.hostBridgeWait");
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // The factory should have been called and captured the promise.
    expect(getPromise).not.toBeNull();

    // Build a bridge stub whose data.get returns an identifiable value.
    const bridge = makeBridgeStub(pluginId);
    (bridge.data.get as ReturnType<typeof vi.fn>).mockResolvedValue(
      EXPECTED_VALUE
    );

    // Register the bridge — notify() fires synchronously. The listener
    // must read the registry directly (getPluginBridge) to see the
    // bridge, not a render-derived ref which is still stale.
    act(() => {
      registerPluginBridge(pluginId, bridge);
    });

    await flushAsync();

    // The promise must settle with the real value, not undefined (timeout).
    const result = await getPromise;
    expect(result).toBe(EXPECTED_VALUE);

    // Confirm bridge.data.get was called with the host key.
    expect(bridge.data.get).toHaveBeenCalledWith(
      "test.hostBridgeWait",
      undefined
    );

    cleanupHostEntry();
  });
});

// ---------------------------------------------------------------------------
// Dormant-bridge on() paths follow the bridge
// ---------------------------------------------------------------------------
//
// A ctx.events.on or host-key ctx.data.on made while no bridge is published
// attaches to each bridge the plugin publishes, detaches when it is
// withdrawn, and holds at most one inner subscription. The recorded-
// subscription counts are the primary assertions: an inert subscription
// leaves them empty, a leaked one leaves a stale entry on the old bridge.

// A bridge stub that records its events.on / data.on registrations so the
// test can drive a delivery after publication. makeBridgeStub above returns
// bare vi.fn()s, which cannot deliver anything.
function makeRecordingBridge(pluginId: string): {
  bridge: PluginBridge;
  eventSubs: Array<{ key: string; cb: (payloads: unknown[]) => void }>;
  dataSubs: Array<{ key: string; cb: (value: unknown) => void }>;
} {
  const eventSubs: Array<{
    key: string;
    cb: (payloads: unknown[]) => void;
  }> = [];
  const dataSubs: Array<{ key: string; cb: (value: unknown) => void }> = [];

  const bridge = {
    pluginId,
    log: vi.fn(),
    commands: {
      register: vi.fn(() => ({ dispose: vi.fn() })),
      execute: vi.fn(async () => null),
    },
    events: {
      on(key: string, cb: (payloads: unknown[]) => void) {
        const entry = { key, cb };
        eventSubs.push(entry);
        return {
          dispose() {
            const idx = eventSubs.indexOf(entry);
            if (idx >= 0) eventSubs.splice(idx, 1);
          },
        };
      },
      emit: vi.fn(),
    },
    data: {
      get: vi.fn(async () => null),
      on(key: string, cbOrArgs: unknown, cbParam?: unknown) {
        const cb = (typeof cbOrArgs === "function" ? cbOrArgs : cbParam) as (
          value: unknown
        ) => void;
        const entry = { key, cb };
        dataSubs.push(entry);
        return {
          dispose() {
            const idx = dataSubs.indexOf(entry);
            if (idx >= 0) dataSubs.splice(idx, 1);
          },
        };
      },
    },
    dispose: vi.fn(),
  } as unknown as PluginBridge;

  return { bridge, eventSubs, dataSubs };
}

describe("HtmlMountAdapter — dormant-bridge subscriptions attach on publication", () => {
  it("delivers an event emitted after publication to an events.on made while dormant", async () => {
    const pluginId = "@test/js-events-parked";
    const eventKey = `plugin:${pluginId}/ping`;
    const received: unknown[][] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on<{ n: number }>(eventKey, (payloads) => {
        received.push(payloads);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    // No bridge registered — the plugin is dormant at subscribe time.
    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();
    expect(received).toHaveLength(0);

    const { bridge, eventSubs } = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, bridge);
    });
    await flushAsync();

    // The parked subscription attached itself when the bridge appeared.
    expect(eventSubs).toHaveLength(1);
    expect(eventSubs[0].key).toBe(eventKey);

    act(() => {
      eventSubs[0].cb([{ n: 1 }]);
    });

    expect(received).toEqual([[{ n: 1 }]]);
  });

  it("delivers a host-key value pushed after publication to a data.on made while dormant", async () => {
    const pluginId = "@test/js-data-host-parked";
    const hostKey = "test.hostDormantOn";
    const received: unknown[] = [];
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.data.on<number>(hostKey, (value) => {
        received.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // The dormant path delivers undefined once before any bridge exists.
    expect(received).toEqual([undefined]);

    const { bridge, dataSubs } = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, bridge);
    });
    await flushAsync();

    expect(dataSubs).toHaveLength(1);
    expect(dataSubs[0].key).toBe(hostKey);

    act(() => {
      dataSubs[0].cb(5);
    });

    expect(received).toEqual([undefined, 5]);

    cleanupHostEntry();
  });

  it("dispose before publication cancels the wait — no late subscription, nothing delivered", async () => {
    const pluginId = "@test/js-parked-dispose";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostParkedDispose";
    const eventPayloads: unknown[][] = [];
    const dataValues: unknown[] = [];
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on<{ n: number }>(eventKey, (payloads) => {
        eventPayloads.push(payloads);
      });
      ctx.data.on<number>(hostKey, (value) => {
        dataValues.push(value);
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Unmount while still dormant: the host disposes both mount-scoped waits.
    unmount();

    const { bridge, eventSubs, dataSubs } = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, bridge);
    });
    await flushAsync();

    // Neither wait attached. A late attach would subscribe on behalf of a
    // disposed mount and leak for the bridge's lifetime.
    expect(eventSubs).toHaveLength(0);
    expect(dataSubs).toHaveLength(0);
    expect(eventPayloads).toHaveLength(0);
    // Only the dormant initial undefined, nothing after publication.
    expect(dataValues).toEqual([undefined]);

    cleanupHostEntry();
  });

  it("follows a plugin reload: detaches from the withdrawn bridge, attaches once to the replacement", async () => {
    const pluginId = "@test/js-parked-reload";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostParkedReload";
    const eventPayloads: unknown[][] = [];
    const dataValues: unknown[] = [];
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on<{ n: number }>(eventKey, (payloads) => {
        eventPayloads.push(payloads);
      });
      ctx.data.on<number>(hostKey, (value) => {
        dataValues.push(value);
      });
      return {};
    };

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
    await flushAsync();

    const first = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, first.bridge);
    });
    await flushAsync();
    expect(first.eventSubs).toHaveLength(1);
    expect(first.dataSubs).toHaveLength(1);

    // What RendererPluginRuntime.teardownPlugin(..., true) does on reload:
    // withdraw and dispose the old bridge while the contribution stays
    // mounted. The stub's dispose() leaves its records alone, so emptying
    // them is the subscription's own job.
    act(() => {
      unregisterPluginBridge(pluginId);
      first.bridge.dispose();
    });
    await flushAsync();
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    const second = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();

    expect(second.eventSubs).toHaveLength(1);
    expect(second.eventSubs[0].key).toBe(eventKey);
    expect(second.dataSubs).toHaveLength(1);
    expect(second.dataSubs[0].key).toBe(hostKey);
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    act(() => {
      second.eventSubs[0].cb([{ n: 2 }]);
      second.dataSubs[0].cb(7);
    });

    expect(eventPayloads).toEqual([[{ n: 2 }]]);
    expect(dataValues).toEqual([undefined, 7]);

    cleanupHostEntry();
  });

  it("follows a reload for subscriptions made while the bridge is live", async () => {
    const pluginId = "@test/js-live-reload";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostLiveReload";
    const eventPayloads: unknown[][] = [];
    const dataValues: unknown[] = [];
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on<{ n: number }>(eventKey, (payloads) => {
        eventPayloads.push(payloads);
      });
      ctx.data.on<number>(hostKey, (value) => {
        dataValues.push(value);
      });
      return {};
    };

    const first = makeRecordingBridge(pluginId);
    registerPluginBridge(pluginId, first.bridge);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
    await flushAsync();

    expect(first.eventSubs).toHaveLength(1);
    expect(first.dataSubs).toHaveLength(1);
    // A live bridge supplies the initial value itself; no dormant undefined.
    expect(dataValues).toEqual([]);

    act(() => {
      unregisterPluginBridge(pluginId);
      first.bridge.dispose();
    });
    await flushAsync();
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    const second = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();

    expect(second.eventSubs).toHaveLength(1);
    expect(second.eventSubs[0].key).toBe(eventKey);
    expect(second.dataSubs).toHaveLength(1);
    expect(second.dataSubs[0].key).toBe(hostKey);
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    act(() => {
      second.eventSubs[0].cb([{ n: 3 }]);
      second.dataSubs[0].cb(9);
    });
    expect(eventPayloads).toEqual([[{ n: 3 }]]);
    expect(dataValues).toEqual([9]);

    unmount();
    await flushAsync();
    expect(second.eventSubs).toHaveLength(0);
    expect(second.dataSubs).toHaveLength(0);

    cleanupHostEntry();
  });

  it("keeps exactly one subscription across repeated reloads and none after unmount between withdrawal and republication", async () => {
    const pluginId = "@test/js-live-reload-repeat";
    const eventKey = `plugin:${pluginId}/ping`;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on(eventKey, () => {});
      return {};
    };

    let current = makeRecordingBridge(pluginId);
    registerPluginBridge(pluginId, current.bridge);
    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });
    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
    await flushAsync();
    expect(current.eventSubs).toHaveLength(1);

    for (let i = 0; i < 3; i++) {
      const previous = current;
      act(() => {
        unregisterPluginBridge(pluginId);
        previous.bridge.dispose();
      });
      current = makeRecordingBridge(pluginId);
      act(() => {
        registerPluginBridge(pluginId, current.bridge);
      });
      await flushAsync();
      expect(previous.eventSubs).toHaveLength(0);
      expect(current.eventSubs).toHaveLength(1);
    }

    act(() => {
      unregisterPluginBridge(pluginId);
      current.bridge.dispose();
    });
    unmount();
    await flushAsync();

    const last = makeRecordingBridge(pluginId);
    act(() => {
      registerPluginBridge(pluginId, last.bridge);
    });
    await flushAsync();
    expect(last.eventSubs).toHaveLength(0);
  });

  it("serves ctx.data.get from the replacement bridge during its synchronous replay", async () => {
    const pluginId = "@test/js-replay-get";
    const hostKey = "test.hostReplayGet";
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });
    const getSpy = vi.fn(async () => 42);

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.data.on<number>(hostKey, () => {
        void ctx.data.get(hostKey);
      });
      return {};
    };

    const first = makeRecordingBridge(pluginId);
    registerPluginBridge(pluginId, first.bridge);
    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });
    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
    await flushAsync();

    act(() => {
      unregisterPluginBridge(pluginId);
      first.bridge.dispose();
    });
    await flushAsync();

    const second = makeRecordingBridge(pluginId);
    const secondData = second.bridge.data as unknown as {
      get: typeof getSpy;
      on: (key: string, cb: (v: unknown) => void) => { dispose(): void };
    };
    secondData.get = getSpy;
    secondData.on = (_key, cb) => {
      cb(1);
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      return { dispose() {} };
    };
    act(() => {
      registerPluginBridge(pluginId, second.bridge);
    });

    expect(getSpy).toHaveBeenCalledTimes(1);
    cleanupHostEntry();
  });

  it("disposing a live-mount subscription unsubscribes and ignores later republish", async () => {
    const pluginId = "@test/js-live-dispose";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostLiveDispose";
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });
    let eventSub: { dispose(): void } | null = null;
    let dataSub: { dispose(): void } | null = null;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      eventSub = ctx.events.on<{ n: number }>(eventKey, vi.fn());
      dataSub = ctx.data.on<number>(hostKey, vi.fn());
      return {};
    };

    const first = makeRecordingBridge(pluginId);
    registerPluginBridge(pluginId, first.bridge);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
    await flushAsync();
    expect(first.eventSubs).toHaveLength(1);
    expect(first.dataSubs).toHaveLength(1);

    act(() => {
      (eventSub as unknown as { dispose(): void }).dispose();
      (dataSub as unknown as { dispose(): void }).dispose();
    });
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    const second = makeRecordingBridge(pluginId);
    act(() => {
      unregisterPluginBridge(pluginId);
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();
    expect(second.eventSubs).toHaveLength(0);
    expect(second.dataSubs).toHaveLength(0);

    cleanupHostEntry();
  });

  it("a registry notify fired from inside attach does not attach a second time", async () => {
    const pluginId = "@test/js-parked-reentrant";
    const otherId = "@test/js-parked-reentrant-other";
    const eventKey = `plugin:${pluginId}/ping`;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on<{ n: number }>(eventKey, vi.fn());
      return {};
    };

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
    await flushAsync();

    // Publishing another plugin's bridge from inside events.on notifies every
    // registry listener synchronously — including the one currently
    // attaching. That re-entry must be a no-op.
    const rec = makeRecordingBridge(pluginId);
    const recordingOn = rec.bridge.events.on as (
      key: string,
      cb: (payloads: unknown[]) => void
    ) => { dispose(): void };
    (rec.bridge.events as unknown as { on: typeof recordingOn }).on = (
      key,
      cb
    ) => {
      registerPluginBridge(otherId, makeBridgeStub(otherId));
      return recordingOn(key, cb);
    };

    act(() => {
      registerPluginBridge(pluginId, rec.bridge);
    });
    await flushAsync();

    expect(rec.eventSubs).toHaveLength(1);
  });
});

describe("HtmlMountAdapter — bridge arrival must not remount", () => {
  // Pins the ref-based bridge read. The getBridge prop still changes identity on the
  // dormant→active transition (OverridableSlot.tsx:219 — useCallback with a
  // [bridge] dep); what changed is that the mount effect no longer depends on
  // it, reading through the stable readBridge instead
  // (HtmlMountAdapter.tsx:550). Depending on getBridge directly was the defect, and
  // cost one dispose+recreate per visible row at activation on a virtualized
  // list — which is why this is worth a test rather than a comment.
  it("preserves instance identity when bridge arrives (dormant→active)", async () => {
    const pluginId = "@test/js-bridge-arrival";
    let mountCount = 0;
    let disposeCount = 0;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      el,
      _props,
      _ctx
    ) => {
      mountCount++;
      el.textContent = `mount-${mountCount}`;
      return {
        dispose() {
          disposeCount++;
        },
      };
    };

    const branded = defineJsComponent(factory);

    // Register contribution with NO bridge — plugin is dormant.
    contributionRegistry.provide("file-row.actions", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="file-row.actions">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Initial mount — factory called once.
    expect(mountCount).toBe(1);
    expect(disposeCount).toBe(0);

    // Simulate plugin activation: register the bridge.
    // This causes usePluginBridge to return a non-null bridge,
    // which changes getBridge's identity via useCallback([bridge]).
    act(() => {
      registerPluginBridge(pluginId, makeBridgeStub(pluginId));
    });

    await flushAsync();

    // Asserted FIRST because it is the independent claim: the review paired
    // the remount with a predicted false double-mount warning. The warning claim
    // is refuted independently of whether the remount happens — React runs
    // the effect cleanup before re-running it, and the cleanup moves phaseRef
    // off "mounted", so the warning condition is never met on this path.
    const doubleMountWarnings = (warnSpy.mock.calls as unknown[][]).filter(
      (c) =>
        typeof c[0] === "string" &&
        c[0].includes("[HtmlMountAdapter] double mount detected")
    );
    expect(doubleMountWarnings).toHaveLength(0);

    // Bridge arrival must NOT remount. The factory is called once and the
    // instance is never disposed: the bridge is read through a ref, so
    // getBridge has a stable identity and is not a mount-effect dependency.
    expect(mountCount).toBe(1);
    expect(disposeCount).toBe(0);

    warnSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Post-unmount ctx.onDispose disposes immediately
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — post-unmount onDispose disposes immediately", () => {
  it("disposes a disposable registered via ctx.onDispose after unmount immediately", async () => {
    let capturedCtx: JsComponentContext<PluginContract> | null = null;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      capturedCtx = ctx;
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-n12-post-unmount",
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(capturedCtx).not.toBeNull();

    // Unmount the component — cleanup runs, scope is marked disposed.
    unmount();

    // Now register a disposable via the captured ctx AFTER unmount.
    // It must be disposed immediately, not stored.
    const lateDisposeSpy = vi.fn();
    capturedCtx!.onDispose({ dispose: lateDisposeSpy });

    expect(lateDisposeSpy).toHaveBeenCalledTimes(1);
  });

  it("swallows errors from a throwing late disposable without propagating", async () => {
    let capturedCtx: JsComponentContext<PluginContract> | null = null;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      capturedCtx = ctx;
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-n12-throw",
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();
    unmount();

    // A throwing disposable registered after unmount must not propagate.
    expect(() => {
      capturedCtx!.onDispose({
        dispose() {
          throw new Error("plugin bug");
        },
      });
    }).not.toThrow();
  });

  it("onDispose still works normally during the mounted phase", async () => {
    const disposeSpy = vi.fn();

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // Register during mount — should be stored, not immediately disposed.
      ctx.onDispose({ dispose: disposeSpy });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-n12-normal",
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // Not disposed yet — still mounted.
    expect(disposeSpy).not.toHaveBeenCalled();

    unmount();

    // Disposed on unmount.
    expect(disposeSpy).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// StrictMode double-invoke does not break onDispose
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — StrictMode compatibility", () => {
  it("onDispose works correctly after StrictMode double-invoke cycle", async () => {
    // StrictMode: mount → cleanup → remount. The scope flag from the first
    // mount must not leak into the second mount's onDispose.
    const disposeCalls: string[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      // Each mount registers a disposable. Under StrictMode, the first
      // mount's disposable is cleaned up during the StrictMode teardown,
      // and the second mount registers a fresh one.
      ctx.onDispose({
        dispose() {
          disposeCalls.push("disposed");
        },
      });
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId: "@test/js-n12-strict",
      component: branded,
      mode: "append",
    });

    const { unmount } = render(
      <StrictMode>
        <OverridableSlot tag="toolbar.main">
          <span>host</span>
        </OverridableSlot>
      </StrictMode>
    );

    await flushAsync();

    // StrictMode double-invoke: the first mount's disposable was cleaned
    // up during the StrictMode teardown, and the second mount registered
    // a new one. So we expect 1 dispose call from the StrictMode teardown.
    expect(disposeCalls).toHaveLength(1);

    // Real unmount — the second mount's disposable should be cleaned up.
    unmount();

    expect(disposeCalls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// ctx.log routes through PLUGIN_LOG IPC, not renderer electronLog
// ---------------------------------------------------------------------------

describe("HtmlMountAdapter — ctx.log routes through PLUGIN_LOG IPC", () => {
  it("ctx.log.info sends ipcEvent.PLUGIN_LOG with { pluginId, level, args }", async () => {
    const pluginId = "@test/js-log-ipc";
    let capturedCtx: JsComponentContext<PluginContract> | null = null;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      capturedCtx = ctx;
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    expect(capturedCtx).not.toBeNull();

    // Call each log level and verify the IPC envelope.
    capturedCtx!.log.info("hello", 42);
    capturedCtx!.log.warn("caution");
    capturedCtx!.log.error("boom", new Error("test"));
    capturedCtx!.log.debug("trace-data");

    await flushAsync();

    const logCalls = (mockIpcInvoke.mock.calls as unknown[][]).filter(
      (c) => c[0] === ipcEvent.PLUGIN_LOG
    );

    expect(logCalls).toHaveLength(4);

    // info
    expect(logCalls[0][1]).toEqual({
      pluginId,
      level: "info",
      args: ["hello", 42],
    });

    // warn
    expect(logCalls[1][1]).toEqual({
      pluginId,
      level: "warn",
      args: ["caution"],
    });

    // error — the Error object is passed through; sanitisation happens on main.
    expect(logCalls[2][1]).toMatchObject({
      pluginId,
      level: "error",
    });
    expect(logCalls[2][1].args[0]).toBe("boom");
    expect(logCalls[2][1].args[1]).toBeInstanceOf(Error);

    // debug
    expect(logCalls[3][1]).toEqual({
      pluginId,
      level: "debug",
      args: ["trace-data"],
    });
  });

  it("does NOT call renderer electronLog directly for plugin attribution", async () => {
    // Import the mocked electron-log to verify it was never called.
    // Since createPluginLog no longer imports electron-log, there should
    // be zero calls from the log path.
    const electronLog = await import("electron-log");

    const pluginId = "@test/js-log-no-direct";

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.log.info("test message");
      ctx.log.warn("test warning");
      ctx.log.error("test error");
      ctx.log.debug("test debug");
      return {};
    };

    const branded = defineJsComponent(factory);

    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: branded,
      mode: "append",
    });

    render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );

    await flushAsync();

    // electron-log must NOT have been called — all logs go through IPC.
    expect(electronLog.default.info).not.toHaveBeenCalled();
    expect(electronLog.default.warn).not.toHaveBeenCalled();
    expect(electronLog.default.error).not.toHaveBeenCalled();
    expect(electronLog.default.debug).not.toHaveBeenCalled();

    // But PLUGIN_LOG IPC must have been called.
    const logCalls = (mockIpcInvoke.mock.calls as unknown[][]).filter(
      (c) => c[0] === ipcEvent.PLUGIN_LOG
    );
    expect(logCalls.length).toBeGreaterThanOrEqual(4);
  });
});

describe("HtmlMountAdapter — live subscription failures and stale contexts", () => {
  function mountWith(
    pluginId: string,
    factory: JsComponent<Record<string, never>, PluginContract>
  ) {
    contributionRegistry.provide("toolbar.main", {
      pluginId,
      component: defineJsComponent(factory),
      mode: "append",
    });
    return render(
      <OverridableSlot tag="toolbar.main">
        <span>host</span>
      </OverridableSlot>
    );
  }

  it("propagates a rejected initial live subscription and does not follow later bridges", async () => {
    const pluginId = "@test/js-live-reject";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostLiveReject";
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });
    const errors: unknown[] = [];

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      try {
        ctx.events.on<{ n: number }>(eventKey, vi.fn());
      } catch (e) {
        errors.push(e);
      }
      try {
        ctx.data.on<number>(hostKey, vi.fn());
      } catch (e) {
        errors.push(e);
      }
      return {};
    };

    const failing = makeRecordingBridge(pluginId);
    const denied = new Error("denied");
    (failing.bridge.events as { on: unknown }).on = () => {
      throw denied;
    };
    (failing.bridge.data as { on: unknown }).on = () => {
      throw denied;
    };
    registerPluginBridge(pluginId, failing.bridge);

    mountWith(pluginId, factory);
    await flushAsync();
    expect(errors).toEqual([denied, denied]);

    const second = makeRecordingBridge(pluginId);
    act(() => {
      unregisterPluginBridge(pluginId);
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();
    expect(second.eventSubs).toHaveLength(0);
    expect(second.dataSubs).toHaveLength(0);

    cleanupHostEntry();
  });

  it("does not follow later bridges after the factory throws post-subscribe", async () => {
    const pluginId = "@test/js-factory-throws";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostFactoryThrows";
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });
    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctx.events.on<{ n: number }>(eventKey, vi.fn());
      ctx.data.on<number>(hostKey, vi.fn());
      throw new Error("factory failed");
    };

    const first = makeRecordingBridge(pluginId);
    registerPluginBridge(pluginId, first.bridge);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mountWith(pluginId, factory);
    await flushAsync();
    errorSpy.mockRestore();

    expect(screen.getByTitle("factory failed")).toBeTruthy();
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    const second = makeRecordingBridge(pluginId);
    act(() => {
      unregisterPluginBridge(pluginId);
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();
    expect(second.eventSubs).toHaveLength(0);
    expect(second.dataSubs).toHaveLength(0);

    cleanupHostEntry();
  });

  it("does not follow later bridges when the initial host-data callback unmounts", async () => {
    const pluginId = "@test/js-reentrant-unmount";
    const hostKey = "test.hostReentrantUnmount";
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });
    let ctxRef:
      | Parameters<JsComponent<Record<string, never>, PluginContract>>[2]
      | null = null;
    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      ctxRef = ctx;
      return {};
    };

    const first = makeRecordingBridge(pluginId);
    const originalOn = first.bridge.data.on as (...a: unknown[]) => unknown;
    let unmount: () => void = () => {};
    (first.bridge.data as { on: unknown }).on = (...a: unknown[]) => {
      const cb = a[a.length - 1] as (v: unknown) => void;
      cb(0);
      return originalOn.apply(first.bridge.data, a);
    };
    registerPluginBridge(pluginId, first.bridge);
    unmount = mountWith(pluginId, factory).unmount;
    await flushAsync();

    act(() => {
      ctxRef!.data.on<number>(hostKey, () => unmount());
    });
    await flushAsync();

    const second = makeRecordingBridge(pluginId);
    act(() => {
      unregisterPluginBridge(pluginId);
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();
    expect(second.dataSubs).toHaveLength(0);

    cleanupHostEntry();
  });

  it("returns a no-op disposable for subscriptions made after unmount", async () => {
    const pluginId = "@test/js-stale-ctx";
    const eventKey = `plugin:${pluginId}/ping`;
    const hostKey = "test.hostStaleCtx";
    const cleanupHostEntry = __registerHostEntryForTests(hostKey, {
      selector: () => 0,
    });
    let staleCtx:
      | Parameters<JsComponent<Record<string, never>, PluginContract>>[2]
      | null = null;

    const factory: JsComponent<Record<string, never>, PluginContract> = (
      _el,
      _props,
      ctx
    ) => {
      staleCtx = ctx;
      return {};
    };

    const first = makeRecordingBridge(pluginId);
    registerPluginBridge(pluginId, first.bridge);
    const { unmount } = mountWith(pluginId, factory);
    await flushAsync();
    unmount();
    await flushAsync();

    const ctx = staleCtx as unknown as NonNullable<typeof staleCtx>;
    const cb = vi.fn();
    act(() => {
      ctx.events.on<{ n: number }>(eventKey, cb);
      ctx.data.on<number>(hostKey, cb);
    });
    expect(first.eventSubs).toHaveLength(0);
    expect(first.dataSubs).toHaveLength(0);

    const second = makeRecordingBridge(pluginId);
    act(() => {
      unregisterPluginBridge(pluginId);
      registerPluginBridge(pluginId, second.bridge);
    });
    await flushAsync();
    expect(second.eventSubs).toHaveLength(0);
    expect(second.dataSubs).toHaveLength(0);
    expect(cb).not.toHaveBeenCalled();

    cleanupHostEntry();
  });
});
