// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import i18nInstance from "./config/i18n";

export { i18nInstance };
export {
  BranchVisualizerConnected as BranchVisualizer,
  type IBranchVisualizerProps,
} from "./components/BranchVisualizerConnected";
export * from "./components/ErrorBoundary";
export * from "./components/ErrorRenderer";
export * from "./components/FullscreenErrorLayout";
export * from "./types/types";
export { PlatformEventTag } from "./types/platformEvents";
export type { ILanguageChangedData } from "./types/platformEvents";
export { createStoreWithIpcProvider } from "./state/store";
export { correlationId } from "./utils/correlationId";
export { setLanguage } from "./state/slices/languageSlice";
export { selectLanguage, selectLocale } from "./state/selectors/selectLanguage";
export type { RootState } from "./state/store";
export { ClickContextType } from "./types/contextMenu";
export type {
  NodeClickContext,
  EdgeClickContext,
  BranchLabelClickContext,
  ClickContext,
  MenuRenderFunction,
  NodeMenuTrigger,
  SwitchBranchRequestHandler,
  BranchLabelClickHandler,
  RevisionSelectedHandler,
  SelectedRevision,
} from "./types/contextMenu";
export {
  revealArchivedBranches,
  hideArchivedBranches,
} from "./state/slices/branchesSlice";
export { setGraphVisibility, pulseBranch } from "./state/slices/revisionsSlice";
export { archivedBranchesVisibilityChanged } from "./state/actions/archiveVisibility";

// Debug utilities for state capture and diagnostics
export {
  DEBUG_DUMP_ENABLED,
  startConsoleCapture,
  stopConsoleCapture,
  getCapturedLogs,
  clearCapturedLogs,
  recordEvent,
  recordAction,
  trackPendingRequest,
  completePendingRequest,
  getEventHistory,
  clearEventHistory,
  createDebugMiddleware,
  createDebugDump,
  serializeDebugDump,
  copyDebugDumpToClipboard,
  downloadDebugDump,
  runDiagnostics,
  parseDumpJson,
  loadDumpFromFile,
  loadDumpFromClipboard,
  applyDumpToStore,
  extractMockDataFromDump,
  generateTestFromDump,
  getDumpSummary,
  DebugDumpButton,
  InternalDebugDumpButton,
  setDebugState,
  getDebugState,
  clearDebugState,
} from "./debug";
export type {
  IDebugDump,
  IDebugDumpParams,
  IDebugDumpMeta,
  IDebugDumpViewport,
  IDebugDumpComputed,
  IReplayResult,
  IDebugDumpButtonProps,
  IInternalDebugDumpButtonProps,
  IDebugComputedState,
} from "./debug";

// Revision-history fetch concurrency telemetry, collected only while the host
// opts in via the BranchVisualizer `telemetryEnabled` prop. The embedding host
// reads the peak to diagnose the parallelism ceiling and may route output to
// its own logger/metrics sink.
export {
  getRevisionFetchTelemetry,
  setRevisionFetchTelemetryLogger,
  type IRevisionFetchTelemetry,
} from "./utils/revisionFetchTelemetry";
export {
  setGraphLayoutWorkerFactory,
  type GraphLayoutWorkerFactory,
  type GraphLayoutWorkerLike,
} from "./utils/graph/graphLayoutClient";
