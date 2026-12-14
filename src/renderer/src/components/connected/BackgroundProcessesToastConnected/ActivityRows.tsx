// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT

import {
  Button,
  IconButton,
  ProgressIndicator,
  Tooltip,
  XMarkIcon,
  themeVars,
} from "@epicgames/eds-react";
import { useAppDispatch, useAppSelector } from "@renderer/state/hooks";
import {
  dismissActivity,
  dismissBackgroundActivity,
  selectKnownActivityCommands,
  selectLoadedCount,
  selectVisibleActivityRows,
} from "@renderer/state/slices/longRunningOperationsSlice";
import { spacing } from "@renderer/theme/spacing";
import { commandName, phaseLabel } from "@renderer/utils/inFlightCommandNames";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";

import { ElapsedLabel } from "./ElapsedLabel";

import type { CssProps } from "@renderer/theme/styles";
import type { InFlightCommand, InFlightPhase } from "@shared/inFlightCommands";

const rowStyle: CssProps = {
  minWidth: "250px",
  maxWidth: "360px",
  padding: spacing(1, 2),
  backgroundColor: themeVars.color.background.elevated.low,
  borderTop: `1px solid ${themeVars.color.border.subtle}`,
  display: "flex",
  alignItems: "center",
  gap: spacing(1),
};

const listStyle: CssProps = { display: "flex", flexDirection: "column" };

const labelStyle: CssProps = { flex: 1, minWidth: 0 };

// The ticking elapsed label is deliberately outside the live region: it would
// be re-announced every second.
const liveRegionStyle: CssProps = {
  position: "absolute",
  width: "1px",
  height: "1px",
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  whiteSpace: "nowrap",
};

const loadedKeys: Record<string, string> = {
  branchList: "toast.progress.branches",
  revisionHistory: "toast.progress.revisions",
};

export const MAX_USER_ROWS = 3;

interface IActivityRowProps {
  command: string;
  phase: InFlightPhase;
  startedAt: number;
  cancelIds: string;
  isBackground: boolean;
  count?: number;
  loaded?: number;
  dismissIds: string;
  onDismiss: (commandIds: string[]) => void;
}

const DismissButton = memo(function DismissButton({
  dismissIds,
  onDismiss,
}: {
  dismissIds: string;
  onDismiss: (commandIds: string[]) => void;
}) {
  const { t } = useTranslation();
  const handleClick = useCallback(
    () => onDismiss(JSON.parse(dismissIds) as string[]),
    [dismissIds, onDismiss]
  );
  const label = t("activity.dismiss");
  return (
    <Tooltip label={label}>
      <IconButton
        aria-label={label}
        icon={<XMarkIcon size={16} />}
        iconColor="secondary"
        variant="ghost"
        onClick={handleClick}
      />
    </Tooltip>
  );
});

const CancelButton = memo(function CancelButton({
  cancelIds,
}: {
  cancelIds: string;
}) {
  const { t } = useTranslation();
  // Background reads are safe to stop: the next refresh starts them again.
  const handleCancel = useCallback(() => {
    for (const commandId of JSON.parse(cancelIds) as string[]) {
      window.api.loreCancel(commandId);
    }
  }, [cancelIds]);
  if (cancelIds === "[]") return null;
  return (
    <Button variant="ghost" onClick={handleCancel}>
      {t("activity.cancel")}
    </Button>
  );
});

const userMessageKey = (count: number, loaded: number | undefined) =>
  count > 1
    ? "activity.label.userGrouped"
    : loaded === undefined
      ? "activity.label.user"
      : "activity.label.userCounted";

const ActivityRow = memo(function ActivityRow({
  command,
  phase,
  startedAt,
  cancelIds,
  isBackground,
  count = 1,
  loaded,
  dismissIds,
  onDismiss,
}: IActivityRowProps) {
  const { t } = useTranslation();
  return (
    <div css={rowStyle} data-testid="activity-row" data-activity-row="">
      <div css={labelStyle}>
        <ProgressIndicator
          label={
            <ElapsedLabel
              since={startedAt}
              messageKey={
                isBackground
                  ? "activity.label.background"
                  : userMessageKey(count, loaded)
              }
              params={{
                name: commandName(t, command),
                phase: phaseLabel(t, phase),
                count: String(count),
                loaded:
                  loaded === undefined
                    ? ""
                    : t(loadedKeys[command], { count: loaded }),
              }}
            />
          }
        />
      </div>
      <CancelButton cancelIds={cancelIds} />
      <DismissButton dismissIds={dismissIds} onDismiss={onDismiss} />
    </div>
  );
});

const MoreActivityRow = memo(function MoreActivityRow({
  count,
  cancelIds,
  dismissIds,
  onDismiss,
}: {
  count: number;
  cancelIds: string;
  dismissIds: string;
  onDismiss: (commandIds: string[]) => void;
}) {
  const { t } = useTranslation();
  return (
    <div css={rowStyle} data-testid="activity-row" data-activity-row="">
      <div css={labelStyle}>
        <ProgressIndicator label={t("activity.more", { count })} />
      </div>
      <CancelButton cancelIds={cancelIds} />
      <DismissButton dismissIds={dismissIds} onDismiss={onDismiss} />
    </div>
  );
});

const UserGroupActivityRow = memo(function UserGroupActivityRow({
  commandId,
  count = 1,
  ...rest
}: Omit<IActivityRowProps, "loaded"> & { commandId: string }) {
  const streamed = useAppSelector((state) =>
    selectLoadedCount(state, commandId)
  );
  const loaded =
    count === 1 && Object.hasOwn(loadedKeys, rest.command)
      ? streamed
      : undefined;
  return <ActivityRow {...rest} count={count} loaded={loaded} />;
});

