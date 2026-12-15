// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useCallback, useLayoutEffect, useState } from "react";

import type { RefObject } from "react";

// Distance from the scroll element's content top to the target, for a
// Virtualizer's startMargin. Stays current when content above the target
// changes height, e.g. the commit sidebar's "Stage all" label wrapping.
export const useOffsetInScrollElement = (
  targetRef: RefObject<HTMLElement | null>,
  scrollElement: HTMLElement | null | undefined,
  reobserveKey?: unknown
): number => {
  const [offset, setOffset] = useState(0);

  const measure = useCallback(() => {
    const target = targetRef.current;
    if (!scrollElement || !target) return;
    setOffset(
      Math.round(
        target.getBoundingClientRect().top -
          scrollElement.getBoundingClientRect().top +
          scrollElement.scrollTop
      )
    );
  }, [targetRef, scrollElement]);

  // No deps: a commit that re-renders the target can also resize content
  // above it (a language switch). setOffset bails out when the value is equal.
  useLayoutEffect(() => {
    measure();
  });

  // Covers height changes that don't re-render the target, such as a label
  // wrapping when the sidebar is resized.
  useLayoutEffect(() => {
    const target = targetRef.current;
    if (!scrollElement || !target) return;
    const observer = new ResizeObserver(measure);
    for (
      let el: Element | null = target;
      el && el !== scrollElement;
      el = el.parentElement
    ) {
      for (
        let sibling = el.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      ) {
        observer.observe(sibling);
      }
    }
    return () => observer.disconnect();
  }, [targetRef, scrollElement, measure, reobserveKey]);

  return offset;
};
