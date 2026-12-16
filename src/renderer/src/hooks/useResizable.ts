// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";

import type { AppSettings } from "@shared/appSettings";
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";

export type ResizeBound = number | { windowFraction: number };

export type ResizableSettingKey = keyof Pick<
  AppSettings,
  "fileBrowserSidebarWidth" | "pluginsScreenSidebarWidth"
>;

export interface UseResizableOptions {
  axis: "horizontal" | "vertical";
  // The edge of the resized element that the handle sits on.
  edge: "start" | "end";
  min?: ResizeBound;
  max?: ResizeBound;
  // "window" measures from the window edge, for a panel that has no element
  // in this document.
  measureFrom?: "element" | "window";
  settingKey?: ResizableSettingKey;
  initialSize?: number;
  // Replaces the inline size write, for a size applied outside this document.
  onResize?: (size: number) => void;
}

const KEYBOARD_STEP_PX = 16;

const KEYS = {
  horizontal: { decrease: "ArrowLeft", increase: "ArrowRight" },
  vertical: { decrease: "ArrowUp", increase: "ArrowDown" },
} as const;

// Sizes saved this session. The startup settings snapshot goes stale after a
// save, and a screen that remounts on every open must see the latest size.
const sessionSizes: Partial<Record<ResizableSettingKey, number>> = {};

export function resetResizableSessionSizes() {
  for (const key of Object.keys(sessionSizes) as ResizableSettingKey[]) {
    delete sessionSizes[key];
  }
}

function loadSavedSize(settingKey: ResizableSettingKey) {
  return window.api.loadAppSettings().then((settings) => {
    const size = settings[settingKey];
    if (typeof size === "number" && sessionSizes[settingKey] === undefined) {
      sessionSizes[settingKey] = size;
    }
    return sessionSizes[settingKey];
  });
}

// Loads a saved size ahead of the first mount, for a component that mounts
// fresh on every open and would otherwise paint its default size first.
export function preloadResizableSize(settingKey: ResizableSettingKey) {
  if (sessionSizes[settingKey] !== undefined) return;
  loadSavedSize(settingKey).catch(() => undefined);
}

function resolveBound(
  bound: ResizeBound | undefined,
  axis: UseResizableOptions["axis"],
  fallback: number
) {
  if (bound === undefined) return fallback;
  if (typeof bound === "number") return bound;
  const windowSize =
    axis === "horizontal" ? window.innerWidth : window.innerHeight;
  return Math.ceil(windowSize * bound.windowFraction);
}

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(min, value), max);

export function useResizable<
  T extends HTMLElement = HTMLDivElement,
  H extends HTMLElement = HTMLDivElement,
