// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { createBranchStateController } from "./branchStateController";

const SVG_NS = "http://www.w3.org/2000/svg";
const group = () => document.createElementNS(SVG_NS, "g");

const attrs = (el: Element) =>
  Array.from(el.attributes)
    .map((attribute) => attribute.name)
    .sort();

describe("createBranchStateController", () => {
  it("exposes exactly clearPulse, markUserGesture, pulse, register, setHovered, setSelected, unregister and userGestures", () => {
    expect(Object.keys(createBranchStateController()).sort()).toEqual([
      "clearPulse",
      "markUserGesture",
      "pulse",
      "register",
      "setHovered",
      "setSelected",
      "unregister",
      "userGestures",
    ]);
  });

  it("register while selected applies the attribute; unchanged setSelected writes nothing; setSelected moves the attribute from the previous branch; unregister forgets the element; __proto__ and toString ids are independent; no method touches style.transform", () => {
    const controller = createBranchStateController();
    const aEdges = group();
    const aNodes = group();
    const bNodes = group();

    controller.register("a", "edges", aEdges);
    controller.setSelected("a");
    expect(attrs(aEdges)).toEqual(["data-selected"]);
    controller.register("a", "nodes", aNodes);
    expect(attrs(aNodes)).toEqual(["data-selected"]);
    expect(attrs(bNodes)).toEqual([]);

    const setAttribute = vi.spyOn(aEdges, "setAttribute");
    const removeAttribute = vi.spyOn(aEdges, "removeAttribute");
    controller.setSelected("a");
    expect(setAttribute).not.toHaveBeenCalled();
    expect(removeAttribute).not.toHaveBeenCalled();

    controller.register("b", "nodes", bNodes);
    controller.setSelected("b");
    expect(attrs(aEdges)).toEqual([]);
    expect(attrs(aNodes)).toEqual([]);
    expect(attrs(bNodes)).toEqual(["data-selected"]);
    controller.setSelected(null);
    expect(attrs(bNodes)).toEqual([]);

    controller.setSelected("b");
    controller.unregister("b", "nodes", bNodes);
    controller.setSelected(null);
    expect(attrs(bNodes)).toEqual(["data-selected"]);
    controller.setSelected("b");
    const lateB = group();
    controller.register("b", "nodes", lateB);
    expect(attrs(lateB)).toEqual(["data-selected"]);

    const protoEl = group();
    const toStringEl = group();
    controller.register("__proto__", "overlays", protoEl);
    controller.register("toString", "overlays", toStringEl);
    controller.setSelected("__proto__");
    expect(attrs(protoEl)).toEqual(["data-selected"]);
    expect(attrs(toStringEl)).toEqual([]);
    expect(attrs(lateB)).toEqual([]);
    controller.setSelected("toString");
    expect(attrs(toStringEl)).toEqual(["data-selected"]);
    expect(attrs(protoEl)).toEqual([]);

    for (const el of [aEdges, aNodes, bNodes, lateB, protoEl, toStringEl]) {
      expect((el as SVGGElement).style.transform).toBe("");
      expect(el.getAttribute("transform")).toBeNull();
    }
  });

  it("setHovered marks every layer of the branch with data-hovered, moves the mark to the next branch, clears it on null, applies it to a group registered while hovered and writes nothing when unchanged", () => {
    const controller = createBranchStateController();
    const aEdges = group();
    const aNodes = group();
    const bEdges = group();
    controller.register("a", "edges", aEdges);
    controller.register("a", "nodes", aNodes);
    controller.register("b", "edges", bEdges);

    controller.setHovered("a");
    expect(attrs(aEdges)).toEqual(["data-hovered"]);
    expect(attrs(aNodes)).toEqual(["data-hovered"]);
    expect(attrs(bEdges)).toEqual([]);

    const setAttribute = vi.spyOn(aEdges, "setAttribute");
    controller.setHovered("a");
    expect(setAttribute).not.toHaveBeenCalled();

    const lateA = group();
    controller.register("a", "overlays", lateA);
    expect(attrs(lateA)).toEqual(["data-hovered"]);

    controller.setHovered("b");
    expect(attrs(aEdges)).toEqual([]);
    expect(attrs(aNodes)).toEqual([]);
    expect(attrs(lateA)).toEqual([]);
    expect(attrs(bEdges)).toEqual(["data-hovered"]);

    controller.setHovered(null);
    expect(attrs(bEdges)).toEqual([]);
  });

  describe("pulse", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("sets data-pulse on every registered layer, gives an element registered mid-pulse none so it cannot start a cut-off animation, and clears it after 1400 ms", () => {
      const controller = createBranchStateController();
      const edges = group();
      const nodes = group();
      const overlays = group();
      const other = group();
      controller.register("a", "edges", edges);
      controller.register("a", "nodes", nodes);
      controller.register("a", "overlays", overlays);
      controller.register("b", "nodes", other);

      controller.pulse("a");
      expect(attrs(edges)).toEqual(["data-pulse"]);
      expect(attrs(nodes)).toEqual(["data-pulse"]);
      expect(attrs(overlays)).toEqual(["data-pulse"]);
      expect(attrs(other)).toEqual([]);

      const late = group();
      controller.register("a", "nodes", late);
      expect(attrs(late)).toEqual([]);

      vi.advanceTimersByTime(1399);
      expect(attrs(edges)).toEqual(["data-pulse"]);
      vi.advanceTimersByTime(1);
      for (const el of [edges, nodes, overlays]) {
        expect(attrs(el)).toEqual([]);
      }

      const afterPulse = group();
      controller.register("a", "nodes", afterPulse);
      expect(attrs(afterPulse)).toEqual([]);
    });

    it("re-pulsing the pulsing branch reads layout between the remove and the set so the animation restarts, and re-arms the timeout", () => {
      const controller = createBranchStateController();
      const el = group();
      controller.register("a", "nodes", el);
      const calls: string[] = [];
      vi.spyOn(el, "removeAttribute").mockImplementation(() => {
        calls.push("remove");
      });
      vi.spyOn(el, "getBoundingClientRect").mockImplementation(() => {
        calls.push("flush");
        return new DOMRect();
      });
      vi.spyOn(el, "setAttribute").mockImplementation(() => {
        calls.push("set");
      });

      controller.pulse("a");
      calls.length = 0;
      vi.advanceTimersByTime(500);
      controller.pulse("a");
      expect(calls).toEqual(["remove", "flush", "set"]);
    });

    it("re-pulsing mid-cycle keeps the attribute until 1400 ms after the second call", () => {
      const controller = createBranchStateController();
      const el = group();
      controller.register("a", "nodes", el);

      controller.pulse("a");
      vi.advanceTimersByTime(600);
      controller.pulse("a");
      vi.advanceTimersByTime(1300);
      expect(attrs(el)).toEqual(["data-pulse"]);
      vi.advanceTimersByTime(100);
      expect(attrs(el)).toEqual([]);
    });

    it("pulsing branch B while A is pulsing removes A's attribute immediately and B's clears 1400 ms after B's call, not A's", () => {
      const controller = createBranchStateController();
      const a = group();
      const b = group();
      controller.register("a", "nodes", a);
      controller.register("b", "nodes", b);

      controller.pulse("a");
      vi.advanceTimersByTime(600);
      controller.pulse("b");
      expect(attrs(a)).toEqual([]);
      expect(attrs(b)).toEqual(["data-pulse"]);

      vi.advanceTimersByTime(500);
      expect(attrs(b)).toEqual(["data-pulse"]);
      vi.advanceTimersByTime(900);
      expect(attrs(b)).toEqual([]);
    });

    it("clearPulse removes a running pulse at once and cancels its timer", () => {
      const controller = createBranchStateController();
      const el = group();
      controller.register("a", "nodes", el);
      controller.pulse("a");
      expect(attrs(el)).toEqual(["data-pulse"]);

      controller.clearPulse();
      expect(attrs(el)).toEqual([]);

      controller.pulse("a");
      vi.advanceTimersByTime(500);
      controller.clearPulse();
      controller.pulse("a");
      vi.advanceTimersByTime(700);
      expect(attrs(el)).toEqual(["data-pulse"]);
    });

    describe("a pulse requested before the branch has any group", () => {
      it("is applied to every group of the commit that registers them, and runs 1400 ms from then", async () => {
        const controller = createBranchStateController();
        const edges = group();
        const nodes = group();
        controller.pulse("a");
        vi.advanceTimersByTime(400);

        controller.register("a", "edges", edges);
        controller.register("a", "nodes", nodes);
        await Promise.resolve();
        expect(attrs(edges)).toEqual(["data-pulse"]);
        expect(attrs(nodes)).toEqual(["data-pulse"]);

        vi.advanceTimersByTime(1399);
        expect(attrs(nodes)).toEqual(["data-pulse"]);
        vi.advanceTimersByTime(1);
        expect(attrs(nodes)).toEqual([]);
      });

      it("is not applied once the pulse window has passed", async () => {
        const controller = createBranchStateController();
        const el = group();
        controller.pulse("a");
        vi.advanceTimersByTime(1400);

        controller.register("a", "nodes", el);
        await Promise.resolve();

        expect(attrs(el)).toEqual([]);
      });

      it("is discarded by clearPulse and by a newer pulse for another branch", async () => {
        const controller = createBranchStateController();
        const a = group();
        const b = group();
        controller.register("b", "nodes", b);

        controller.pulse("a");
        controller.clearPulse();
        controller.register("a", "nodes", a);
        await Promise.resolve();
        expect(attrs(a)).toEqual([]);

        const late = group();
        controller.pulse("c");
        controller.pulse("b");
        controller.register("c", "nodes", late);
        await Promise.resolve();
        expect(attrs(late)).toEqual([]);
        expect(attrs(b)).toEqual(["data-pulse"]);
      });

      it("does not touch a pulse that was already running when the group registers", async () => {
        const controller = createBranchStateController();
        const first = group();
        const second = group();
        controller.register("a", "nodes", first);
        controller.pulse("a");

        controller.register("a", "edges", second);
        await Promise.resolve();

        expect(attrs(first)).toEqual(["data-pulse"]);
        expect(attrs(second)).toEqual([]);
      });
    });
  });
});
