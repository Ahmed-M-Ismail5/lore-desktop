// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { css } from "@emotion/css";
import { select } from "d3-selection";
import { zoom, zoomIdentity, zoomTransform } from "d3-zoom";
import throttle from "lodash/throttle";
import { useCallback, useEffect, useRef, useState } from "react";

import { BASE_SCALE } from "../graph/constants";
import { resolveRmbTap, shouldIgnoreGestureEnd } from "../resolveRmbTap";

import type { IRmbGestureStart } from "../resolveRmbTap";
import type { D3ZoomEvent, ZoomBehavior } from "d3-zoom";
import type { RefObject } from "react";

export interface IViewportState {
  x: number;
  y: number;
  scale: number;
}

export interface IPartialDOMRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface IGraphBounds {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

export interface IFocusPoint {
  x: number;
  y: number;
}

const MIN_ZOOM_MULTIPLIER = 0.1;
const MAX_ZOOM_MULTIPLIER = 1.0;

// min === max is deliberate: nothing has measured yet, so there is no zooming.
const DEFAULT_ZOOM_EXTENT = {
  min: BASE_SCALE,
  max: BASE_SCALE * MAX_ZOOM_MULTIPLIER,
};
const ZOOM_SCALE_EPSILON = 0.001;
const ZOOM_STEP_FACTOR = 1.5;
const RESIZE_THROTTLE_MS = 200;
const FOCUS_PAN_DURATION_MS = 320;

const rightPanCursor = css`
  cursor: grabbing;
`;

export interface IFitToViewportOptions {
  animate?: boolean;
  resetScale?: boolean;
}

export interface IUseViewportCallbacks {
  onInteractionStart?: (userInitiated: boolean) => void;
  shouldIgnoreEvent?: (event: Event) => boolean;
}

export const useViewport = (
  svgRef: RefObject<SVGSVGElement | null>,
  callbacks?: IUseViewportCallbacks
) => {
  const [viewport, setViewport] = useState<IViewportState>({
    x: 0,
    y: 0,
    scale: 1,
  });
  const [settledScale, setSettledScale] = useState(viewport.scale);
  const containerRef = useRef<HTMLDivElement>(null);
  const zoomRef = useRef<ZoomBehavior<HTMLDivElement, unknown>>(null);
  const [graphBounds, setGraphBounds] = useState<IGraphBounds | null>(null);
  const [zoomExtent, setZoomExtent] = useState(DEFAULT_ZOOM_EXTENT);
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks; // latest ref pattern
  const rmbZoomActiveRef = useRef(false);
  const panFrameRef = useRef<number | null>(null);
  const silentTransformRef = useRef(false);
  const holdSettledScaleRef = useRef(false);
  const settlePanRef = useRef<((completed?: boolean) => void) | null>(null);
  const cancelPan = useCallback(() => {
    if (panFrameRef.current !== null) {
      cancelAnimationFrame(panFrameRef.current);
      panFrameRef.current = null;
    }
    settlePanRef.current?.();
  }, []);
  const calculateMinZoom = useCallback(
    (
      bounds: IGraphBounds | null,
      containerWidth: number,
      containerHeight: number
    ): number => {
      if (!bounds) {
        return DEFAULT_ZOOM_EXTENT.min;
      }

      const MARGIN_PERCENT = 0.1;
      const marginX = containerWidth * MARGIN_PERCENT;
      const marginY = containerHeight * MARGIN_PERCENT;

      const availableWidth = containerWidth - marginX * 2;
      const availableHeight = containerHeight - marginY * 2;

      const graphWidth = bounds.maxX - bounds.minX;
      const graphHeight = bounds.maxY - bounds.minY;

      // A zero-extent axis constrains nothing — Infinity keeps it out of the min.
      const scaleForWidth =
        graphWidth > 0 ? availableWidth / graphWidth : Infinity;
      const scaleForHeight =
        graphHeight > 0 ? availableHeight / graphHeight : Infinity;
      const fitToGraphScale = Math.min(scaleForWidth, scaleForHeight);

      // If graph is small (fits at BASE_SCALE), don't enforce fit constraint
      if (fitToGraphScale >= BASE_SCALE) {
        return BASE_SCALE;
      } else {
        return Math.max(BASE_SCALE * MIN_ZOOM_MULTIPLIER, fitToGraphScale);
      }
    },
    []
  );

  useEffect(() => {
    const containerElement = containerRef.current;
    if (!containerElement) return;

    const svgElement = svgRef.current;

    // Native contextmenu timing is OS-dependent (macOS: mousedown, Windows:
    // mouseup), so we swallow it and re-emit from d3-zoom's "end" after the
    // pan-guard confirms a tap.
    let rmbGestureStart: IRmbGestureStart | null = null;

    const handleContextMenu = (event: Event) => {
      // isTrusted: standard DOM flag, true for user input, false for our synthetic re-emit
      if (!event.isTrusted) return;
      event.preventDefault();
      event.stopPropagation();
    };
    svgElement?.addEventListener("contextmenu", handleContextMenu);

    if (!zoomRef.current) {
      zoomRef.current = zoom<HTMLDivElement, unknown>()
        .filter((event: MouseEvent) => {
          if (callbacksRef.current?.shouldIgnoreEvent?.(event)) {
            return false;
          }

          if (event.type === "wheel") {
            return true;
          }
          const isRight = event.button === 2;
          if (svgElement) {
            if (isRight) {
              rmbZoomActiveRef.current = true;
              svgElement.classList.add(rightPanCursor);
            } else {
              svgElement.classList.remove(rightPanCursor);
            }
          }
          return isRight;
        })
        .on("start", (e: D3ZoomEvent<HTMLDivElement, unknown>) => {
          const src = e.sourceEvent as Event | undefined;
          if (src) cancelPan();
          if (src instanceof MouseEvent && src.button === 2) {
            rmbGestureStart = {
              clientX: src.clientX,
              clientY: src.clientY,
              target: src.target,
            };
          }
          if (silentTransformRef.current) return;
          callbacksRef.current?.onInteractionStart?.(Boolean(src));
        })
        .on("end", (e: D3ZoomEvent<HTMLDivElement, unknown>) => {
          const src = e.sourceEvent as Event | undefined;
          if (shouldIgnoreGestureEnd(rmbGestureStart, src)) return;

          svgElement?.classList.remove(rightPanCursor);
          rmbZoomActiveRef.current = false;
          const tap = resolveRmbTap(rmbGestureStart, src);
          if (tap) {
            tap.target.dispatchEvent(
              new MouseEvent("contextmenu", {
                bubbles: true,
                cancelable: true,
                button: 2,
                buttons: 0,
                clientX: tap.clientX,
                clientY: tap.clientY,
              })
            );
          }
          rmbGestureStart = null;
        })
        .on("zoom", (e: D3ZoomEvent<HTMLDivElement, unknown>) => {
          const { x, y, k } = e.transform;
          if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            !Number.isFinite(k)
          ) {
            return;
          }
          setViewport({
            x: e.transform.x,
            y: e.transform.y,
            scale: e.transform.k,
          });
        })
        // Separate namespace so this doesn't replace the "end" handler above.
        .on("end.dateAxis", (e: D3ZoomEvent<HTMLDivElement, unknown>) => {
          if (holdSettledScaleRef.current) return;
          const k = e.transform.k;
          setSettledScale((prev) => (prev === k ? prev : k));
        });
      zoomRef.current.scaleExtent([
        DEFAULT_ZOOM_EXTENT.min,
        DEFAULT_ZOOM_EXTENT.max,
      ]);
    }

    const selection = select(containerElement);
    selection.call(zoomRef.current);

    return () => {
      svgElement?.removeEventListener("contextmenu", handleContextMenu);
      select(containerElement).on(".zoom", null);
    };
  }, [svgRef, containerRef, cancelPan]);

