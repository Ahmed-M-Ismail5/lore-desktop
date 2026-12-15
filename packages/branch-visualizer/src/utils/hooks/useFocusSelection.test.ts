// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { act, renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useFocusSelection } from "./useFocusSelection";

import type { IBranchStateController } from "../graph/branchStateController";
import type { IBranchRenderRecord } from "../graph/renderTypes";

const record = (branchId: string, lane: number): IBranchRenderRecord => ({
  branchId,
  lane,
  laneY: lane * 48,
});

const records = (...ids: string[]): Record<string, IBranchRenderRecord> => {
  const result: Record<string, IBranchRenderRecord> = Object.create(null);
  ids.forEach((id, index) => {
    result[id] = record(id, index);
  });
  return result;
};

const stubController = () => {
  const setSelected = vi.fn();
  const controller: IBranchStateController = {
    register: vi.fn(),
    unregister: vi.fn(),
    setSelected,
    setHovered: vi.fn(),
    pulse: vi.fn(),
    clearPulse: vi.fn(),
    markUserGesture: vi.fn(),
    userGestures: vi.fn(),
  };
  return { controller, setSelected };
};

interface IProps {
  branchRecords: Record<string, IBranchRenderRecord>;
}

describe("useFocusSelection", () => {
  it("the returned selector selects a lane; records that still hold it keep it across rebuilds; records without it clear it for good, even when the id comes back; a null controller is a no-op", () => {
    const { controller, setSelected } = stubController();
    const initialProps: IProps = { branchRecords: records("main", "feature") };
    const { result, rerender } = renderHook(
      ({ branchRecords }: IProps) =>
        useFocusSelection(controller, branchRecords),
      { initialProps }
    );
    expect(setSelected.mock.calls.filter(([id]) => id !== null)).toEqual([]);

    act(() => result.current("feature"));
    expect(setSelected).toHaveBeenLastCalledWith("feature");
    rerender({ branchRecords: records("main", "feature") });
    expect(setSelected).toHaveBeenLastCalledWith("feature");
    rerender({ branchRecords: records() });
    expect(setSelected).toHaveBeenLastCalledWith(null);
    rerender({ branchRecords: records("main", "feature") });
    expect(setSelected).toHaveBeenLastCalledWith(null);

    expect(() => {
      const { result: nullResult } = renderHook(() =>
        useFocusSelection(null, records("main"))
      );
      act(() => nullResult.current("main"));
    }).not.toThrow();
  });
});
