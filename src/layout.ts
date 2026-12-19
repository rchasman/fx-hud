import type { LayoutMode } from "./types.ts";

/**
 * Classifies the active viewport into one of 4 purpose-built layouts with 2-cell hysteresis
 * so dragging a Rex split pane border never causes layout flapping.
 */
export const classifyLayout = (
  columns: number,
  rows: number,
  previous: LayoutMode | null,
): LayoutMode => {
  const h = previous === "strip" ? 2 : 0;
  if (rows <= 16 + h && columns >= 84 - h) {
    return "strip";
  }
  const wHyst = previous === "wide" ? 2 : 0;
  if (columns >= 106 - wHyst && rows >= 24 - wHyst) {
    return "wide";
  }
  const sHyst = previous === "sidebar" ? 2 : 0;
  if (columns >= 48 - sHyst && rows >= 20 - sHyst) {
    return "sidebar";
  }
  return "compact";
};
