// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { css, keyframes } from "@emotion/css";

import { BRANCH_PULSE_DURATION_MS } from "../../utils/graph/branchStateController";
import {
  GRAPH_WHITE,
  PILL_DIVIDER_COLOR,
  PILL_DIVIDER_HOVER_COLOR,
} from "../../utils/graph/constants";
import { laneToY } from "../../utils/graph/laneToY";

export interface IStyleRule {
  selector: string;
  declarations: Record<string, string>;
  media?: string;
}

export const EDGE_VARS = [
  "--edge-color",
  "--edge-width",
  "--edge-dash",
] as const;
export const LABEL_VARS = ["--label-fill", "--label-text"] as const;

const HIT_STROKE_WIDTH_PX = 14;
const NODE_HOVER_STROKE = GRAPH_WHITE;

const LABEL_HOVER_BRIGHTNESS = "brightness(1.16)";
const BRANCH_HOVER_BRIGHTNESS = "brightness(1.35)";
const BRANCH_PULSE_BRIGHTNESS = "brightness(1.68)";

const pulseFrame = (brightness: string, blur: string, alpha: number) =>
  `filter: ${brightness} drop-shadow(0 0 ${blur} rgba(255, 255, 255, ${alpha}));`;

const branchPulseKeyframes = keyframes`
  0%, 100% {
    ${pulseFrame("brightness(1)", "0", 0)}
  }
  25%, 75% {
    ${pulseFrame(BRANCH_PULSE_BRIGHTNESS, "3px", 0.64)}
  }
  50% {
    ${pulseFrame("brightness(1.11)", "1px", 0.22)}
  }
`;

export const NODE_INTERACTIVE_CLASS = "node-interactive";

export const GRAPH_STYLE_RULES: IStyleRule[] = [
  {
    selector: ".edge",
    declarations: {
      stroke: "var(--edge-color)",
      "stroke-width": "var(--edge-width)",
      "stroke-dasharray": "var(--edge-dash, none)",
      fill: "none",
      transition: "filter 120ms ease",
    },
  },
  {
    selector: "[data-hovered] .edge",
    declarations: { filter: BRANCH_HOVER_BRIGHTNESS },
  },
  {
    selector: "[data-hovered] .node",
    declarations: { filter: BRANCH_HOVER_BRIGHTNESS },
  },
  {
    selector: ".edge-hit",
    declarations: {
      stroke: "transparent",
      "stroke-width": `min(calc(${HIT_STROKE_WIDTH_PX}px / var(--zoom, 1)), ${laneToY(1)}px)`,
      fill: "none",
    },
  },
  { selector: ".label rect", declarations: { fill: "var(--label-fill)" } },
  { selector: ".label text", declarations: { fill: "var(--label-text)" } },
  {
    selector: ".label .label-check",
    declarations: { stroke: "var(--label-text)" },
  },
  {
    selector: ".archive-icon:hover .archive-box",
    declarations: { stroke: GRAPH_WHITE },
  },
  {
    selector: ".archive-icon:hover .archive-glyph path",
    declarations: { fill: GRAPH_WHITE },
  },
  {
    selector: `.${NODE_INTERACTIVE_CLASS}:hover .node-shape`,
    declarations: { stroke: NODE_HOVER_STROKE },
  },
  {
    selector: `.${NODE_INTERACTIVE_CLASS}:hover .pill-divider`,
    declarations: { stroke: PILL_DIVIDER_HOVER_COLOR },
  },
  { selector: ".pill-divider", declarations: { stroke: PILL_DIVIDER_COLOR } },
  {
    selector: "[data-selected-node] .pill-divider",
    declarations: { stroke: PILL_DIVIDER_HOVER_COLOR },
  },
  { selector: ".label", declarations: { transition: "filter 120ms ease" } },
  { selector: ".label[data-interactive]", declarations: { cursor: "pointer" } },
  {
    selector: "[data-hovered] .label",
    declarations: { filter: LABEL_HOVER_BRIGHTNESS },
  },
  {
    selector: "[data-pulse]",
    declarations: {
      animation: `${branchPulseKeyframes} ${BRANCH_PULSE_DURATION_MS}ms ease-in-out 1`,
    },
  },
  {
    selector: "[data-pulse]",
    declarations: { animation: "none" },
    media: "(prefers-reduced-motion: reduce)",
  },
];

const withMedia = (rule: IStyleRule, scoped: string): string =>
  rule.media ? `@media ${rule.media} { ${scoped} }` : scoped;

const declarationBlock = (declarations: Record<string, string>): string =>
  Object.entries(declarations)
    .map(([property, value]) => `${property}: ${value};`)
    .join(" ");

export const renderStyleRules = (
  rules: IStyleRule[],
  rootClass: string
): string =>
  rules
    .map((rule) =>
      withMedia(
        rule,
        `.${rootClass} ${rule.selector} { ${declarationBlock(rule.declarations)} }`
      )
    )
    .join("\n");

const nestedRules = (rules: IStyleRule[]): string =>
  rules
    .map((rule) =>
      withMedia(
        rule,
        `& ${rule.selector} { ${declarationBlock(rule.declarations)} }`
      )
    )
    .join("\n");

export const graphRootClass: string = css`
  ${nestedRules(GRAPH_STYLE_RULES)}
`;
