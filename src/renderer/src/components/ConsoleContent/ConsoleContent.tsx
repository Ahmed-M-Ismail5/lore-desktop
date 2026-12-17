// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import { themeVars } from "@epicgames/eds-react";
import { subscribeGlobalBatch } from "@renderer/utils/loreEventDispatcher";
import { useCallback, useLayoutEffect, useState } from "react";

import { ConsoleCommandList } from "../ConsoleCommandList";
import { ConsoleEventsPanel } from "../ConsoleEventsPanel";
import {
  applyInvokeWithEviction,
  seedFromReplay,
  selectReplayCommandId,
} from "./eventsLogUpdaters";

import type { LoreEvent } from "@lore-vcs/sdk/types/events";
import type { CssProps } from "@renderer/theme/styles";
import type { InProgressCommand, InvokeArguments } from "@shared/invoke";

export type EventsLogState = {
  [commandId: string]: {
    commandName: string;
    createdAt: string;
    metadata: unknown;
    inProgress: boolean;
    events: LoreEvent[];
  };
};

const consoleContentWrapperStyle: CssProps = {
  display: "flex",
  flexDirection: "row",
  height: "100%",
  borderTop: `1px solid ${themeVars.color.neutral[400]}`,
};

export const ConsoleContent = () => {
  const [selectedCommandId, setSelectedCommandId] = useState<string>("");
  const [showDebugEvents, setShowDebugEvents] = useState<boolean>(true);
  const [eventsLog, setEventsLog] = useState<EventsLogState>({});

  useLayoutEffect(() => {
    const handler = (args: InvokeArguments) => {
      setEventsLog((old) =>
        applyInvokeWithEviction(
          old,
          args.commandId,
          args.loreLibCall,
          args.metadata
        )
      );

      setSelectedCommandId((prev) => prev || args.commandId);
    };

    const unsubscribe = window.api.onLoreInvoke(handler);

    return () => unsubscribe();
  }, []);

  useLayoutEffect(() => {
    const handler = (args: InvokeArguments) => {
      setEventsLog((old) => {
        const entry = old[args.commandId];
        // The entry may have been evicted or cleared before its end event arrives.
        if (!entry) return old;
        return { ...old, [args.commandId]: { ...entry, inProgress: false } };
      });
    };

    const unsubscribe = window.api.onLoreInvokeEnd(handler);

    return () => unsubscribe();
  }, []);

  useLayoutEffect(() => {
    // Appends a whole batch in one update; the per-event copy-on-append this
    // replaces was quadratic in a command's event count.
    const handler = (
      events: LoreEvent[],
      { commandId }: { commandId: string; metadata?: unknown }
    ) => {
      setEventsLog((old) => {
        const base = old[commandId] ?? {
          commandName: "",
          createdAt: new Date().toISOString(),
          metadata: undefined,
          inProgress: true,
          events: [],
        };
        return {
          ...old,
          [commandId]: { ...base, events: [...base.events, ...events] },
        };
      });
    };

    const unsubscribe = subscribeGlobalBatch(handler);

    return () => unsubscribe();
  }, []);

  useLayoutEffect(() => {
    const handler = (commands: InProgressCommand[]) => {
      setEventsLog(seedFromReplay(commands));
      setSelectedCommandId(selectReplayCommandId(commands));
    };

    const unsubscribe = window.api.onConsoleReplayInProgress(handler);

    return () => unsubscribe();
  }, []);

  useLayoutEffect(() => {
    const handler = () => {
      setEventsLog({});
      setSelectedCommandId("");
    };

    const unsubscribe = window.api.onConsoleReset(handler);

    return () => unsubscribe();
  }, []);

  const setClearEvents = useCallback(() => {
    setEventsLog({});
  }, []);

  const selectedEvents = eventsLog[selectedCommandId]?.events ?? [];

  return (
    <div css={consoleContentWrapperStyle}>
      <ConsoleCommandList
        eventsLog={eventsLog}
        selectedCommandId={selectedCommandId}
        onSelect={setSelectedCommandId}
        showDebugEvents={showDebugEvents}
        setShowDebugEvents={setShowDebugEvents}
        setClearEvents={setClearEvents}
      />
      <ConsoleEventsPanel
        events={selectedEvents}
        showDebugEvents={showDebugEvents}
      />
    </div>
  );
};
