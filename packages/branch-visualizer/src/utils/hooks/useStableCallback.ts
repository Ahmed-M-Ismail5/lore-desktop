// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { useLayoutEffect, useRef, useState } from "react";

// Built outside any component so the wrapper's closure holds only the ref:
// V8 gives every closure created in one render a shared context, so a
// wrapper made inside the render would keep that whole render alive.
const callLatest =
  <A extends unknown[], R>(ref: { current: (...args: A) => R }) =>
  (...args: A): R =>
    ref.current(...args);

// Same identity for the component's lifetime; each call runs the function
// from the latest committed render. Memoizing with deps instead keeps the
// closure, and with it the render that created it, for as long as the deps
// are equal. Not for calls during render or from a child's layout effect:
// those run before this commit's function is published.
export const useStableCallback = <A extends unknown[], R>(
  fn: (...args: A) => R
): ((...args: A) => R) => {
  const ref = useRef(fn);
  // Published at commit, not during render: a render React discards must not
  // replace what handlers on the committed tree call. This closure shares
  // only this hook's scope (ref and fn), not the component's render scope.
  useLayoutEffect(() => {
    ref.current = fn;
  });
  return useState(() => callLatest(ref))[0];
};

// An effect cleanup made inside a render keeps that render alive until it
// runs; these hold only their arguments.
export const resetRefOnCleanup =
  <T>(ref: { current: T }, value: T) =>
  () => {
    ref.current = value;
  };

export const clearTimerRefOnCleanup =
  (ref: { current: ReturnType<typeof setTimeout> | null }) => () => {
    if (ref.current !== null) clearTimeout(ref.current);
  };