  useEffect(() => cancelPan, [cancelPan]);

  useEffect(() => {
    const handleMouseOut = (e: MouseEvent) => {
      if (!rmbZoomActiveRef.current) {
        return;
      }
      const isLeavingBrowserWindow = e.relatedTarget === null;
      if (!isLeavingBrowserWindow) {
        return;
      }
      const svgElement = svgRef.current;
      if (svgElement) {
        svgElement.classList.remove(rightPanCursor);
      }

      rmbZoomActiveRef.current = false;

      select(window)
        .on("mousemove.zoom", null)
        .on("mouseup.zoom", null)
        .on("keydown.zoom", null)
        .on("keyup.zoom", null);
    };

    window.addEventListener("mouseout", handleMouseOut, true);

    return () => {
      window.removeEventListener("mouseout", handleMouseOut, true);
    };
  }, [svgRef]);

  const recalculateZoomExtent = useCallback(() => {
    const container = containerRef.current;
    if (!container || !zoomRef.current) return;

    const { width, height } = container.getBoundingClientRect();
    // A 0-size container would floor the extent at the minimum; await layout.
    if (width <= 0 || height <= 0) return;

    const minZoom = calculateMinZoom(graphBounds, width, height);
    const maxZoom = BASE_SCALE * MAX_ZOOM_MULTIPLIER;
    zoomRef.current.scaleExtent([minZoom, maxZoom]);
    setZoomExtent((prev) =>
      prev.min === minZoom && prev.max === maxZoom
        ? prev
        : { min: minZoom, max: maxZoom }
    );
  }, [graphBounds, calculateMinZoom]);

  useEffect(() => {
    recalculateZoomExtent();
  }, [recalculateZoomExtent]);

  const recalculateZoomExtentRef = useRef(recalculateZoomExtent);
  recalculateZoomExtentRef.current = recalculateZoomExtent;

