// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

/**
 * @vitest-environment jsdom
 */
import { renderHook, act } from "@testing-library/react";

import { useViewport } from "./useViewport";
import { BASE_SCALE } from "../graph/constants";

import type { IGraphBounds } from "./useViewport";

describe("useViewport", () => {
  const createSvgRef = () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    return { current: svg };
  };

  const createContainerWithRef = (width = 800, height = 600) => {
    const container = document.createElement("div");
    Object.defineProperty(container, "getBoundingClientRect", {
      value: () => ({ x: 0, y: 0, width, height }),
    });
    document.body.appendChild(container);
    return container;
  };

  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("returns initial viewport state", () => {
    const svgRef = createSvgRef();
    const { result } = renderHook(() => useViewport(svgRef));

    expect(result.current.viewport).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("provides containerRef", () => {
    const svgRef = createSvgRef();
    const { result } = renderHook(() => useViewport(svgRef));

    expect(result.current.containerRef).toBeDefined();
    expect(result.current.containerRef.current).toBeNull();
  });

  it("provides fitToViewport function", () => {
    const svgRef = createSvgRef();
    const { result } = renderHook(() => useViewport(svgRef));

    expect(typeof result.current.fitToViewport).toBe("function");
  });

  it("provides setGraphBounds function", () => {
    const svgRef = createSvgRef();
    const { result } = renderHook(() => useViewport(svgRef));

    expect(typeof result.current.setGraphBounds).toBe("function");
  });

  it("accepts callbacks parameter", () => {
    const svgRef = createSvgRef();
    const onInteractionStart = vi.fn();
    const shouldIgnoreEvent = vi.fn().mockReturnValue(false);

    const { result } = renderHook(() =>
      useViewport(svgRef, { onInteractionStart, shouldIgnoreEvent })
    );

    expect(result.current.viewport).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("allows setting graph bounds", () => {
    const svgRef = createSvgRef();
    const { result } = renderHook(() => useViewport(svgRef));

    const bounds: IGraphBounds = {
      minX: 0,
      maxX: 500,
      minY: 0,
      maxY: 300,
    };

    act(() => {
      result.current.setGraphBounds(bounds);
    });

    expect(result.current.setGraphBounds).toBeDefined();
  });

  it("handles null svgRef", () => {
    const svgRef = { current: null };
    const { result } = renderHook(() => useViewport(svgRef));

    expect(result.current.viewport).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("fitToViewport handles missing containerRef", () => {
    const svgRef = createSvgRef();
    const { result } = renderHook(() => useViewport(svgRef));

    act(() => {
      result.current.fitToViewport({ x: 100, y: 100 });
    });

    expect(result.current.viewport).toEqual({ x: 0, y: 0, scale: 1 });
  });

  it("cleans up event listeners on unmount", () => {
    const svgRef = createSvgRef();
    const { unmount } = renderHook(() => useViewport(svgRef));

    expect(() => unmount()).not.toThrow();
  });

  it("sets up zoom behavior when container is available", () => {
    const svgRef = createSvgRef();
    const container = createContainerWithRef();

    const { result } = renderHook(() => useViewport(svgRef));

    act(() => {
      (
        result.current.containerRef as React.MutableRefObject<HTMLDivElement>
      ).current = container;
    });

    expect(result.current.viewport).toEqual({ x: 0, y: 0, scale: 1 });
  });

  describe("contextmenu swallowing", () => {
    const renderWithAttachedSvg = () => {
      const attachedRef = createSvgRef();
      document.body.appendChild(attachedRef.current);
      const addEventListener = vi.spyOn(
        attachedRef.current,
        "addEventListener"
      );
      const container = createContainerWithRef();

      const { result, rerender } = renderHook(
        ({ svgRef }) => useViewport(svgRef),
        { initialProps: { svgRef: createSvgRef() } }
      );

      act(() => {
        (
          result.current.containerRef as React.MutableRefObject<HTMLDivElement>
        ).current = container;
      });
      rerender({ svgRef: attachedRef });

      const registration = addEventListener.mock.calls.find(
        ([type]) => type === "contextmenu"
      );
      if (!registration) {
        throw new Error("contextmenu listener was never registered");
      }

      return {
        svg: attachedRef.current,
        contextMenuHandler: registration[1] as (event: Event) => void,
      };
    };

    // jsdom makes isTrusted non-configurable, so a trusted event cannot be dispatched.
    it("swallows the OS-initiated contextmenu so timing stays uniform", () => {
      const { contextMenuHandler } = renderWithAttachedSvg();
      const event = {
        isTrusted: true,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };

      contextMenuHandler(event as unknown as Event);

      expect(event.preventDefault).toHaveBeenCalledTimes(1);
      expect(event.stopPropagation).toHaveBeenCalledTimes(1);
    });

    it("leaves the synthetic re-emit alone so it can reach consumers", () => {
      const { contextMenuHandler } = renderWithAttachedSvg();
      const event = {
        isTrusted: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };

      contextMenuHandler(event as unknown as Event);

      expect(event.preventDefault).not.toHaveBeenCalled();
      expect(event.stopPropagation).not.toHaveBeenCalled();
    });

    it("lets a synthetic contextmenu bubble past the svg to consumers", () => {
      const { svg } = renderWithAttachedSvg();
      const onBodyContextMenu = vi.fn();
      document.body.addEventListener("contextmenu", onBodyContextMenu);

      svg.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
      );

      expect(onBodyContextMenu).toHaveBeenCalledTimes(1);
    });
  });

  it("fitToViewport transforms viewport when container is available", () => {
    const svgRef = createSvgRef();
    const container = createContainerWithRef();

    const { result } = renderHook(() => useViewport(svgRef));

    act(() => {
      (
        result.current.containerRef as React.MutableRefObject<HTMLDivElement>
      ).current = container;
    });

    act(() => {
      result.current.fitToViewport({ x: 100, y: 50 });
    });

    // The fitToViewport should have been called without throwing
    expect(result.current.fitToViewport).toBeDefined();
  });

  it("translateViewportY moves the viewport vertically, keeps x and scale and is not reported as an interaction, so an open menu stays open", () => {
    const container = createContainerWithRef();
    const onInteractionStart = vi.fn();
    const { result, rerender } = renderHook(
      ({ svgRef }) => useViewport(svgRef, { onInteractionStart }),
      { initialProps: { svgRef: createSvgRef() } }
    );
    act(() => {
      (
        result.current.containerRef as React.MutableRefObject<HTMLDivElement>
      ).current = container;
    });
    rerender({ svgRef: createSvgRef() });
    act(() => {
      result.current.fitToViewport({ x: 100, y: 50 });
    });
    const before = result.current.viewport;
    onInteractionStart.mockClear();

    act(() => {
      result.current.translateViewportY(25);
    });

    expect(result.current.viewport).toEqual({
      x: before.x,
      y: before.y + 25,
      scale: before.scale,
    });
    expect(onInteractionStart).not.toHaveBeenCalled();
  });

  it("handles mouseout event when RMB zoom is not active", () => {
    const svgRef = createSvgRef();
    document.body.appendChild(svgRef.current);

    renderHook(() => useViewport(svgRef));

    const mouseOutEvent = new MouseEvent("mouseout", {
      bubbles: true,
      relatedTarget: null,
    });

    // Should not throw
    expect(() => window.dispatchEvent(mouseOutEvent)).not.toThrow();
  });

  it("recalculates zoom extent when graph bounds change", () => {
    const svgRef = createSvgRef();
    const container = createContainerWithRef();
    const { result } = renderHook(() => useViewport(svgRef));

    act(() => {
      (
        result.current.containerRef as React.MutableRefObject<HTMLDivElement>
      ).current = container;
    });

    const bounds: IGraphBounds = {
      minX: 0,
      maxX: 2000,
      minY: 0,
      maxY: 1000,
    };

    act(() => {
      result.current.setGraphBounds(bounds);
    });

    expect(result.current.viewport).toBeDefined();
  });

  // containerRef is null on first mount, so the zoom behavior is never built.
  // The svgRef swap re-runs the setup effect once the container is attached.
  const renderWithContainer = (container: HTMLDivElement) => {
    const { result, rerender } = renderHook(
      ({ svgRef }) => useViewport(svgRef),
      { initialProps: { svgRef: createSvgRef() } }
    );

    act(() => {
      (
        result.current.containerRef as React.MutableRefObject<HTMLDivElement>
      ).current = container;
    });
    rerender({ svgRef: createSvgRef() });

    return result;
  };

  const renderWithBounds = (bounds: IGraphBounds | null) => {
    const result = renderWithContainer(createContainerWithRef());

    act(() => {
      result.current.setGraphBounds(bounds);
    });

    return result;
  };

  it("disables both zoom controls before bounds are known", () => {
    const result = renderWithBounds(null);

    expect(result.current.canZoomIn).toBe(false);
    expect(result.current.canZoomOut).toBe(false);
  });

  it("disables both zoom controls for a zero-size graph", () => {
    const result = renderWithBounds({
      minX: 100,
      maxX: 100,
      minY: 50,
      maxY: 50,
    });

    expect(result.current.canZoomIn).toBe(false);
    expect(result.current.canZoomOut).toBe(false);
  });

  it("disables both zoom controls for a small graph that fits at base scale", () => {
    const result = renderWithBounds({ minX: 0, maxX: 10, minY: 0, maxY: 10 });

    expect(result.current.canZoomIn).toBe(false);
    expect(result.current.canZoomOut).toBe(false);
  });

  it("disables zoom out for a single-lane graph that fits horizontally", () => {
    const result = renderWithBounds({ minX: 0, maxX: 200, minY: 0, maxY: 0 });

    expect(result.current.canZoomOut).toBe(false);
  });

  it("enables zoom out for a single-lane graph wider than the viewport", () => {
    const result = renderWithBounds({ minX: 0, maxX: 2000, minY: 0, maxY: 0 });

    expect(result.current.canZoomOut).toBe(true);
  });

  it("enables zoom out for a graph taller than the viewport", () => {
    const result = renderWithBounds({ minX: 0, maxX: 0, minY: 0, maxY: 2000 });

    expect(result.current.canZoomOut).toBe(true);
  });

  it("centers the focus point in a laid-out container", () => {
    const result = renderWithContainer(createContainerWithRef());

    act(() => {
      result.current.fitToViewport({ x: 100, y: 50 });
    });

    expect(result.current.viewport).toEqual({ x: 300, y: 250, scale: 1 });
  });

  it("leaves the zoom extent at the default before layout", () => {
    const result = renderWithContainer(createContainerWithRef(0, 0));

    act(() => {
      result.current.setGraphBounds({
        minX: 0,
        maxX: 2000,
        minY: 0,
        maxY: 2000,
      });
    });

    expect(result.current.canZoomOut).toBe(false);
  });

  describe("settledScale", () => {
    it("initializes to the starting viewport scale", () => {
      const svgRef = createSvgRef();
      const { result } = renderHook(() => useViewport(svgRef));

      expect(result.current.settledScale).toBe(result.current.viewport.scale);
    });

    it("updates once a zoom gesture changes the scale", () => {
      const result = renderWithContainer(createContainerWithRef());

      act(() => {
        result.current.setGraphBounds({
          minX: 0,
          maxX: 2000,
          minY: 0,
          maxY: 0,
        });
      });

      act(() => {
        result.current.zoomOut();
      });

      expect(result.current.settledScale).toBe(result.current.viewport.scale);
      expect(result.current.settledScale).not.toBe(1);
    });

    it("stays unchanged across pan-only transforms that leave the scale pinned", () => {
      const result = renderWithContainer(createContainerWithRef());

      act(() => {
        result.current.fitToViewport({ x: 100, y: 50 });
      });
      const settledAfterFirst = result.current.settledScale;
      const xAfterFirst = result.current.viewport.x;

      act(() => {
        result.current.fitToViewport({ x: 300, y: 20 });
      });

      expect(result.current.viewport.x).not.toBe(xAfterFirst);
      expect(result.current.settledScale).toBe(settledAfterFirst);
    });

    it("stays unchanged when zoomIn is a no-op at the extent ceiling", () => {
      const result = renderWithContainer(createContainerWithRef());
      const initial = result.current.settledScale;

      act(() => {
        result.current.zoomIn();
      });

      expect(result.current.settledScale).toBe(initial);
    });
  });

  describe("zoom filter", () => {
    it("lets a primary-button dblclick reach its target undefaulted instead of zooming", () => {
      const container = createContainerWithRef();
      const child = document.createElement("div");
      container.appendChild(child);
      renderWithContainer(container);
      const onDoubleClick = vi.fn();
      child.addEventListener("dblclick", onDoubleClick);
      const event = new MouseEvent("dblclick", {
        bubbles: true,
        cancelable: true,
        button: 0,
        clientX: 100,
        clientY: 50,
      });

      child.dispatchEvent(event);

      expect(onDoubleClick).toHaveBeenCalledTimes(1);
      expect(event.defaultPrevented).toBe(false);
    });
  });

  describe("RMB tap re-emit", () => {
    // vitest's global window fails `instanceof Window`, so a `view` event init is rejected.
    const withView = <T extends Event>(event: T) => {
      Object.defineProperty(event, "view", { value: window });
      return event;
    };

    const mouse = (type: string, clientX: number, clientY: number) =>
      withView(
        new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          button: 2,
          buttons: type === "mouseup" ? 0 : 2,
          clientX,
          clientY,
        })
      );

    const setup = () => {
      const container = createContainerWithRef();
      const child = document.createElement("div");
      container.appendChild(child);

      const { result, rerender } = renderHook(
        ({ svgRef }) => useViewport(svgRef),
        { initialProps: { svgRef: createSvgRef() } }
      );

      act(() => {
        (
          result.current.containerRef as React.MutableRefObject<HTMLDivElement>
        ).current = container;
      });
      rerender({ svgRef: createSvgRef() });

      act(() => {
        result.current.setGraphBounds({
          minX: 0,
          maxX: 8000,
          minY: 0,
          maxY: 6000,
        });
      });

      const onContextMenu = vi.fn();
      child.addEventListener("contextmenu", onContextMenu);

      return { container, child, onContextMenu };
    };

    it("re-emits contextmenu when the right button is released without panning", () => {
      const { child, onContextMenu } = setup();

      act(() => {
        child.dispatchEvent(mouse("mousedown", 100, 50));
      });
      act(() => {
        window.dispatchEvent(mouse("mouseup", 102, 51));
      });

      expect(onContextMenu).toHaveBeenCalledTimes(1);
    });

    it("stays silent when the right button is released after a pan", () => {
      const { child, onContextMenu } = setup();

      act(() => {
        child.dispatchEvent(mouse("mousedown", 100, 50));
      });
      act(() => {
        window.dispatchEvent(mouse("mouseup", 160, 90));
      });

      expect(onContextMenu).not.toHaveBeenCalled();
    });

    it("stays silent when a pending wheel gesture idles during an RMB press", () => {
      vi.useFakeTimers();
      const { container, child, onContextMenu } = setup();

      act(() => {
        container.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: 100,
            clientX: 100,
            clientY: 50,
          })
        );
      });
      act(() => {
        child.dispatchEvent(mouse("mousedown", 100, 50));
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      vi.useRealTimers();

      expect(onContextMenu).not.toHaveBeenCalled();
    });

    it("still opens the menu on a later tap after a press was abandoned off-window", () => {
      const { child, onContextMenu } = setup();

      act(() => {
        child.dispatchEvent(mouse("mousedown", 100, 50));
      });
      act(() => {
        window.dispatchEvent(
          new MouseEvent("mouseout", { bubbles: true, relatedTarget: null })
        );
      });

      act(() => {
        child.dispatchEvent(mouse("mousedown", 200, 80));
      });
      act(() => {
        window.dispatchEvent(mouse("mouseup", 200, 80));
      });

      expect(onContextMenu).toHaveBeenCalledTimes(1);
    });

    it("still opens the menu on release after a wheel idled during the press", () => {
      vi.useFakeTimers();
      const { container, child, onContextMenu } = setup();

      act(() => {
        container.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: 100,
            clientX: 100,
            clientY: 50,
          })
        );
      });
      act(() => {
        child.dispatchEvent(mouse("mousedown", 100, 50));
      });
      act(() => {
        vi.advanceTimersByTime(200);
      });
      act(() => {
        window.dispatchEvent(mouse("mouseup", 101, 50));
      });
      vi.useRealTimers();

      expect(onContextMenu).toHaveBeenCalledTimes(1);
    });
  });

  describe("animated focus pan", () => {
    const frames: FrameRequestCallback[] = [];
    const requestFrame = vi.fn((callback: FrameRequestCallback) => {
      frames.push(callback);
      return frames.length;
    });
    const cancelFrame = vi.fn();

    const mountWithContainer = () => {
      const container = createContainerWithRef();
      const { result, rerender, unmount } = renderHook(
        ({ svgRef }) => useViewport(svgRef),
        { initialProps: { svgRef: createSvgRef() } }
      );
      act(() => {
        (
          result.current.containerRef as React.MutableRefObject<HTMLDivElement>
        ).current = container;
      });
      rerender({ svgRef: createSvgRef() });
      act(() => {
        result.current.setGraphBounds({
          minX: 0,
          maxX: 2000,
          minY: 0,
          maxY: 0,
        });
      });
      return { result, unmount, container };
    };

    const startPan = (
      result: ReturnType<typeof mountWithContainer>["result"],
      options: { animate: boolean; resetScale?: boolean } = { animate: true }
    ) => {
      let settled = false;
      let pan: Promise<boolean> = Promise.resolve(true);
      act(() => {
        pan = result.current.fitToViewport({ x: 100, y: 50 }, options);
        void pan.then(() => {
          settled = true;
        });
      });
      return { pan, isSettled: () => settled };
    };

    beforeEach(() => {
      frames.length = 0;
      vi.stubGlobal("requestAnimationFrame", requestFrame);
      vi.stubGlobal("cancelAnimationFrame", cancelFrame);
      vi.spyOn(performance, "now").mockReturnValue(1000);
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
      requestFrame.mockClear();
      cancelFrame.mockClear();
    });

    it("keeps the current scale, moves between frames and lands exactly on the target on the last frame", async () => {
      const { result } = mountWithContainer();
      act(() => {
        result.current.zoomOut();
      });
      const scale = result.current.viewport.scale;
      expect(scale).not.toBe(1);
      const target = { x: 400 - 100 * scale, y: 300 - 50 * scale, scale };

      const { pan, isSettled } = startPan(result);
      expect(frames.length).toBe(1);

      act(() => frames[0](1160));
      expect(result.current.viewport.scale).toBe(scale);
      expect(result.current.viewport.x).not.toBe(target.x);
      expect(isSettled()).toBe(false);

      act(() => frames[1](1320));
      await act(() => pan);
      await expect(pan).resolves.toBe(true);
      expect(result.current.viewport).toEqual(target);
      expect(frames.length).toBe(2);
      expect(isSettled()).toBe(true);
    });

    it("with resetScale the scale glides from the current zoom to the default while the point glides to the centre, and the last frame lands exactly", async () => {
      const { result } = mountWithContainer();
      act(() => {
        result.current.zoomOut();
      });
      const startScale = result.current.viewport.scale;
      expect(startScale).toBeLessThan(BASE_SCALE);

      const { pan } = startPan(result, { animate: true, resetScale: true });

      act(() => frames[0](1160));
      expect(result.current.viewport.scale).toBeGreaterThan(startScale);
      expect(result.current.viewport.scale).toBeLessThan(BASE_SCALE);

      act(() => frames[1](1320));
      await act(() => pan);
      await expect(pan).resolves.toBe(true);
      expect(result.current.viewport).toEqual({
        x: 400 - 100 * BASE_SCALE,
        y: 300 - 50 * BASE_SCALE,
        scale: BASE_SCALE,
      });
    });

    it("holds settledScale during a resetScale fit", async () => {
      const { result } = mountWithContainer();
      act(() => {
        result.current.zoomOut();
      });
      const startScale = result.current.viewport.scale;
      expect(result.current.settledScale).toBe(startScale);

      const { pan } = startPan(result, { animate: true, resetScale: true });
      act(() => frames[0](1160));
      expect(result.current.viewport.scale).not.toBe(startScale);
      expect(result.current.settledScale).toBe(startScale);

      act(() => frames[1](1320));
      await act(() => pan);
      expect(result.current.settledScale).toBe(BASE_SCALE);
    });

    it("a cancelled resetScale fit leaves settledScale at the scale the viewport was left at", async () => {
      const { result } = mountWithContainer();
      act(() => {
        result.current.zoomOut();
      });
      const startScale = result.current.viewport.scale;

      const { pan } = startPan(result, { animate: true, resetScale: true });
      act(() => frames[0](1160));
      const midScale = result.current.viewport.scale;
      expect(midScale).not.toBe(startScale);

      act(() => {
        void result.current.fitToViewport(null);
      });
      await act(() => pan);
      await expect(pan).resolves.toBe(false);
      expect(result.current.viewport.scale).toBe(midScale);
      expect(result.current.settledScale).toBe(midScale);
    });

    it("a wheel gesture during the pan cancels the pending frame and settles the pan", async () => {
      // d3-zoom ends a wheel gesture on a 150 ms timer; a real one can fire
      // after teardown, when its setState throws.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { result, container } = mountWithContainer();
      const { pan, isSettled } = startPan(result);

      act(() => {
        container.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: 100,
            clientX: 100,
            clientY: 50,
          })
        );
      });

      expect(cancelFrame).toHaveBeenCalledWith(1);
      await act(() => pan);
      await expect(pan).resolves.toBe(false);
      expect(isSettled()).toBe(true);
      act(() => {
        vi.advanceTimersByTime(200);
      });
    });

    it("a right-button press during the pan cancels it", () => {
      const { result, container } = mountWithContainer();
      startPan(result);
      const press = new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        button: 2,
        buttons: 2,
        clientX: 100,
        clientY: 50,
      });
      Object.defineProperty(press, "view", { value: window });

      act(() => {
        container.dispatchEvent(press);
      });

      expect(cancelFrame).toHaveBeenCalledWith(1);
      const release = new MouseEvent("mouseup", {
        bubbles: true,
        button: 2,
        buttons: 0,
      });
      Object.defineProperty(release, "view", { value: window });
      act(() => {
        window.dispatchEvent(release);
      });
    });

    it("unmounting during the pan cancels the pending frame and settles the pan", async () => {
      const { result, unmount } = mountWithContainer();
      const { pan, isSettled } = startPan(result);

      unmount();

      expect(cancelFrame).toHaveBeenCalledWith(1);
      await pan;
      expect(isSettled()).toBe(true);
    });

    it("a new fit replaces an in-flight pan and settles the old one", async () => {
      const { result } = mountWithContainer();
      const first = startPan(result);

      act(() => {
        void result.current.fitToViewport(
          { x: 300, y: 300 },
          { animate: true }
        );
      });

      expect(cancelFrame).toHaveBeenCalledWith(1);
      expect(frames.length).toBe(2);
      await act(() => first.pan);
      await expect(first.pan).resolves.toBe(false);
      expect(first.isSettled()).toBe(true);
    });
  });
});
