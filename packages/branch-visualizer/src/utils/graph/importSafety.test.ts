// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

// No jsdom pragma: a library module must import in a bare node environment.
import { nextDateAxisPartition } from "./dateAxisPartition";

it("imports the walk and its dependencies without a DOM", () => {
  expect(nextDateAxisPartition([], 1, "en-US").buckets).toEqual([]);
});
