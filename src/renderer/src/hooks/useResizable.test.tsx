// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// @vitest-environment jsdom

import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  preloadResizableSize,
  resetResizableSessionSizes,
  useResizable,
} from "./useResizable";

import type { UseResizableOptions } from "./useResizable";

const api = vi.hoisted(() => ({
  loadAppSettings: vi.fn(),
  saveAppSettings: vi.fn(),
}));

type Rect = { left: number; top: number; width: number; height: number };

function Resizable(props: UseResizableOptions) {
  const { targetRef, handleProps } = useResizable(props);
  return (
    <div ref={targetRef} data-testid="target">
      <div {...handleProps} aria-label="resize" />
    </div>
  );
}

async function setup(options: UseResizableOptions, rect: Partial<Rect> = {}) {
  await act(async () => {
    render(<Resizable {...options} />);
  });
  const target = screen.getByTestId("target");
  const box: Rect = { left: 0, top: 0, width: 200, height: 200, ...rect };
  target.getBoundingClientRect = () =>
    ({
      ...box,
      right: box.left + box.width,
      bottom: box.top + box.height,
    }) as DOMRect;
  const style = target.style;
  for (const dimension of ["width", "height"] as const) {
    Object.defineProperty(style, dimension, {
      configurable: true,
      get: () => `${box[dimension]}px`,
      set: (v: string) => {
        box[dimension] = parseFloat(v);
      },
    });
  }
  return { handle: screen.getByRole("separator"), box };
}

