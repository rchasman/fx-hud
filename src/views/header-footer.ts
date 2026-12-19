import {
  center,
  Dialog,
  drawBox,
  inset,
  paint,
  type Frame,
  type Rect,
  text,
  truncate,
  widthOf,
} from "tui";
import { formatUsd } from "../data.ts";
import type { SurfaceInks } from "../theme.ts";
import type { ComputedHud, HitRegion, HudStore, ViewTab } from "../types.ts";

const TABS: ReadonlyArray<{ readonly id: ViewTab; readonly label: string; readonly key: string }> = [
  { id: "monitor", label: "Monitor", key: "1" },
  { id: "sessions", label: "Sessions", key: "2" },
];

export const renderHeader = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  store: HudStore,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  displayTotalCost: number,
  onSelectTab: (tab: ViewTab) => void,
): void => {
  paint(frame, rect, inks.ground);
  const y = rect.y;
  let x = rect.x + 1;
  const maxRight = rect.x + rect.columns - 1;

  // Live beacon with explicit state
  const pulse = !hud.frozen && hud.anyActive;
  const beaconGlyph = hud.frozen ? "⏸" : pulse ? "●" : "○";
  const beaconInk = hud.frozen
    ? inks.groundErr
    : pulse
      ? inks.groundNeon
      : inks.groundMuted;
  x = text(frame, x, y, beaconGlyph, beaconInk, rect);
  const stateWord = hud.frozen ? "PAUSED" : pulse ? "LIVE" : "IDLE";
  x = text(frame, x + 1, y, stateWord, pulse ? inks.groundNeon : inks.groundMuted, rect);
  x += 2;

  // Right side: total ledger cost + compact state badges
  const costStr = formatUsd(displayTotalCost, hud.astraCostEstimated && hud.astraCost > 0);
  let badgeStr = "";
  if (hud.stale) {
    badgeStr = "STALE";
  } else if (hud.frozen) {
    badgeStr = "FROZEN";
  } else if (hud.pinned) {
    badgeStr = "PIN";
  } else if (hud.scope === "all") {
    badgeStr = `ALL·${hud.sessionCount}`;
  } else if (hud.followTabs) {
    badgeStr = "FOLLOW";
  }

  const costWidth = widthOf(costStr);
  const badgeWidth = badgeStr.length > 0 ? widthOf(badgeStr) + 2 : 0;
  const rightStart = Math.max(x + 2, maxRight - costWidth - badgeWidth);

  if (badgeStr.length > 0 && rightStart + badgeWidth < maxRight) {
    const badgeInk = hud.stale || hud.frozen
      ? inks.groundErr
      : hud.pinned
        ? inks.groundNeon
        : inks.groundMuted;
    text(frame, rightStart, y, badgeStr, badgeInk, rect);
  }
  text(frame, Math.max(x, maxRight - costWidth), y, costStr, inks.groundPrimary, rect);

  // Clickable tabs (hidden only in ultra-narrow < 34 cols)
  const tabsLimit = rightStart - 2;
  if (rect.columns >= 34 && x < tabsLimit) {
    for (const tab of TABS) {
      const compactLabel = rect.columns < 52 ? tab.label.slice(0, 3) : tab.label;
      const pill = ` ${compactLabel} `;
      const pillW = widthOf(pill);
      if (x + pillW > tabsLimit) {
        break;
      }
      const active = store.activeTab === tab.id;
      const pillInk = active ? inks.raisedBold : inks.groundMuted;
      text(frame, x, y, pill, pillInk, rect);
      const tabId = tab.id;
      hits.push({
        x,
        y,
        width: pillW,
        height: 1,
        onClick: () => onSelectTab(tabId),
      });
      x += pillW + 1;
    }
  }

  // Optional session title in wide header when space allows
  const titleRoom = tabsLimit - x - 2;
  if (titleRoom >= 20 || widthOf(hud.sessionTitle) <= titleRoom) {
    const titleLabel = truncate(hud.sessionTitle, Math.min(30, titleRoom));
    const titleX = tabsLimit - widthOf(titleLabel);
    if (titleX > x) {
      text(frame, titleX, y, titleLabel, inks.groundMuted, rect);
    }
  }
};

const orbitLabel = (store: HudStore): string => {
  if (store.isoAutoOrbit) return "orbit●";
  return store.isoYawDeg !== 0 ? `orbit ${Math.round(store.isoYawDeg)}°` : "orbit";
};