>(options: UseResizableOptions) {
  const targetRef = useRef<T>(null);
  const handleRef = useRef<H>(null);
  const optionsRef = useRef(options);
  const endDragRef = useRef<(() => void) | null>(null);
  // The size the user chose, kept apart from the applied size so a window
  // too small for it clamps temporarily and growing the window restores it.
  const preferredSizeRef = useRef<number | null>(null);
  const appliedSizeRef = useRef<number | null>(null);
  const userResizedRef = useRef(false);

  useLayoutEffect(() => {
    optionsRef.current = options;
  });

  const getBounds = useCallback(() => {
    const { axis, min, max } = optionsRef.current;
    return {
      min: resolveBound(min, axis, 0),
      max: resolveBound(max, axis, Infinity),
    };
  }, []);

  const getRenderedSize = useCallback(() => {
    const rect = targetRef.current?.getBoundingClientRect();
    if (!rect) return 0;
    return optionsRef.current.axis === "horizontal" ? rect.width : rect.height;
  }, []);

  // Writes go straight to the DOM so the resized contents do not re-render
  // on every pointer move or key press.
  const applySize = useCallback((size: number) => {
    const { axis, onResize } = optionsRef.current;
    appliedSizeRef.current = size;
    if (onResize) {
      onResize(size);
    } else if (targetRef.current) {
      targetRef.current.style[axis === "horizontal" ? "width" : "height"] =
        `${size}px`;
    }
    // Without a target there is no separator to describe.
    if (targetRef.current) {
      handleRef.current?.setAttribute(
        "aria-valuenow",
        String(Math.round(size))
      );
    }
  }, []);

  const resizeTo = useCallback(
    (size: number) => {
      userResizedRef.current = true;
      preferredSizeRef.current = size;
      applySize(size);
    },
    [applySize]
  );

  const persistSize = useCallback(async () => {
    const { settingKey } = optionsRef.current;
    const size = preferredSizeRef.current;
    if (!settingKey || !targetRef.current || size === null) return;
    sessionSizes[settingKey] = size;
    // Main merges into the stored settings; sending one key avoids
    // overwriting a concurrent save with a stale read.
    await window.api.saveAppSettings({ [settingKey]: size });
  }, []);

  const syncBounds = useCallback(() => {
    const handle = handleRef.current;
    if (!targetRef.current || !handle) return;
    const { min, max } = getBounds();
    handle.setAttribute("aria-valuemin", String(min));
    if (Number.isFinite(max)) {
      handle.setAttribute("aria-valuemax", String(max));
    }
    if (preferredSizeRef.current !== null) {
      applySize(clamp(preferredSizeRef.current, min, max));
      return;
    }
    // A natural size is left to CSS; zero means the element is not laid out.
    const size = getRenderedSize();
    if (size > 0) {
      handle.setAttribute("aria-valuenow", String(Math.round(size)));
    }
  }, [applySize, getBounds, getRenderedSize]);

  useLayoutEffect(() => {
    const { settingKey, initialSize } = optionsRef.current;
    let active = true;
    const restore = (size: number | undefined) => {
      if (!active || userResizedRef.current) return;
      if (typeof size === "number" && size > 0) {
        preferredSizeRef.current = size;
      }
      syncBounds();
    };

    const sessionSize = settingKey ? sessionSizes[settingKey] : undefined;
    if (sessionSize !== undefined || initialSize !== undefined || !settingKey) {
      restore(sessionSize ?? initialSize);
    } else {
      syncBounds();
      loadSavedSize(settingKey)
        .then(restore)
        .catch(() => undefined);
    }

    window.addEventListener("resize", syncBounds);
    return () => {
      active = false;
      window.removeEventListener("resize", syncBounds);
    };
  }, [syncBounds, options.initialSize]);

  useEffect(() => () => endDragRef.current?.(), []);

  const onPointerDown = useCallback(
    (e: ReactPointerEvent) => {
      if (e.button !== 0) return;
      endDragRef.current?.();
      const { axis, edge, measureFrom } = optionsRef.current;
      const { min, max } = getBounds();
      const pointerId = e.pointerId;
      const handle = handleRef.current;
      const horizontal = axis === "horizontal";

      // The edge opposite the handle stays put during the drag.
      let anchor: number;
      if (measureFrom === "window" || !targetRef.current) {
        const windowSize = horizontal ? window.innerWidth : window.innerHeight;
        anchor = edge === "end" ? 0 : windowSize;
      } else {
        const rect = targetRef.current.getBoundingClientRect();
        if (horizontal) anchor = edge === "end" ? rect.left : rect.right;
        else anchor = edge === "end" ? rect.top : rect.bottom;
      }
      const direction = edge === "end" ? 1 : -1;

      handle?.setPointerCapture(pointerId);
      handle?.setAttribute("data-resizing", "");

      function onPointerMove(event: PointerEvent) {
        if (event.pointerId !== pointerId) return;
        const position = horizontal ? event.clientX : event.clientY;
        resizeTo(clamp((position - anchor) * direction, min, max));
      }
      function endDrag() {
        window.removeEventListener("pointermove", onPointerMove);
        window.removeEventListener("pointerup", onPointerUp);
        window.removeEventListener("pointercancel", onPointerUp);
        handle?.removeAttribute("data-resizing");
        if (handle?.hasPointerCapture?.(pointerId)) {
          handle.releasePointerCapture(pointerId);
        }
        endDragRef.current = null;
      }
      function onPointerUp(event: PointerEvent) {
        if (event.pointerId !== pointerId) return;
        endDrag();
        void persistSize();
      }

      window.addEventListener("pointermove", onPointerMove);
      window.addEventListener("pointerup", onPointerUp);
      window.addEventListener("pointercancel", onPointerUp);
      endDragRef.current = endDrag;
    },
    [getBounds, persistSize, resizeTo]
  );

  const onKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (!targetRef.current) return;
      const { axis, edge } = optionsRef.current;
      const { min, max } = getBounds();
      const keys = KEYS[axis];
      const step = edge === "end" ? KEYBOARD_STEP_PX : -KEYBOARD_STEP_PX;
      // Step from what is on screen: flex layout may render less than the
      // applied size, and stepping from that would leave the handle still.
      const rendered = getRenderedSize();
      const current = rendered > 0 ? rendered : (appliedSizeRef.current ?? 0);
      let next: number;
      switch (e.key) {
        case keys.decrease:
          next = current - step;
          break;
        case keys.increase:
          next = current + step;
          break;
        case "Home":
          next = min;
          break;
        case "End":
          next = max;
          break;
        default:
          return;
      }
      if (!Number.isFinite(next)) return;
      e.preventDefault();
      resizeTo(clamp(next, min, max));
    },
    [getBounds, getRenderedSize, resizeTo]
  );

  const onKeyUp = useCallback(
    (e: KeyboardEvent) => {
      const keys = KEYS[optionsRef.current.axis];
      if ([keys.decrease, keys.increase, "Home", "End"].includes(e.key)) {
        void persistSize();
      }
    },
    [persistSize]
  );

  return {
    targetRef,
    handleRef,
    onPointerDown,
    handleProps: {
      ref: handleRef,
      role: "separator",
      "aria-orientation":
        options.axis === "horizontal" ? "vertical" : "horizontal",
      tabIndex: 0,
      onPointerDown,
      onKeyDown,
      onKeyUp,
    } as const,
  };
}
