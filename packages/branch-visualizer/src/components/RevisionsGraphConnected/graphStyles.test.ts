// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  EDGE_VARS,
  NODE_INTERACTIVE_CLASS,
  GRAPH_STYLE_RULES,
  graphRootClass,
  LABEL_VARS,
  renderStyleRules,
} from "./graphStyles";
import {
  GRAPH_WHITE,
  PILL_DIVIDER_HOVER_COLOR,
} from "../../utils/graph/constants";

import type { IStyleRule } from "./graphStyles";

const isBaseDeclaration = (value: string, variable: string) =>
  value === `var(${variable})` || value.startsWith(`var(${variable},`);

const declarationsUsing = (rules: IStyleRule[], variable: string) =>
  rules.flatMap((rule) =>
    Object.values(rule.declarations).filter((value) =>
      isBaseDeclaration(value, variable)
    )
  );

const baseDeclarationCount = (variable: string) =>
  variable === "--label-text" ? 2 : 1;

const SELECTED_HEX = "#00ffff";

const effectRulesFor = (state: "data-selected", hex: string): IStyleRule[] => [
  {
    selector: `[${state}] .edge, .edge[${state}]`,
    declarations: {
      stroke: hex,
      "stroke-width": "calc(var(--edge-width) * 3)",
    },
  },
  {
    selector: `[${state}] .pos circle`,
    declarations: { stroke: hex, "stroke-width": "4" },
  },
  {
    selector: `[${state}] .label rect`,
    declarations: { fill: hex },
  },
];

const EFFECT_VERIFICATION_RULES: IStyleRule[] = [
  ...effectRulesFor("data-selected", SELECTED_HEX),
];

