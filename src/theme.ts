import { defaultTheme, type Frame, type StyleInput, type Theme } from "tui";
import type { HudLayer } from "./hud-events.ts";
import type { TraceKind } from "./types.ts";

export interface PaletteHex {
  readonly ground: number;
  readonly panel: number;
  readonly panelHover: number;
  readonly raised: number;
  readonly overlay: number;
  readonly hairline: number;
  readonly border: number;

  readonly textPrimary: number;
  readonly textSecondary: number;
  readonly textMuted: number;
  readonly textFaint: number;

  readonly neon: number;
  readonly neonDim: number;
  readonly jev: number;
  readonly jevDim: number;
  readonly astra: number;
  readonly astraDim: number;
  readonly fable: number;
  readonly fableDim: number;

  readonly ok: number;
  readonly okDim: number;
  readonly err: number;
  readonly errDim: number;
}

export const PALETTE: PaletteHex = {
  ground: 0x05070b,
  panel: 0x0b0f16,
  panelHover: 0x111722,
  raised: 0x151d2a,
  overlay: 0x1c2536,
  hairline: 0x1d2635,
  border: 0x2b374b,

  textPrimary: 0xebf0f7,
  textSecondary: 0xa8b6ca,
  textMuted: 0x7c8ea6,
  textFaint: 0x5a6b82,

  neon: 0x22d3ee,
  neonDim: 0x123e4a,
  jev: 0xc4f542,
  jevDim: 0x364714,
  astra: 0xff9e2c,
  astraDim: 0x4d3110,
  fable: 0xb388ff,
  fableDim: 0x342657,

  ok: 0x34d399,
  okDim: 0x144535,
  err: 0xff4d5e,
  errDim: 0x4f1a22,
};

export const hex = (color: number): `#${string}` =>
  `#${(color & 0xffffff).toString(16).padStart(6, "0")}`;

export const layerColor = (layer: "lead" | HudLayer, active: boolean): number => {
  if (layer === "lead") {
    return active ? PALETTE.neon : PALETTE.neonDim;
  }
  if (layer === "jev") {
    return active ? PALETTE.jev : PALETTE.jevDim;
  }
  if (layer === "astra") {
    return active ? PALETTE.astra : PALETTE.astraDim;
  }
  return active ? PALETTE.fable : PALETTE.fableDim;
};

export const layerGlyph = (layer: "lead" | HudLayer): string => {
  if (layer === "lead") {
    return "◆";
  }
  if (layer === "jev") {
    return "⟐";
  }
  if (layer === "astra") {
    return "⊞";
  }
  return "◉";
};

/**
 * Unique 1-cell Pilot-TUI-style geometric Unicode glyph per tool/span type for TRACES.
 * Zero emojis; every glyph is 1 monospace cell wide.
 */
export const traceToolGlyph = (layer: "lead" | HudLayer, title: string, kind?: TraceKind): string => {
  if (layer === "jev" || kind === "route") {
    return "⟐";
  }
  if (kind === "worker" || kind === "swarm" || kind === "subagent") {
    return layer === "fable" ? "◉" : "⊞";
  }
  if (kind === "advisor") {
    return "◉";
  }
  if (kind === "model") {
    return layer === "lead" ? "◆" : "◎";
  }
  const lower = title.toLowerCase();
  if (kind !== "tool") {
    if (layer === "fable") {
      return "◉";
    }
    if (layer === "astra") {
      return "⊞";
    }
    if (lower.startsWith("model") || lower.startsWith("lead ")) {
      return "◆";
    }
  }
  if (lower.startsWith("shell") || lower.startsWith("bash") || lower.startsWith("verify")) {
    return "▸";
  }
  if (lower.startsWith("read_file") || lower.startsWith("read_tool")) {
    return "◫";
  }
  if (lower.startsWith("edit_file")) {
    return "✎";
  }
  if (lower.startsWith("write_file")) {
    return "◱";
  }
  if (lower.startsWith("grep")) {
    return "⌕";
  }
  if (lower.startsWith("glob")) {
    return "⌗";
  }
  if (lower.startsWith("web_fetch") || lower.startsWith("exa_search")) {
    return "⇄";
  }
  if (lower.startsWith("toolbox")) {
    return "⬢";
  }
  if (lower.startsWith("subagent")) {
    return "◈";
  }
  return "⚙";
};

