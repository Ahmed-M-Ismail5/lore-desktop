// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import { closePerformanceSettings } from "@renderer/state/slices/performanceSettingsSlice";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PerformanceSettings } from "@shared/performanceSettings";
import type { ReactNode } from "react";

const dispatch = vi.fn();
let modalOpen = true;
let currentSettings: PerformanceSettings;

const getPerformanceSettings = vi.fn();
const setPerformanceSettings = vi.fn();
const pickPerformanceSharedStorePath = vi.fn();

const t = (key: string) => key;

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t }),
}));

vi.mock("@renderer/state/hooks", () => ({
  useAppDispatch: () => dispatch,
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({ performanceSettings: { modalOpen } }),
}));

vi.mock("@epicgames/eds-react", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  EDSProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  Modal: ({
    children,
    isOpen,
    "aria-label": ariaLabel,
  }: {
    children: ReactNode;
    isOpen: boolean;
    "aria-label"?: string;
  }) =>
    isOpen ? (
      <div role="dialog" aria-label={ariaLabel}>
        {children}
      </div>
    ) : null,
  Text: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  ProgressIndicator: () => <div role="progressbar" />,
  ModalHeader: () => null,
  ModalContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  ModalFooter: ({ closeButton }: { closeButton: ReactNode }) => (
    <>{closeButton}</>
  ),
  Button: ({
    children,
    onClick,
    disabled,
  }: {
    children: ReactNode;
    onClick?: () => void;
    disabled?: boolean;
  }) => (
    <button disabled={disabled} onClick={onClick}>
      {children}
    </button>
  ),
  Switch: ({
    checked,
    disabled,
    onChange,
    label,
  }: {
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
    label: string;
  }) => (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    />
  ),
}));

const { PerformanceSettingsModalConnected } =
  await import("../PerformanceSettingsModalConnected");