describe("useResizable", () => {
  beforeEach(() => {
    window.innerWidth = 1000;
    window.innerHeight = 800;
    resetResizableSessionSizes();
    api.loadAppSettings.mockReset().mockResolvedValue({ theme: "x" });
    api.saveAppSettings.mockReset().mockResolvedValue(undefined);
    (window as unknown as { api: typeof api }).api = api;
    Element.prototype.setPointerCapture = vi.fn();
    Element.prototype.releasePointerCapture = vi.fn();
  });

  afterEach(cleanup);

  it("sizes a horizontal end-edge handle from the element's left edge", async () => {
    const { handle, box } = await setup(
      { axis: "horizontal", edge: "end", min: 100, max: 500 },
      { left: 300 }
    );
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 550 });
    expect(box.width).toBe(250);
    expect(handle.getAttribute("aria-valuenow")).toBe("250");
  });

  it("sizes a horizontal start-edge handle from the element's right edge", async () => {
    const { handle, box } = await setup(
      { axis: "horizontal", edge: "start", min: 100, max: 500 },
      { left: 600, width: 200 }
    );
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 500 });
    expect(box.width).toBe(300);
  });

  it("sizes a vertical start-edge handle from the element's bottom edge", async () => {
    const { handle, box } = await setup(
      { axis: "vertical", edge: "start", min: 100, max: 500 },
      { top: 400, height: 200 }
    );
    expect(handle.getAttribute("aria-orientation")).toBe("horizontal");
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 250 });
    expect(box.height).toBe(350);
    expect(box.width).toBe(200);
  });

  it("sizes a vertical end-edge handle from the element's top edge", async () => {
    const { handle, box } = await setup(
      { axis: "vertical", edge: "end", min: 100, max: 500 },
      { top: 100 }
    );
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 400 });
    expect(box.height).toBe(300);
  });

  it("clamps the drag to pixel bounds", async () => {
    const { handle, box } = await setup({
      axis: "horizontal",
      edge: "end",
      min: 120,
      max: 480,
    });
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 900 });
    expect(box.width).toBe(480);
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 10 });
    expect(box.width).toBe(120);
  });

  it("resolves window-fraction bounds against the axis's window size", async () => {
    const { handle, box } = await setup({
      axis: "vertical",
      edge: "end",
      min: { windowFraction: 0.1 },
      max: { windowFraction: 0.5 },
    });
    expect(handle.getAttribute("aria-valuemin")).toBe("80");
    expect(handle.getAttribute("aria-valuemax")).toBe("400");
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 700 });
    expect(box.height).toBe(400);
  });

  it("saves once on release, not while dragging", async () => {
    const { handle } = await setup({
      axis: "horizontal",
      edge: "end",
      min: 100,
      max: 500,
      settingKey: "pluginsScreenSidebarWidth",
    });
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 350 });
    expect(api.saveAppSettings).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });
    expect(api.saveAppSettings).toHaveBeenCalledTimes(1);
    expect(api.saveAppSettings).toHaveBeenCalledWith({
      pluginsScreenSidebarWidth: 350,
    });

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 400 });
    expect(handle.hasAttribute("data-resizing")).toBe(false);
  });

  it("does not save without a setting key", async () => {
    const { handle } = await setup({ axis: "horizontal", edge: "end" });
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });
    expect(api.saveAppSettings).not.toHaveBeenCalled();
  });

  it("steps with the vertical arrow keys toward the handle's edge", async () => {
    const { handle, box } = await setup({
      axis: "vertical",
      edge: "start",
      min: 100,
      max: 500,
    });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(box.height).toBe(216);
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(box.height).toBe(184);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(box.height).toBe(184);
    fireEvent.keyDown(handle, { key: "End" });
    expect(box.height).toBe(500);
  });

  it("reports the size to onResize instead of writing the element", async () => {
    const onResize = vi.fn();
    const { handle, box } = await setup({
      axis: "vertical",
      edge: "start",
      measureFrom: "window",
      onResize,
    });
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientY: 600 });
    expect(onResize).toHaveBeenLastCalledWith(200);
    expect(box.height).toBe(200);
  });

  it("restores the saved setting when no initial size is given", async () => {
    api.loadAppSettings.mockResolvedValue({ pluginsScreenSidebarWidth: 333 });
    await act(async () => {
      render(
        <Resizable
          axis="horizontal"
          edge="end"
          settingKey="pluginsScreenSidebarWidth"
        />
      );
    });
    expect(screen.getByTestId("target").style.width).toBe("333px");
  });

  it("restores the size saved this session over a stale initial size", async () => {
    const options: UseResizableOptions = {
      axis: "horizontal",
      edge: "end",
      min: 100,
      max: 500,
      settingKey: "fileBrowserSidebarWidth",
      initialSize: 150,
    };
    const { handle } = await setup(options);
    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 420 });
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });
    cleanup();

    await act(async () => {
      render(<Resizable {...options} />);
    });
    expect(screen.getByTestId("target").style.width).toBe("420px");
  });

  it("keeps the chosen size when the window shrinks and grows back", async () => {
    const { handle, box } = await setup({
      axis: "horizontal",
      edge: "end",
      max: { windowFraction: 0.5 },
    });
    fireEvent.keyDown(handle, { key: "End" });
    expect(box.width).toBe(500);
    window.innerWidth = 600;
    fireEvent(window, new Event("resize"));
    expect(box.width).toBe(300);
    window.innerWidth = 1000;
    fireEvent(window, new Event("resize"));
    expect(box.width).toBe(500);
  });

  it("steps from the rendered size when layout renders less than requested", async () => {
    const { handle, box } = await setup({
      axis: "vertical",
      edge: "start",
      max: 600,
    });
    fireEvent.keyDown(handle, { key: "End" });
    expect(box.height).toBe(600);
    box.height = 300;
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(box.height).toBe(284);
  });

  it("ignores secondary buttons and other pointers", async () => {
    const { handle, box } = await setup({
      axis: "horizontal",
      edge: "end",
      settingKey: "pluginsScreenSidebarWidth",
    });
    fireEvent.pointerDown(handle, { pointerId: 1, button: 2 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 300 });
    expect(box.width).toBe(200);

    fireEvent.pointerDown(handle, { pointerId: 1 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 300 });
    expect(box.width).toBe(200);
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 2 });
    });
    expect(handle.hasAttribute("data-resizing")).toBe(true);
    expect(api.saveAppSettings).not.toHaveBeenCalled();
  });

  it("stops listening when unmounted mid-drag", async () => {
    const { handle } = await setup({
      axis: "horizontal",
      edge: "end",
      settingKey: "pluginsScreenSidebarWidth",
    });
    fireEvent.pointerDown(handle, { pointerId: 1 });
    cleanup();
    await act(async () => {
      fireEvent.pointerUp(window, { pointerId: 1 });
    });
    expect(api.saveAppSettings).not.toHaveBeenCalled();
  });

  it("applies a preloaded size on the first mount", async () => {
    api.loadAppSettings.mockResolvedValue({ pluginsScreenSidebarWidth: 444 });
    preloadResizableSize("pluginsScreenSidebarWidth");
    await act(async () => undefined);
    api.loadAppSettings.mockReturnValue(new Promise(() => undefined));
    render(
      <Resizable
        axis="horizontal"
        edge="end"
        settingKey="pluginsScreenSidebarWidth"
      />
    );
    expect(screen.getByTestId("target").style.width).toBe("444px");
  });
});