export const layerTitle = (layer: "lead" | HudLayer): string => {
  if (layer === "lead") {
    return "LEAD";
  }
  if (layer === "jev") {
    return "ROUTE";
  }
  if (layer === "astra") {
    return "SWARM";
  }
  return "ADVISOR";
};

export const buildTuiTheme = (noColor: boolean): Theme => {
  if (noColor) {
    return {
      ...defaultTheme,
      primary: { bold: true },
      success: { bold: true },
      destructive: { bold: true, underline: true },
      muted: { dim: true },
      highlight: { inverse: true },
      selected: { bold: true, underline: true },
      code: { bold: true },
      link: { underline: true },
      heading: { bold: true },
      border: { dim: true },
      match: { bold: true, underline: true },
    };
  }
  return {
    ...defaultTheme,
    primary: { fg: hex(PALETTE.neon), bold: true },
    success: { fg: hex(PALETTE.ok), bold: true },
    destructive: { fg: hex(PALETTE.err), bold: true },
    muted: { fg: hex(PALETTE.textMuted) },
    highlight: { bg: hex(PALETTE.raised), fg: hex(PALETTE.textPrimary), bold: true },
    selected: { fg: hex(PALETTE.neon), bold: true },
    code: { fg: hex(PALETTE.astra) },
    link: { fg: hex(PALETTE.neon), underline: true },
    heading: { fg: hex(PALETTE.textPrimary), bold: true },
    border: { fg: hex(PALETTE.border) },
    match: { bg: hex(PALETTE.neonDim), fg: hex(PALETTE.textPrimary), bold: true },
  };
};

export interface SurfaceInks {
  readonly noColor: boolean;
  readonly ground: number;
  readonly groundPrimary: number;
  readonly groundSecondary: number;
  readonly groundMuted: number;
  readonly groundFaint: number;
  readonly groundOk: number;
  readonly groundErr: number;
  readonly groundNeon: number;
  readonly groundJev: number;
  readonly groundAstra: number;
  readonly groundFable: number;

  readonly panel: number;
  readonly panelPrimary: number;
  readonly panelBold: number;
  readonly panelSecondary: number;
  readonly panelMuted: number;
  readonly panelFaint: number;
  readonly panelNeon: number;
  readonly panelNeonDim: number;
  readonly panelJev: number;
  readonly panelJevDim: number;
  readonly panelAstra: number;
  readonly panelAstraDim: number;
  readonly panelFable: number;
  readonly panelFableDim: number;
  readonly panelOk: number;
  readonly panelErr: number;

  readonly raised: number;
  readonly raisedBold: number;
  readonly raisedSecondary: number;
  readonly raisedMuted: number;
  readonly raisedNeon: number;
  readonly raisedOk: number;
  readonly raisedErr: number;

  readonly overlay: number;
  readonly overlayBold: number;
  readonly overlaySecondary: number;
  readonly overlayMuted: number;
  readonly overlayBorder: number;
}

const makeStyle = (frame: Frame, noColor: boolean, input: StyleInput): number => {
  if (!noColor) {
    return frame.styles.style(input);
  }
  const mono: StyleInput = {};
  if (input.bold) {
    mono.bold = true;
  }
  if (input.dim) {
    mono.dim = true;
  }
  if (input.underline) {
    mono.underline = true;
  }
  if (input.inverse) {
    mono.inverse = true;
  }
  return frame.styles.style(mono);
};