describe("PerformanceSettingsModalConnected", () => {
  beforeEach(() => {
    modalOpen = true;
    currentSettings = {
      useSharedStore: false,
      sharedStorePath: "",
      useBackgroundService: false,
      serviceRunning: false,
      serviceAvailable: true,
      serviceBinaryPath: "",
    };
    getPerformanceSettings.mockReset().mockResolvedValue(currentSettings);
    setPerformanceSettings.mockReset().mockImplementation(async (update) => {
      currentSettings = {
        ...currentSettings,
        ...(update.useSharedStore !== undefined
          ? { useSharedStore: update.useSharedStore }
          : {}),
        ...(update.useBackgroundService !== undefined
          ? {
              useBackgroundService: update.useBackgroundService,
              serviceRunning: update.useBackgroundService,
            }
          : {}),
        ...(update.clearSharedStorePath ? { sharedStorePath: "" } : {}),
      };
      return { settings: currentSettings, saved: true };
    });
    pickPerformanceSharedStorePath.mockReset().mockResolvedValue({
      canceled: false,
      settings: {
        ...currentSettings,
        useSharedStore: true,
        sharedStorePath: "/Volumes/FastSSD/store",
      },
    });
    Object.defineProperty(window, "api", {
      value: {
        getPerformanceSettings,
        setPerformanceSettings,
        pickPerformanceSharedStorePath,
      },
      configurable: true,
    });
  });

  afterEach(() => {
    cleanup();
    dispatch.mockReset();
  });

  it("renders nothing when closed", () => {
    modalOpen = false;

    const { container } = render(<PerformanceSettingsModalConnected />);

    expect(container.innerHTML).toBe("");
    expect(getPerformanceSettings).not.toHaveBeenCalled();
  });

  it("loads settings on open and toggles background service and shared store", async () => {
    render(<PerformanceSettingsModalConnected />);

    const serviceSwitch = await screen.findByRole("switch", {
      name: "performance.settings.backgroundService.label",
    });
    const sharedStoreSwitch = screen.getByRole("switch", {
      name: "performance.settings.sharedStore.label",
    });

    expect(serviceSwitch.getAttribute("aria-checked")).toBe("false");
    expect(sharedStoreSwitch.getAttribute("aria-checked")).toBe("false");

    fireEvent.click(serviceSwitch);
    await waitFor(() => {
      expect(setPerformanceSettings).toHaveBeenCalledWith({
        useBackgroundService: true,
      });
    });

    fireEvent.click(sharedStoreSwitch);
    await waitFor(() => {
      expect(setPerformanceSettings).toHaveBeenCalledWith({
        useSharedStore: true,
      });
    });
  });

  it("renders the shared store folder as a labelled read-only text field with its actions", async () => {
    currentSettings = {
      ...currentSettings,
      useSharedStore: true,
      sharedStorePath: "/Volumes/FastSSD/store",
    };
    getPerformanceSettings.mockResolvedValue(currentSettings);

    render(<PerformanceSettingsModalConnected />);

    expect(
      screen.getByRole("dialog", { name: "performance.settings.title" })
    ).toBeTruthy();
    const pathField = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "performance.settings.sharedStorePath.label",
    });
    expect(pathField.value).toBe("/Volumes/FastSSD/store");
    expect(pathField.readOnly).toBe(true);
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "performance.settings.sharedStorePath.choose",
      }).disabled
    ).toBe(false);
    expect(
      screen.getByRole("button", {
        name: "performance.settings.sharedStorePath.reset",
      })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "close" })).toBeTruthy();
  });

  it("shows the default location placeholder and disables the folder actions while the shared store is off", async () => {
    render(<PerformanceSettingsModalConnected />);

    const pathField = await screen.findByRole<HTMLInputElement>("textbox", {
      name: "performance.settings.sharedStorePath.label",
    });
    expect(pathField.value).toBe("");
    expect(pathField.placeholder).toBe(
      "performance.settings.sharedStorePath.default"
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "performance.settings.sharedStorePath.choose",
      }).disabled
    ).toBe(true);
    expect(
      screen.queryByRole("button", {
        name: "performance.settings.sharedStorePath.reset",
      })
    ).toBeNull();
  });

  it("keeps the current folder when the folder picker is cancelled", async () => {
    currentSettings = {
      ...currentSettings,
      useSharedStore: true,
      sharedStorePath: "/Volumes/Existing/store",
    };
    getPerformanceSettings.mockResolvedValue(currentSettings);
    pickPerformanceSharedStorePath.mockResolvedValue({ canceled: true });

    render(<PerformanceSettingsModalConnected />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "performance.settings.sharedStorePath.choose",
      })
    );

    await waitFor(() => {
      expect(pickPerformanceSharedStorePath).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole<HTMLButtonElement>("button", {
          name: "performance.settings.sharedStorePath.choose",
        }).disabled
      ).toBe(false);
    });
    expect(
      screen.getByRole<HTMLInputElement>("textbox", {
        name: "performance.settings.sharedStorePath.label",
      }).value
    ).toBe("/Volumes/Existing/store");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(setPerformanceSettings).not.toHaveBeenCalled();
  });

  it("shows the chosen folder after saving it and resets to the default location", async () => {
    currentSettings = { ...currentSettings, useSharedStore: true };
    getPerformanceSettings.mockResolvedValue(currentSettings);

    render(<PerformanceSettingsModalConnected />);

    fireEvent.click(
      await screen.findByRole("button", {
        name: "performance.settings.sharedStorePath.choose",
      })
    );

    await waitFor(() => {
      expect(pickPerformanceSharedStorePath).toHaveBeenCalledTimes(1);
      expect(
        screen.getByRole<HTMLInputElement>("textbox", {
          name: "performance.settings.sharedStorePath.label",
        }).value
      ).toBe("/Volumes/FastSSD/store");
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: "performance.settings.sharedStorePath.reset",
      })
    );

    await waitFor(() => {
      expect(setPerformanceSettings).toHaveBeenCalledWith({
        clearSharedStorePath: true,
      });
      expect(
        screen.getByRole<HTMLInputElement>("textbox", {
          name: "performance.settings.sharedStorePath.label",
        }).value
      ).toBe("");
    });
  });

  it("shows an error alert when saving fails and closes on Close button", async () => {
    setPerformanceSettings.mockResolvedValue({
      settings: currentSettings,
      saved: false,
      error: "serviceStartFailed",
    });

    render(<PerformanceSettingsModalConnected />);

    const serviceSwitch = await screen.findByRole("switch", {
      name: "performance.settings.backgroundService.label",
    });
    fireEvent.click(serviceSwitch);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "performance.settings.backgroundService.startFailed"
    );

    fireEvent.click(screen.getByRole("button", { name: "close" }));
    expect(dispatch).toHaveBeenCalledWith(closePerformanceSettings());
  });

  it("disables the toggle and explains why when the service is unavailable", async () => {
    getPerformanceSettings.mockResolvedValue({
      ...currentSettings,
      serviceAvailable: false,
    });

    render(<PerformanceSettingsModalConnected />);

    const serviceSwitch = await screen.findByRole("switch", {
      name: "performance.settings.backgroundService.label",
    });
    expect((serviceSwitch as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText("performance.settings.backgroundService.unavailable")
    ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps the toggle usable to turn a saved service off when unavailable", async () => {
    getPerformanceSettings.mockResolvedValue({
      ...currentSettings,
      useBackgroundService: true,
      serviceAvailable: false,
    });

    render(<PerformanceSettingsModalConnected />);

    const serviceSwitch = await screen.findByRole("switch", {
      name: "performance.settings.backgroundService.label",
    });
    expect((serviceSwitch as HTMLButtonElement).disabled).toBe(false);
    expect(
      screen.queryByText("performance.settings.backgroundService.unavailable")
    ).toBeNull();
  });

  it("shows the unavailable message once, as an alert, after a failed start", async () => {
    setPerformanceSettings.mockResolvedValue({
      settings: { ...currentSettings, serviceAvailable: false },
      saved: false,
      error: "serviceUnavailable",
    });

    render(<PerformanceSettingsModalConnected />);

    fireEvent.click(
      await screen.findByRole("switch", {
        name: "performance.settings.backgroundService.label",
      })
    );

    expect((await screen.findByRole("alert")).textContent).toBe(
      "performance.settings.backgroundService.unavailable"
    );
    expect(
      screen.getAllByText("performance.settings.backgroundService.unavailable")
    ).toHaveLength(1);
    expect(
      (
        screen.getByRole("switch", {
          name: "performance.settings.backgroundService.label",
        }) as HTMLButtonElement
      ).disabled
    ).toBe(true);
  });

  it("shows a translated message, not the raw IPC error, when a call rejects", async () => {
    setPerformanceSettings.mockRejectedValue(
      new Error(
        "Error invoking remote method: Lore error 32 at lore/src/remote/service_process.rs:42:6"
      )
    );

    render(<PerformanceSettingsModalConnected />);

    fireEvent.click(
      await screen.findByRole("switch", {
        name: "performance.settings.backgroundService.label",
      })
    );

    expect((await screen.findByRole("alert")).textContent).toBe(
      "performance.settings.saveFailed"
    );
  });
});