const cancelIdsOf = (commands: InFlightCommand[]) =>
  JSON.stringify(
    commands
      .filter((command) => command.cancellable)
      .map((command) => command.commandId)
  );

// Module-level so a remount of the monitor does not announce a running command
// again; pruned against every in-flight command, not just the visible rows.
const announced: Record<string, number> = Object.create(null);

// Announces each command once, when it first appears; later ticks and phase
// changes stay silent.
function useAnnouncement(
  user: InFlightCommand[],
  background: InFlightCommand[],
  inFlight: InFlightCommand[]
): string {
  const { t } = useTranslation();
  const [message, setMessage] = useState("");
  useEffect(() => {
    const current = [...user, ...background];
    const present: Record<string, true> = Object.create(null);
    for (const command of inFlight) present[command.commandId] = true;
    for (const id of Object.keys(announced)) {
      if (!present[id]) delete announced[id];
    }
    const fresh = current.filter(
      (command) => announced[command.commandId] !== command.startedAt
    );
    if (fresh.length === 0) return;
    for (const command of fresh)
      announced[command.commandId] = command.startedAt;
    // One message per change; a person's command outranks background work.
    const first =
      fresh.find((command) => command.trigger === "user") ?? fresh[0];
    setMessage(
      first.trigger === "background"
        ? t("activity.announce.background")
        : t("activity.announce.user", {
            name: commandName(t, first.command),
            phase: phaseLabel(t, first.phase),
          })
    );
  }, [user, background, inFlight, t]);
  return message;
}

interface IUserGroup {
  key: string;
  commands: InFlightCommand[];
}

const groupUserCommands = (commands: InFlightCommand[]): IUserGroup[] => {
  const groups: Record<string, IUserGroup> = Object.create(null);
  const ordered: IUserGroup[] = [];
  for (const command of commands) {
    const key = `${command.command}\u0000${command.phase}`;
    const group = groups[key];
    if (group) {
      group.commands.push(command);
      continue;
    }
    groups[key] = { key, commands: [command] };
    ordered.push(groups[key]);
  }
  return ordered;
};

const idsOf = (commands: InFlightCommand[]) =>
  JSON.stringify(commands.map((command) => command.commandId));

const ROW_SELECTOR = "[data-activity-row]";

const rowIndexOf = (list: HTMLElement, element: Element | null) => {
  const row = element?.closest(ROW_SELECTOR);
  if (!row || !list.contains(row)) return undefined;
  return Array.from(list.querySelectorAll(ROW_SELECTOR)).indexOf(row);
};

function useKeepFocusInRows() {
  const listRef = useRef<HTMLDivElement>(null);
  const removedRowIndex = useRef<number | undefined>(undefined);
  const rememberFocusedRow = useCallback(() => {
    const list = listRef.current;
    removedRowIndex.current = list
      ? rowIndexOf(list, document.activeElement)
      : undefined;
  }, []);
  useLayoutEffect(() => {
    const index = removedRowIndex.current;
    const list = listRef.current;
    if (index === undefined || !list) return;
    removedRowIndex.current = undefined;
    if (list.contains(document.activeElement)) return;
    const rows = list.querySelectorAll(ROW_SELECTOR);
    const row = rows[Math.min(index, rows.length - 1)];
    const buttons = row?.querySelectorAll<HTMLElement>("button");
    (buttons?.[buttons.length - 1] ?? list).focus();
  });
  return { listRef, rememberFocusedRow };
}

export const ActivityRows = memo(function ActivityRows() {
  const dispatch = useAppDispatch();
  const { user, background } = useAppSelector(selectVisibleActivityRows);
  const inFlight = useAppSelector(selectKnownActivityCommands);
  const message = useAnnouncement(user, background, inFlight);
  const { listRef, rememberFocusedRow } = useKeepFocusInRows();
  const dismiss = useCallback(
    (commandIds: string[]) => {
      rememberFocusedRow();
      dispatch(dismissActivity(commandIds));
    },
    [dispatch, rememberFocusedRow]
  );
  const dismissBackground = useCallback(() => {
    rememberFocusedRow();
    dispatch(dismissBackgroundActivity());
  }, [dispatch, rememberFocusedRow]);

  const groups = useMemo(() => groupUserCommands(user), [user]);
  const shown = groups.slice(0, MAX_USER_ROWS);
  const rest = groups.slice(MAX_USER_ROWS).flatMap((group) => group.commands);

  return (
    <div css={listStyle} ref={listRef} tabIndex={-1}>
      <div
        css={liveRegionStyle}
        role="status"
        aria-live="polite"
        data-testid="activity-live-region"
      >
        {message}
      </div>
      {shown.map(({ key, commands }) => {
        const [first] = commands;
        return (
          <UserGroupActivityRow
            key={key}
            commandId={first.commandId}
            command={first.command}
            phase={first.phase}
            startedAt={first.startedAt}
            cancelIds={cancelIdsOf(commands)}
            isBackground={false}
            count={commands.length}
            dismissIds={idsOf(commands)}
            onDismiss={dismiss}
          />
        );
      })}
      {rest.length > 0 ? (
        <MoreActivityRow
          count={rest.length}
          cancelIds={cancelIdsOf(rest)}
          dismissIds={idsOf(rest)}
          onDismiss={dismiss}
        />
      ) : null}
      {background.length > 0 ? (
        <ActivityRow
          command={background[0].command}
          phase={background[0].phase}
          startedAt={background[0].startedAt}
          cancelIds={cancelIdsOf(background)}
          isBackground
          dismissIds="[]"
          onDismiss={dismissBackground}
        />
      ) : null}
    </div>
  );
});
