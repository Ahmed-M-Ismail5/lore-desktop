// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  CULL_BUFFER_PX,
  cullBoundsForViewport,
  sameCullBounds,
} from "./cullBounds";

const DIMENSIONS = { width: 1024, height: 700 };

describe("cullBoundsForViewport", () => {
  it("is unbounded before the viewport has a size", () => {
    expect(
      cullBoundsForViewport({ x: 0, y: 0, scale: 1 }, { width: 0, height: 600 })
    ).toEqual({
      minX: -Infinity,
      maxX: Infinity,
      minY: -Infinity,
      maxY: Infinity,
    });
  });

  it.each([0.1, 0.5, 1])(
    "covers the visible area plus the buffer at scale %s",
    (scale) => {
      for (const x of [0, -37, -1234.5, 812]) {
        const y = x / 2;
        const bounds = cullBoundsForViewport({ x, y, scale }, DIMENSIONS);
        const left = -x / scale;
        const top = -y / scale;
        expect(bounds.minX).toBeLessThanOrEqual(left - CULL_BUFFER_PX);
        expect(bounds.maxX).toBeGreaterThanOrEqual(
          left + DIMENSIONS.width / scale + CULL_BUFFER_PX
        );
        expect(bounds.minY).toBeLessThanOrEqual(top - CULL_BUFFER_PX);
        expect(bounds.maxY).toBeGreaterThanOrEqual(
          top + DIMENSIONS.height / scale + CULL_BUFFER_PX
        );
      }
    }
  );

  it("stays equal across a small pan and changes after a long one", () => {
    const start = cullBoundsForViewport(
      { x: -10, y: -10, scale: 1 },
      DIMENSIONS
    );
    const nudged = cullBoundsForViewport(
      { x: -40, y: -30, scale: 1 },
      DIMENSIONS
    );
    const far = cullBoundsForViewport(
      { x: -900, y: -10, scale: 1 },
      DIMENSIONS
    );
    expect(sameCullBounds(start, nudged)).toBe(true);
    expect(sameCullBounds(start, far)).toBe(false);
  });

  it.each([0.1, 0.5, 1])(
    "changes once per 200 screen pixels of panning at scale %s",
    (scale) => {
      let previous = cullBoundsForViewport({ x: 0, y: 0, scale }, DIMENSIONS);
      let changes = 0;
      for (let pan = 1; pan <= 1000; pan++) {
        const next = cullBoundsForViewport(
          { x: -pan, y: -pan, scale },
          DIMENSIONS
        );
        if (!sameCullBounds(previous, next)) changes++;
        previous = next;
      }
      expect(changes).toBe(5);
    }
  );

  it("stays equal across a small pan when zoomed out", () => {
    const start = cullBoundsForViewport(
      { x: -25, y: 0, scale: 0.1 },
      DIMENSIONS
    );
    const nudged = cullBoundsForViewport(
      { x: -45, y: 0, scale: 0.1 },
      DIMENSIONS
    );
    expect(sameCullBounds(start, nudged)).toBe(true);
  });
});