export const renderFooter = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  store: HudStore,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  canOrbit: boolean,
  onToggleOrbit: () => void,
): void => {
  paint(frame, rect, inks.ground);
  const y = rect.y;
  const rightEdge = rect.x + rect.columns - 1;

  if (store.copyFeedbackUntilMs > hud.now) {
    text(frame, rect.x + 1, y, "✓ Copied JSON to clipboard", inks.groundOk, rect);
    return;
  }

  const orbitKey = "[/]/o";
  let items: ReadonlyArray<readonly [string, string]>;
  if (store.detail) {
    items = [
      ["y", "copy"],
      ["Esc", "close"],
    ];
  } else if (store.helpOpen) {
    items = [["Esc", "close"]];
  } else if (store.activeTab === "sessions") {
    items = [
      ["↑↓", "move"],
      ["Enter", "pin"],
      ["f", "auto-follow"],
      ["1-2", "tabs"],
      ["q", "quit"],
    ];
  } else {
    items = [
      ...(canOrbit ? [[orbitKey, orbitLabel(store)] satisfies [string, string]] : []),
      ["t", "stage"],
      ["v", "panel"],
      ["↑↓", "scroll"],
      ["1-2", "tabs"],
      ["s", hud.scope === "active" ? "all" : "active"],
      ["f", hud.followTabs ? "pin" : "follow"],
      ["p", hud.frozen ? "resume" : "freeze"],
      ["?", "help"],
      ["q", "quit"],
    ];
  }

  let x = rect.x + 1;
  const dockTag = rect.columns >= 54 ? store.dockSide : "";
  const dockW = dockTag.length > 0 ? widthOf(dockTag) + 2 : 0;
  const maxX = rightEdge - dockW;

  for (const [key, desc] of items) {
    const segW = widthOf(key) + 1 + widthOf(desc) + 2;
    if (x + segW > maxX) {
      break;
    }
    if (key === orbitKey) hits.push({ x, y, width: segW - 2, height: 1, onClick: onToggleOrbit });
    x = text(frame, x, y, key, inks.groundSecondary, rect);
    x = text(frame, x + 1, y, desc, inks.groundMuted, rect);
    x += 2;
  }

  if (dockTag.length > 0) {
    text(frame, rightEdge - widthOf(dockTag), y, dockTag, inks.groundFaint, rect);
  }
};

export const renderHelpDialog = (
  frame: Frame,
  store: HudStore,
  inks: SurfaceInks,
): void => {
  Dialog.Root(
    frame,
    {
      id: "help-dialog",
      label: "Keybindings",
      title: " fx-hud Controls ",
      open: store.helpOpen,
      dismissible: true,
      onOpenChange: (open) => {
        store.helpOpen = open;
      },
    },
    (root) => {
      const boxW = Math.min(66, Math.max(32, frame.rect.columns - 4));
      const boxH = Math.min(19, Math.max(12, frame.rect.rows - 4));
      const dialogRect = center(frame.rect, boxW, boxH);
      Dialog.Content(root, dialogRect, () => {
        paint(frame, dialogRect, inks.overlay);
        const inner = drawBox(frame.cells, dialogRect, {
          border: "rounded",
          title: " Controls ",
          style: inks.overlayBorder,
          titleStyle: inks.overlayBold,
        });
        const padded = inset(inner, [0, 1]);
        const bindings: ReadonlyArray<readonly [string, string]> = [
          ["[ / ] / ← / → / 0", "Orbit left or right, reset with 0"],
          ["o", "Toggle auto-orbit"],
          ["Drag", "Click and drag on 3D stage to orbit"],
          ["t", "Toggle full-screen 3D stage vs Live Panel"],
          ["v", "Cycle Live Panel: Traces / Swarm / Flow"],
          ["↑ / ↓ / Wheel", "Scroll live TRACES list (g = live top)"],
          ["1 / 2", "Switch Monitor, Sessions"],
          ["Tab", "Cycle tabs"],
          ["s", "Toggle active session vs all sessions"],
          ["f", "Toggle Rex tab auto-follow"],
          ["d", "Cycle Rex dock mode"],
          ["p", "Freeze / resume live telemetry"],
          ["c", "Clear event counters from now"],
          ["Enter / Click", "Inspect monolith, span, worker, or pin session"],
          ["y", "Copy JSON inside detail inspector"],
          ["? / Esc", "Toggle help / close overlay"],
          ["q / Ctrl+C", "Quit fx-hud"],
        ];

        let row = padded.y;
        const maxRow = padded.y + padded.rows;
        for (const [k, desc] of bindings) {
          if (row >= maxRow) {
            break;
          }
          const keyWidth = padded.columns < 56 ? widthOf(k) + 2 : Math.max(15, widthOf(k) + 2);
          text(frame, padded.x, row, k, inks.overlayBold, padded);
          text(
            frame,
            padded.x + keyWidth,
            row,
            truncate(desc, Math.max(6, padded.columns - keyWidth)),
            inks.overlaySecondary,
            padded,
          );
          row += 1;
        }
      });
    },
  );
};
