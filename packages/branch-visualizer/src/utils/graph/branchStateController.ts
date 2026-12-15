// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

export type TBranchLayer = "edges" | "nodes" | "overlays";

export interface IBranchStateController {
  register(branchId: string, layer: TBranchLayer, el: Element): void;
  unregister(branchId: string, layer: TBranchLayer, el: Element): void;
  setSelected(branchId: string | null): void;
  setHovered(branchId: string | null): void;
  pulse(branchId: string): void;
  clearPulse(): void;
  markUserGesture(): void;
  userGestures(): number;
}

type TLayerElements = Record<TBranchLayer, Element[]>;

const emptyLayers = (): TLayerElements => ({
  edges: [],
  nodes: [],
  overlays: [],
});

export const BRANCH_PULSE_DURATION_MS = 1400;

export const createBranchStateController = (): IBranchStateController => {
  const elementsByBranch: Record<string, TLayerElements> = Object.create(null);
  let selected: string | null = null;
  let hovered: string | null = null;
  let pulsing: string | null = null;
  let pulseTimeout: ReturnType<typeof setTimeout> | null = null;
  let pendingPulse: { branchId: string } | null = null;
  let userGestureCount = 0;

  const forEachElement = (branchId: string, apply: (el: Element) => void) => {
    const layers = elementsByBranch[branchId];
    if (!layers) return;
    for (const layer of Object.values(layers)) layer.forEach(apply);
  };

  const writeSelected = (branchId: string | null) => {
    if (selected === branchId) return;
    if (selected !== null) {
      forEachElement(selected, (el) => el.removeAttribute("data-selected"));
    }
    if (branchId !== null) {
      forEachElement(branchId, (el) => el.setAttribute("data-selected", ""));
    }
    selected = branchId;
  };

  const writeHovered = (branchId: string | null) => {
    if (hovered === branchId) return;
    if (hovered !== null) {
      forEachElement(hovered, (el) => el.removeAttribute("data-hovered"));
    }
    if (branchId !== null) {
      forEachElement(branchId, (el) => el.setAttribute("data-hovered", ""));
    }
    hovered = branchId;
  };

  const clearPulse = () => {
    if (pulseTimeout !== null) clearTimeout(pulseTimeout);
    pulseTimeout = null;
    if (pulsing !== null) {
      forEachElement(pulsing, (el) => el.removeAttribute("data-pulse"));
    }
    pulsing = null;
    pendingPulse = null;
  };

  const hasElements = (branchId: string) =>
    Object.values(elementsByBranch[branchId] ?? emptyLayers()).some(
      (layer) => layer.length > 0
    );

  const pulse = (branchId: string) => {
    clearPulse();
    if (!hasElements(branchId)) pendingPulse = { branchId };
    forEachElement(branchId, (el) => el.getBoundingClientRect());
    pulsing = branchId;
    forEachElement(branchId, (el) => el.setAttribute("data-pulse", ""));
    pulseTimeout = setTimeout(clearPulse, BRANCH_PULSE_DURATION_MS);
  };

  return {
    register(branchId, layer, el) {
      const layers = (elementsByBranch[branchId] ??= emptyLayers());
      if (!layers[layer].includes(el)) layers[layer].push(el);
      if (selected === branchId) el.setAttribute("data-selected", "");
      if (hovered === branchId) el.setAttribute("data-hovered", "");
      const pending = pendingPulse;
      if (pending?.branchId === branchId) {
        queueMicrotask(() => {
          if (pendingPulse === pending) pulse(branchId);
        });
      }
    },
    unregister(branchId, layer, el) {
      const layers = elementsByBranch[branchId];
      if (!layers) return;
      layers[layer] = layers[layer].filter((candidate) => candidate !== el);
    },
    setSelected: writeSelected,
    setHovered: writeHovered,
    pulse,
    clearPulse,
    markUserGesture: () => {
      userGestureCount += 1;
    },
    userGestures: () => userGestureCount,
  };
};
