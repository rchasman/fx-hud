import {
  drawBox,
  inset,
  paint,
  split,
  type Frame,
  type Rect,
  text,
  truncate,
  widthOf,
  wrap,
} from "tui";
import { layerGlyph, layerTitle, panelLayerInk, type SurfaceInks } from "../theme.ts";
import type { HitRegion, HudStore } from "../types.ts";

export interface InspectorDrawerState {
  scrollOffset: number;
  lastKey: string;
  rect: Rect | null;
}

export const createInspectorDrawerState = (): InspectorDrawerState => ({
  scrollOffset: 0,
  lastKey: "",
  rect: null,
});

/**
 * Non-blocking floating Inspector Drawer anchored to the bottom of the screen.
 * Unlike a modal Dialog trap, clicking ANY other 3D monolith, worker stack, trace row, or tab
 * outside this drawer immediately switches selection without requiring Esc first.
 */
export const renderDetailDrawer = (
  frame: Frame,
  store: HudStore,
  drawer: InspectorDrawerState,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  getNow: () => number,
): void => {
  const detail = store.detail;
  if (!detail) {
    drawer.rect = null;
    drawer.scrollOffset = 0;
    drawer.lastKey = "";
    return;
  }

  const key = `${detail.layer}:${detail.title}:${detail.subtitle}`;
  if (drawer.lastKey !== key) {
    drawer.lastKey = key;
    drawer.scrollOffset = 0;
  }

  const boxW = Math.min(76, Math.max(34, frame.rect.columns - 2));
  const boxH = Math.min(18, Math.max(10, Math.floor(frame.rect.rows * 0.44)));
  const x = Math.max(0, Math.floor((frame.rect.columns - boxW) / 2));
  const y = Math.max(1, frame.rect.rows - boxH - 1);
  const rect: Rect = { x, y, columns: boxW, rows: boxH };
  drawer.rect = rect;

  paint(frame, rect, inks.overlay);
  const titleStr = ` ${layerGlyph(detail.layer)} ${layerTitle(detail.layer)} · ${truncate(detail.title, Math.max(10, boxW - 18))} `;
  const inner = drawBox(frame.cells, rect, {
    border: "rounded",
    title: titleStr,
    style: inks.overlayBorder,
    titleStyle: inks.overlayBold,
  });
  const padded = inset(inner, [0, 1]);
  const summaryCount = Math.min(4, detail.summaryRows.length);
  const [metaRect, gapRect, jsonRect, actionRect] = split(
    padded,
    "rows",
    [summaryCount + 1, 1, -1, 1],
  );

  // Swallow clicks inside the drawer body so clicking inside does not fall through to underlying elements.
  hits.push({
    x: rect.x,
    y: rect.y,
    width: rect.columns,
    height: rect.rows,
    onClick: () => {},
  });

  if (metaRect) {
    text(
      frame,
      metaRect.x,
      metaRect.y,
      truncate(detail.subtitle, metaRect.columns),
      inks.overlayMuted,
      metaRect,
    );
    detail.summaryRows.slice(0, summaryCount).forEach(([k, v], idx) => {
      const ry = metaRect.y + 1 + idx;
      if (ry < metaRect.y + metaRect.rows) {
        text(frame, metaRect.x, ry, `${k.padEnd(11)}`, inks.overlayMuted, metaRect);
        text(
          frame,
          metaRect.x + 11,
          ry,
          truncate(v, Math.max(4, metaRect.columns - 11)),
          inks.overlayBold,
          metaRect,
        );
      }
    });
  }

  if (gapRect) {
    text(frame, gapRect.x, gapRect.y, "─".repeat(Math.max(0, gapRect.columns)), inks.overlayBorder, gapRect);
  }

  if (jsonRect && jsonRect.rows > 0) {
    const wrappedLines: Array<string> = [];
    const maxLineCols = Math.max(10, jsonRect.columns - 1);
    for (const rawLine of detail.jsonBody.split("\n")) {
      const parts = wrap(rawLine, maxLineCols);
      if (parts.length === 0) {
        wrappedLines.push("");
      } else {
        wrappedLines.push(...parts);
      }
    }
    const maxOff = Math.max(0, wrappedLines.length - jsonRect.rows);
    if (drawer.scrollOffset > maxOff) {
      drawer.scrollOffset = maxOff;
    }
    for (let r = 0; r < jsonRect.rows; r += 1) {
      const line = wrappedLines[drawer.scrollOffset + r];
      if (line !== undefined) {
        text(frame, jsonRect.x, jsonRect.y + r, line, inks.overlaySecondary, jsonRect);
      }
    }
  }

  if (actionRect) {
    const layerAccent = panelLayerInk(inks, detail.layer, true);
    const copyLabel = "[y] copy JSON";
    const closeLabel = "[Esc] close";
    const copyX = actionRect.x;
    text(frame, copyX, actionRect.y, copyLabel, layerAccent, actionRect);
    hits.push({
      x: copyX,
      y: actionRect.y,
      width: widthOf(copyLabel),
      height: 1,
      onClick: () => {
        frame.copy(detail.jsonBody);
        store.copyFeedbackUntilMs = getNow() + 2_200;
      },
    });

    const closeW = widthOf(closeLabel);
    const closeX = actionRect.x + actionRect.columns - closeW;
    text(frame, closeX, actionRect.y, closeLabel, inks.overlayBold, actionRect);
    hits.push({
      x: closeX,
      y: actionRect.y,
      width: closeW,
      height: 1,
      onClick: () => {
        store.detail = null;
      },
    });
  }
};