const BARE_G = /(^|[\s>+~,])g($|[\s>+~,.:#[])/;

describe("graphStyles", () => {
  it("every helper variable has exactly one base declaration, except --label-text which also drives the synced check stroke; no node colour rule; every selector is scoped under graphRootClass and none contains svg, :root, * or a bare g; transition only the filter of .label and .edge; animation only on data-pulse and its reduced-motion override; no rule sets transform", () => {
    expect(graphRootClass).toMatch(/^[a-z][\w-]*$/i);
    expect(GRAPH_STYLE_RULES.length).toBeGreaterThan(0);

    for (const variable of [...EDGE_VARS, ...LABEL_VARS]) {
      expect(
        declarationsUsing(GRAPH_STYLE_RULES, variable),
        variable
      ).toHaveLength(baseDeclarationCount(variable));
    }

    const edgeRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === ".edge"
    );
    expect(edgeRule?.declarations).toEqual({
      stroke: "var(--edge-color)",
      "stroke-width": "var(--edge-width)",
      "stroke-dasharray": "var(--edge-dash, none)",
      fill: "none",
      transition: "filter 120ms ease",
    });
    const hitRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === ".edge-hit"
    );
    expect(hitRule?.declarations).toEqual({
      stroke: "transparent",
      "stroke-width": "min(calc(14px / var(--zoom, 1)), 48px)",
      fill: "none",
    });
    expect(
      GRAPH_STYLE_RULES.find((rule) => rule.selector === ".label rect")
        ?.declarations
    ).toEqual({ fill: "var(--label-fill)" });
    expect(
      GRAPH_STYLE_RULES.find((rule) => rule.selector === ".label text")
        ?.declarations
    ).toEqual({ fill: "var(--label-text)" });
    expect(
      GRAPH_STYLE_RULES.find((rule) => rule.selector === ".label .label-check")
        ?.declarations
    ).toEqual({ stroke: "var(--label-text)" });
    expect(GRAPH_STYLE_RULES).toHaveLength(18);

    for (const rule of GRAPH_STYLE_RULES) {
      expect(rule.selector, rule.selector).not.toMatch(/circle|\.pos/);
      expect(rule.selector, rule.selector).not.toMatch(/svg|:root|\*/);
      expect(rule.selector, rule.selector).not.toMatch(BARE_G);
      for (const [property, value] of Object.entries(rule.declarations)) {
        expect(property, rule.selector).not.toMatch(/transform/);
        if (
          (rule.selector === ".label" || rule.selector === ".edge") &&
          property === "transition"
        ) {
          expect(value).toBe("filter 120ms ease");
        } else {
          expect(property, rule.selector).not.toMatch(/transition/);
          expect(value, rule.selector).not.toMatch(/transition/);
        }
        if (rule.selector !== "[data-pulse]") {
          expect(property, rule.selector).not.toMatch(/animation/);
          expect(value, rule.selector).not.toMatch(/animation|keyframes/);
        }
      }
    }

    const css = renderStyleRules(GRAPH_STYLE_RULES, graphRootClass);
    const selectors = [...css.matchAll(/([^{}]+)\{/g)].map((match) =>
      match[1].trim()
    );
    const ruleSelectors = selectors.filter(
      (selector) => !selector.startsWith("@media")
    );
    expect(ruleSelectors).toHaveLength(GRAPH_STYLE_RULES.length);
    for (const selector of ruleSelectors) {
      expect(selector.startsWith(`.${graphRootClass} `), selector).toBe(true);
    }
    expect(css).not.toMatch(/@keyframes|transform/);
    expect(css.match(/transition:/g)).toHaveLength(2);
    expect(css.match(/animation:/g)).toHaveLength(2);
    expect(css).toContain(`.${graphRootClass} .edge {`);
    expect(css).toContain("stroke-dasharray: var(--edge-dash, none);");
  });

  it("appending the effect verification rules keeps exactly one base declaration per variable, adds ancestor and element forms for selected that reference only base variables, and adds no transform or transition rule", () => {
    const combined = [...GRAPH_STYLE_RULES, ...EFFECT_VERIFICATION_RULES];
    const baseVariables = [...EDGE_VARS, ...LABEL_VARS] as string[];
    for (const variable of baseVariables) {
      expect(declarationsUsing(combined, variable), variable).toHaveLength(
        baseDeclarationCount(variable)
      );
    }

    for (const state of ["data-selected"] as const) {
      const forState = EFFECT_VERIFICATION_RULES.filter((rule) =>
        rule.selector.includes(`[${state}]`)
      );
      expect(forState.length, state).toBe(3);
      const edgeRule = forState.find((rule) => rule.selector.includes(".edge"));
      const forms =
        edgeRule?.selector.split(",").map((part) => part.trim()) ?? [];
      expect(forms, state).toContain(`[${state}] .edge`);
      expect(forms, state).toContain(`.edge[${state}]`);
      expect(
        forState.some((rule) => rule.selector.includes(".pos circle")),
        state
      ).toBe(true);
      expect(
        forState.some((rule) => rule.selector.includes(".label rect")),
        state
      ).toBe(true);
    }

    for (const rule of EFFECT_VERIFICATION_RULES) {
      for (const [property, value] of Object.entries(rule.declarations)) {
        expect(property, rule.selector).not.toMatch(
          /transition|animation|transform/
        );
        expect(value, rule.selector).not.toMatch(
          /transition|animation|keyframes/
        );
        for (const match of value.matchAll(/var\((--[\w-]+)/g)) {
          expect(baseVariables, `${rule.selector} ${value}`).toContain(
            match[1]
          );
        }
      }
      expect(rule.selector, rule.selector).not.toMatch(/svg|:root|\*/);
      expect(rule.selector, rule.selector).not.toMatch(BARE_G);
    }

    const css = renderStyleRules(combined, graphRootClass);
    expect(css).not.toMatch(/@keyframes|transform/);
    const selectors = [...css.matchAll(/([^{}]+)\{/g)]
      .map((match) => match[1].trim())
      .filter((selector) => !selector.startsWith("@media"));
    for (const selector of selectors) {
      expect(selector.startsWith(`.${graphRootClass} `), selector).toBe(true);
    }
    expect(css).toContain(
      `.${graphRootClass} [data-selected] .edge, .edge[data-selected] {`
    );
  });

  it("a hovered branch brightens as a whole: its edges and revision nodes to 1.35 and its label to 1.16, keyed on data-hovered and scoped under graphRootClass; no rule brightens on a group's own :hover", () => {
    const declarationsOf = (selector: string) =>
      GRAPH_STYLE_RULES.find((rule) => rule.selector === selector)
        ?.declarations;
    expect(declarationsOf("[data-hovered] .edge")).toEqual({
      filter: "brightness(1.35)",
    });
    expect(declarationsOf("[data-hovered] .node")).toEqual({
      filter: "brightness(1.35)",
    });
    expect(declarationsOf("[data-hovered] .label")).toEqual({
      filter: "brightness(1.16)",
    });
    expect(
      GRAPH_STYLE_RULES.some((rule) =>
        rule.selector.includes("[data-branch-id]:hover")
      )
    ).toBe(false);
    const css = renderStyleRules(GRAPH_STYLE_RULES, graphRootClass);
    expect(css).toContain(
      `.${graphRootClass} [data-hovered] .edge { filter: brightness(1.35); }`
    );
  });

  it("on hover the archive icon's box stroke and glyph fill turn white with no glow, scoped under graphRootClass", () => {
    const boxRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === ".archive-icon:hover .archive-box"
    );
    const glyphRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === ".archive-icon:hover .archive-glyph path"
    );
    expect(boxRule?.declarations).toEqual({ stroke: GRAPH_WHITE });
    expect(glyphRule?.declarations).toEqual({ fill: GRAPH_WHITE });
    const css = renderStyleRules(GRAPH_STYLE_RULES, graphRootClass);
    expect(css).toContain(
      `.${graphRootClass} .archive-icon:hover .archive-box { stroke: ${GRAPH_WHITE}; }`
    );
    expect(css).toContain(
      `.${graphRootClass} .archive-icon:hover .archive-glyph path { fill: ${GRAPH_WHITE}; }`
    );
    expect(css).not.toContain("drop-shadow");
  });

  it("interactive nodes get a white ring and a faint divider on hover, the pill divider has a default colour, a selected pill dims its divider, and non-interactive nodes get no hover rule", () => {
    const declarationsFor = (selector: string) =>
      GRAPH_STYLE_RULES.find((rule) => rule.selector === selector)
        ?.declarations;
    expect(NODE_INTERACTIVE_CLASS).toBe("node-interactive");
    expect(
      declarationsFor(`.${NODE_INTERACTIVE_CLASS}:hover .node-shape`)
    ).toEqual({ stroke: GRAPH_WHITE });
    expect(
      declarationsFor(`.${NODE_INTERACTIVE_CLASS}:hover .pill-divider`)
    ).toEqual({ stroke: PILL_DIVIDER_HOVER_COLOR });
    expect(declarationsFor(".pill-divider")).toEqual({ stroke: "#222222" });
    expect(declarationsFor("[data-selected-node] .pill-divider")).toEqual({
      stroke: PILL_DIVIDER_HOVER_COLOR,
    });
    const hoverSelectors = GRAPH_STYLE_RULES.map(
      (rule) => rule.selector
    ).filter(
      (selector) =>
        selector.includes(":hover") && selector.includes(".node-shape")
    );
    expect(
      hoverSelectors.every((selector) =>
        selector.startsWith(`.${NODE_INTERACTIVE_CLASS}:hover`)
      )
    ).toBe(true);
  });

  it("only an interactive label gets the pointer, every label fades its filter and none brightens on its own :hover, a data-pulse element runs a 1.4 s animation, all scoped under graphRootClass", () => {
    const cursorRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === ".label[data-interactive]"
    );
    expect(cursorRule?.declarations).toEqual({ cursor: "pointer" });
    const labelRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === ".label"
    );
    expect(labelRule?.declarations).toEqual({
      transition: "filter 120ms ease",
    });
    expect(
      GRAPH_STYLE_RULES.some(
        (rule) =>
          rule.selector.startsWith(".label") && rule.selector.includes(":hover")
      )
    ).toBe(false);
    const pulseRule = GRAPH_STYLE_RULES.find(
      (rule) => rule.selector === "[data-pulse]"
    );
    expect(Object.keys(pulseRule?.declarations ?? {})).toEqual(["animation"]);
    expect(pulseRule?.declarations.animation).toContain("1400ms");
    const css = renderStyleRules(GRAPH_STYLE_RULES, graphRootClass);
    expect(css).toContain(`.${graphRootClass} [data-pulse] { animation:`);
    expect(css).toContain(
      `@media (prefers-reduced-motion: reduce) { .${graphRootClass} [data-pulse] { animation: none; } }`
    );
    const pulseName = /animation: (\S+) 1400ms ease-in-out 1;/.exec(css)?.[1];
    const emitted = [...document.querySelectorAll("style")]
      .map((element) => element.textContent)
      .join("")
      .replace(/\s+|-webkit-filter:[^;]+;/g, "");
    expect(emitted).toContain(
      `${pulseName}{` +
        "0%,100%{filter:brightness(1)drop-shadow(000rgba(255,255,255,0));}" +
        "25%,75%{filter:brightness(1.68)drop-shadow(003pxrgba(255,255,255,0.64));}" +
        "50%{filter:brightness(1.11)drop-shadow(001pxrgba(255,255,255,0.22));}}"
    );
  });
});