export const createInks = (frame: Frame, noColor: boolean): SurfaceInks => {
  const gBg = hex(PALETTE.ground);
  const pBg = hex(PALETTE.panel);
  const rBg = hex(PALETTE.raised);
  const oBg = hex(PALETTE.overlay);

  const s = (fg: number, bg: `#${string}`, bold = false, dim = false): number =>
    makeStyle(frame, noColor, { fg: hex(fg), bg, bold, dim: noColor && dim });

  return {
    noColor,
    ground: makeStyle(frame, noColor, { bg: gBg, fg: hex(PALETTE.textPrimary) }),
    groundPrimary: s(PALETTE.textPrimary, gBg, true),
    groundSecondary: s(PALETTE.textSecondary, gBg),
    groundMuted: s(PALETTE.textMuted, gBg, false, true),
    groundFaint: s(PALETTE.textFaint, gBg, false, true),
    groundOk: s(PALETTE.ok, gBg, true),
    groundErr: s(PALETTE.err, gBg, true),
    groundNeon: s(PALETTE.neon, gBg, true),
    groundJev: s(PALETTE.jev, gBg, true),
    groundAstra: s(PALETTE.astra, gBg, true),
    groundFable: s(PALETTE.fable, gBg, true),

    panel: makeStyle(frame, noColor, { bg: pBg, fg: hex(PALETTE.textPrimary) }),
    panelPrimary: s(PALETTE.textPrimary, pBg),
    panelBold: s(PALETTE.textPrimary, pBg, true),
    panelSecondary: s(PALETTE.textSecondary, pBg),
    panelMuted: s(PALETTE.textMuted, pBg, false, true),
    panelFaint: s(PALETTE.textFaint, pBg, false, true),
    panelNeon: s(PALETTE.neon, pBg, true),
    panelNeonDim: s(PALETTE.neonDim, pBg),
    panelJev: s(PALETTE.jev, pBg, true),
    panelJevDim: s(PALETTE.jevDim, pBg),
    panelAstra: s(PALETTE.astra, pBg, true),
    panelAstraDim: s(PALETTE.astraDim, pBg),
    panelFable: s(PALETTE.fable, pBg, true),
    panelFableDim: s(PALETTE.fableDim, pBg),
    panelOk: s(PALETTE.ok, pBg, true),
    panelErr: s(PALETTE.err, pBg, true),

    raised: makeStyle(frame, noColor, { bg: rBg, fg: hex(PALETTE.textPrimary) }),
    raisedBold: makeStyle(frame, noColor, { bg: rBg, fg: hex(PALETTE.textPrimary), bold: true, inverse: noColor }),
    raisedSecondary: s(PALETTE.textSecondary, rBg),
    raisedMuted: s(PALETTE.textMuted, rBg, false, true),
    raisedNeon: s(PALETTE.neon, rBg, true),
    raisedOk: s(PALETTE.ok, rBg, true),
    raisedErr: s(PALETTE.err, rBg, true),

    overlay: makeStyle(frame, noColor, { bg: oBg, fg: hex(PALETTE.textPrimary) }),
    overlayBold: s(PALETTE.textPrimary, oBg, true),
    overlaySecondary: s(PALETTE.textSecondary, oBg),
    overlayMuted: s(PALETTE.textMuted, oBg, false, true),
    overlayBorder: s(PALETTE.border, oBg),
  };
};

export const panelLayerInk = (
  inks: SurfaceInks,
  layer: "lead" | HudLayer,
  active: boolean,
): number => {
  if (layer === "lead") {
    return active ? inks.panelNeon : inks.panelNeonDim;
  }
  if (layer === "jev") {
    return active ? inks.panelJev : inks.panelJevDim;
  }
  if (layer === "astra") {
    return active ? inks.panelAstra : inks.panelAstraDim;
  }
  return active ? inks.panelFable : inks.panelFableDim;
};