  // A panel resize changes the extent without changing the graph.
  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === "undefined") return;

    const recalculate = throttle(
      () => recalculateZoomExtentRef.current(),
      RESIZE_THROTTLE_MS
    );
    const observer = new ResizeObserver(recalculate);
    observer.observe(container);

    return () => {
      observer.disconnect();
      recalculate.cancel();
    };
  }, [containerRef]);

  const fitToViewport = useCallback(
    (
      point: IFocusPoint | null,
      options?: IFitToViewportOptions
    ): Promise<boolean> => {
      cancelPan();
      if (!containerRef.current || !point) {
        return Promise.resolve(true);
      }

      const { width: containerWidth, height: containerHeight } =
        containerRef.current.getBoundingClientRect();

      const container = containerRef.current;
      const startTransform = zoomTransform(container);
      const targetScale =
        options?.animate && !options.resetScale ? startTransform.k : BASE_SCALE;
      const transformX = containerWidth / 2 - point.x * targetScale;
      const transformY = containerHeight / 2 - point.y * targetScale;

      if (!Number.isFinite(transformX) || !Number.isFinite(transformY)) {
        return Promise.resolve(true);
      }

      const transform = zoomIdentity
        .translate(transformX, transformY)
        .scale(targetScale);

      const selection = select(container);
      return new Promise<boolean>((resolve) => {
        selection.call((sel) => {
          if (!zoomRef.current) {
            resolve(true);
            return;
          }
          const minZoom = calculateMinZoom(
            graphBounds,
            containerWidth,
            containerHeight
          );
          const maxZoom = BASE_SCALE * MAX_ZOOM_MULTIPLIER;

          zoomRef.current.scaleExtent([minZoom, maxZoom]);
          setZoomExtent({ min: minZoom, max: maxZoom });
          if (!options?.animate) {
            zoomRef.current.transform(sel, transform);
            resolve(true);
            return;
          }
          const settle = (completed = false) => {
            panFrameRef.current = null;
            settlePanRef.current = null;
            if (holdSettledScaleRef.current) {
              holdSettledScaleRef.current = false;
              const k = zoomTransform(container).k;
              setSettledScale((prev) => (prev === k ? prev : k));
            }
            resolve(completed);
          };
          settlePanRef.current = settle;
          holdSettledScaleRef.current = !!options.resetScale;
          const startTime = performance.now();
          const startCentreX =
            (containerWidth / 2 - startTransform.x) / startTransform.k;
          const startCentreY =
            (containerHeight / 2 - startTransform.y) / startTransform.k;
          const step = (now: number) => {
            const zoomBehavior = zoomRef.current;
            if (!zoomBehavior) {
              settle();
              return;
            }
            const t = Math.min(1, (now - startTime) / FOCUS_PAN_DURATION_MS);
            const eased = t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2;
            if (t >= 1) {
              zoomBehavior.transform(sel, transform);
              settle(true);
              return;
            }
            if (options.resetScale) {
              const k =
                startTransform.k + (targetScale - startTransform.k) * eased;
              const centreX = startCentreX + (point.x - startCentreX) * eased;
              const centreY = startCentreY + (point.y - startCentreY) * eased;
              zoomBehavior.transform(
                sel,
                zoomIdentity
                  .translate(
                    containerWidth / 2 - centreX * k,
                    containerHeight / 2 - centreY * k
                  )
                  .scale(k)
              );
              panFrameRef.current = requestAnimationFrame(step);
              return;
            }
            zoomBehavior.transform(
              sel,
              zoomIdentity
                .translate(
                  startTransform.x + (transformX - startTransform.x) * eased,
                  startTransform.y + (transformY - startTransform.y) * eased
                )
                .scale(targetScale)
            );
            panFrameRef.current = requestAnimationFrame(step);
          };
          panFrameRef.current = requestAnimationFrame(step);
        });
      });
    },
    [graphBounds, calculateMinZoom, cancelPan]
  );

  const translateViewportY = useCallback((dy: number) => {
    const container = containerRef.current;
    if (!container || !zoomRef.current || !Number.isFinite(dy)) return;
    const current = zoomTransform(container);
    silentTransformRef.current = true;
    try {
      zoomRef.current.transform(
        select(container),
        zoomIdentity.translate(current.x, current.y + dy).scale(current.k)
      );
    } finally {
      silentTransformRef.current = false;
    }
  }, []);

  const zoomIn = useCallback(() => {
    if (!containerRef.current || !zoomRef.current) return;
    const selection = select(containerRef.current);
    zoomRef.current.scaleBy(selection, ZOOM_STEP_FACTOR);
  }, []);

  const zoomOut = useCallback(() => {
    if (!containerRef.current || !zoomRef.current) return;
    const selection = select(containerRef.current);
    zoomRef.current.scaleBy(selection, 1 / ZOOM_STEP_FACTOR);
  }, []);

  const canZoomIn = viewport.scale < zoomExtent.max - ZOOM_SCALE_EPSILON;
  const canZoomOut = viewport.scale > zoomExtent.min + ZOOM_SCALE_EPSILON;

  return {
    viewport,
    settledScale,
    containerRef,
    fitToViewport,
    translateViewportY,
    setGraphBounds,
    zoomIn,
    zoomOut,
    canZoomIn,
    canZoomOut,
  };
};
