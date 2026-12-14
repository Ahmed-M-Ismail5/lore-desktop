// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { configureStore } from "@reduxjs/toolkit";
import { describe, expect, it, vi } from "vitest";

import { loreUserInfo } from "./loreUserInfo";

const enqueueSpy = vi.fn();

vi.mock("@renderer/utils/awaitLoreInvoke", () => ({
  awaitLoreInvoke: () => Promise.resolve({ status: 0 }),
}));

vi.mock("@renderer/utils/loreQueue", () => ({
  enqueueLoreCall: (
    key: string,
    fn: () => Promise<unknown>,
    options: unknown
  ) => {
    enqueueSpy(key, options);
    return fn();
  },
}));

describe("loreUserInfo", () => {
  it("queues the lookup as background work in the background pool", async () => {
    const store = configureStore({ reducer: (state = {}) => state });

    await store.dispatch(
      loreUserInfo({ path: "/r", repositoryId: "r1", userIds: ["u2", "u1"] })
    );

    expect(enqueueSpy).toHaveBeenCalledWith(
      "usersInfo:r1:u1,u2",
      expect.objectContaining({
        scope: "/r",
        priority: "background",
        activity: expect.objectContaining({
          command: "authUserInfo",
          trigger: "background",
        }),
      })
    );
  });
});
