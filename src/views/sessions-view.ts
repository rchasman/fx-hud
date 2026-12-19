import { basename } from "node:path";
import { paint, split, Table, type Frame, type Rect, type TableColumn, type TableRow, text, truncate } from "tui";
import { formatTokens, formatUsd, readSessionLog, shortModelName } from "../data.ts";
import type { SurfaceInks } from "../theme.ts";
import type { ComputedHud, HudStore } from "../types.ts";

export const renderSessionsView = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  store: HudStore,
  inks: SurfaceInks,
): void => {
  const padded: Rect = {
    x: rect.x + 1,
    y: rect.y,
    columns: Math.max(12, rect.columns - 2),
    rows: Math.max(4, rect.rows),
  };
  paint(frame, padded, inks.panel);

  const [banner, tableRect] = split(padded, "rows", [2, -1]);
  if (!banner || !tableRect) {
    return;
  }

  const followStatus = store.pinnedSessionId
    ? `Pinned to ${store.pinnedSessionId} (press f to auto-follow Rex focus)`
    : `Auto-following active Rex focus · ${hud.sessionCount} live session${hud.sessionCount === 1 ? "" : "s"}`;

  text(frame, banner.x + 1, banner.y, "LIVE FX SESSIONS", inks.panelBold, banner);
  text(
    frame,
    banner.x + 1,
    banner.y + 1,
    truncate(followStatus, Math.max(10, banner.columns - 2)),
    store.pinnedSessionId ? inks.panelNeon : inks.panelMuted,
    banner,
  );

  if (store.liveSessions.length === 0) {
    text(
      frame,
      tableRect.x + 1,
      tableRect.y + 1,
      "No active fx sessions detected.",
      inks.panelMuted,
      tableRect,
    );
    return;
  }

  const wide = tableRect.columns >= 78;
  const columns: ReadonlyArray<TableColumn> = wide
    ? [
        { label: "STATE", width: 9 },
        { label: "SESSION" },
        { label: "WORKSPACE", width: 16 },
        { label: "MODEL", width: 10 },
        { label: "CTX", width: 7, align: "right" },
        { label: "COST", width: 9, align: "right" },
      ]
    : [
        { label: "ST", width: 4 },
        { label: "SESSION" },
        { label: "COST", width: 9, align: "right" },
      ];

  const rows: ReadonlyArray<TableRow> = store.liveSessions.map((sess) => {
    const snap = readSessionLog(sess.id, sess.model, sess.state, store.sessionCache);
    const isActive = sess.id === hud.activeSession?.id;
    const isPinned = sess.id === store.pinnedSessionId;
    const phaseGlyph = sess.state === "working" ? "●" : "○";
    const marker = isPinned ? "★" : isActive ? "›" : " ";
    const stateLabel = wide
      ? `${marker}${phaseGlyph} ${sess.state === "working" ? "live" : "idle"}`
      : `${marker}${phaseGlyph}`;
    const ws = sess.workspaceRoot ? basename(sess.workspaceRoot) || sess.workspaceRoot : "-";
    const costStr = formatUsd(snap?.costUsd ?? 0);
    const ctxStr = snap && snap.lastContextTokens > 0 ? formatTokens(snap.lastContextTokens) : "-";

    if (wide) {
      return {
        value: sess.id,
        cells: [stateLabel, sess.title, ws, shortModelName(snap?.model ?? sess.model), ctxStr, costStr],
      };
    }
    return {
      value: sess.id,
      cells: [stateLabel, sess.title, costStr],
    };
  });

  const innerTable: Rect = {
    x: tableRect.x + 1,
    y: tableRect.y,
    columns: Math.max(10, tableRect.columns - 2),
    rows: Math.max(2, tableRect.rows),
  };

  Table.Root(
    frame,
    {
      id: "sessions-table",
      label: "Live Sessions",
      columns,
      rows,
      value: hud.activeSession?.id ?? "",
      onValueChange: (value) => {
        if (value) {
          store.pinnedSessionId = value;
          store.activeSessionId = value;
          store.activeTab = "monitor";
        }
      },
    },
    (root) => Table.Content(root, innerTable),
  );
};
