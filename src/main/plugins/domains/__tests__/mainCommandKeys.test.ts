// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { collectCommandKeys } from "@shared/plugins/commandKeyCollisions";
import { mainCommandKeys } from "@shared/plugins/mainCommandKeys";
import { describe, expect, it } from "vitest";

import { mainDomains } from "../index";

describe("mainCommandKeys", () => {
  it("matches the keys registered by the main domains", () => {
    expect([...mainCommandKeys].sort()).toEqual(
      collectCommandKeys(mainDomains).sort()
    );
  });
});
