// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { describe, expect, expectTypeOf, it } from "vitest";

import type {
  IBranchLabelNode,
  IBranchVisualizerProps,
  IGraphEdge,
  IRevisionNode,
  TGraphNode,
} from "./index";

const RUNTIME_EXPORT_NAMES = [
  "BranchCategory",
  "BranchVisualizer",
  "ClickContextType",
  "DEBUG_DUMP_ENABLED",
  "DebugDumpButton",
  "ErrorBoundary",
  "ErrorRenderer",
  "FullscreenErrorLayout",
  "GraphNodeType",
  "InternalDebugDumpButton",
  "LoreLocation",
  "PlatformEventTag",
  "applyDumpToStore",
  "archivedBranchesVisibilityChanged",
  "clearCapturedLogs",
  "clearDebugState",
  "clearEventHistory",
  "completePendingRequest",
  "copyDebugDumpToClipboard",
  "correlationId",
  "createDebugDump",
  "createDebugMiddleware",
  "createStoreWithIpcProvider",
  "downloadDebugDump",
  "extractMockDataFromDump",
  "generateTestFromDump",
  "getCapturedLogs",
  "getDebugState",
  "getDumpSummary",
  "getEventHistory",
  "getRevisionFetchTelemetry",
  "hideArchivedBranches",
  "i18nInstance",
  "isLoreEvent",
  "isPlatformEvent",
  "loadDumpFromClipboard",
  "loadDumpFromFile",
  "parseDumpJson",
  "parseLoreEventJSON",
  "pulseBranch",
  "recordAction",
  "recordEvent",
  "revealArchivedBranches",
  "runDiagnostics",
  "selectLanguage",
  "selectLocale",
  "serializeDebugDump",
  "setDebugState",
  "setGraphLayoutWorkerFactory",
  "setGraphVisibility",
  "setLanguage",
  "setRevisionFetchTelemetryLogger",
  "startConsoleCapture",
  "stopConsoleCapture",
  "trackPendingRequest",
];

describe("index exports", () => {
  it("runtime export names and the members of IBranchVisualizerProps, IRevisionNode, IBranchLabelNode, TGraphNode and IGraphEdge are unchanged", async () => {
    const names = Object.keys(await import("./index")).sort();
    expect(names).toEqual(RUNTIME_EXPORT_NAMES);

    expectTypeOf<keyof IBranchVisualizerProps>().toEqualTypeOf<
      | "onMenuTrigger"
      | "onSwitchBranchRequest"
      | "nodeMenuTrigger"
      | "onRevisionSelected"
      | "onBranchLabelClick"
      | "menuBoundingElement"
      | "telemetryEnabled"
      | "revisionBatchSize"
      | "remoteBranchesEnabled"
      | "reuseLanes"
    >();
    expectTypeOf<keyof IRevisionNode>().toEqualTypeOf<
      | "id"
      | "type"
      | "revision"
      | "isBranchingPoint"
      | "isMergingPoint"
      | "x"
      | "y"
      | "lane"
      | "branchId"
    >();
    expectTypeOf<keyof IBranchLabelNode>().toEqualTypeOf<
      | "id"
      | "type"
      | "x"
      | "y"
      | "lane"
      | "branchId"
      | "branchName"
      | "branchCreated"
    >();
    expectTypeOf<keyof TGraphNode>().toEqualTypeOf<
      "id" | "type" | "x" | "y" | "lane" | "branchId"
    >();
    expectTypeOf<keyof IGraphEdge>().toEqualTypeOf<
      "from" | "to" | "fromLane" | "toLane" | "shape" | "isMergeEdge" | "chain"
    >();
  }, 30_000);
});
