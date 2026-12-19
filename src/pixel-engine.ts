import { type Frame, type Rect, setCell } from "tui";
import { PALETTE } from "./theme.ts";

const UPPER_HALF = 0x2580;
const SMOOTH_BIT = 0x1000000;
const WHITE_MASK = 0xffffff;
const BAYER_4X4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];

/** Compact 5x7 uppercase/symbol pixel font so HUD labels stay crisp on ultra-fine grids. */
const PIXEL_FONT_5X7: Readonly<Record<string, ReadonlyArray<number>>> = {
  " ": [0, 0, 0, 0, 0, 0, 0],
  "0": [14, 17, 19, 21, 25, 17, 14],
  "1": [4, 12, 4, 4, 4, 4, 14],
  "2": [14, 17, 1, 2, 4, 8, 31],
  "3": [14, 17, 1, 6, 1, 17, 14],
  "4": [2, 6, 10, 18, 31, 2, 2],
  "5": [31, 16, 30, 1, 1, 17, 14],
  "6": [6, 8, 16, 30, 17, 17, 14],
  "7": [31, 1, 2, 4, 8, 8, 8],
  "8": [14, 17, 17, 14, 17, 17, 14],
  "9": [14, 17, 17, 15, 1, 2, 12],
  "A": [14, 17, 17, 31, 17, 17, 17],
  "B": [30, 17, 17, 30, 17, 17, 30],
  "C": [14, 17, 16, 16, 16, 17, 14],
  "D": [28, 18, 17, 17, 17, 18, 28],
  "E": [31, 16, 16, 30, 16, 16, 31],
  "F": [31, 16, 16, 30, 16, 16, 16],
  "G": [14, 17, 16, 23, 17, 17, 15],
  "H": [17, 17, 17, 31, 17, 17, 17],
  "I": [14, 4, 4, 4, 4, 4, 14],
  "J": [7, 2, 2, 2, 18, 18, 12],
  "K": [17, 18, 20, 24, 20, 18, 17],
  "L": [16, 16, 16, 16, 16, 16, 31],
  "M": [17, 27, 21, 21, 17, 17, 17],
  "N": [17, 25, 21, 19, 17, 17, 17],
  "O": [14, 17, 17, 17, 17, 17, 14],
  "P": [30, 17, 17, 30, 16, 16, 16],
  "Q": [14, 17, 17, 17, 21, 18, 13],
  "R": [30, 17, 17, 30, 20, 18, 17],
  "S": [15, 16, 16, 14, 1, 1, 30],
  "T": [31, 4, 4, 4, 4, 4, 4],
  "U": [17, 17, 17, 17, 17, 17, 14],
  "V": [17, 17, 17, 17, 17, 10, 4],
  "W": [17, 17, 17, 21, 21, 27, 17],
  "X": [17, 17, 10, 4, 10, 17, 17],
  "Y": [17, 17, 10, 4, 4, 4, 4],
  "Z": [31, 1, 2, 4, 8, 16, 31],
  ".": [0, 0, 0, 0, 0, 12, 12],
  ":": [0, 12, 12, 0, 12, 12, 0],
  "/": [1, 2, 2, 4, 8, 8, 16],
  "-": [0, 0, 0, 31, 0, 0, 0],
  "_": [0, 0, 0, 0, 0, 0, 31],
  "$": [4, 15, 20, 14, 5, 30, 4],
  "%": [25, 25, 2, 4, 8, 19, 19],
  "(": [2, 4, 8, 8, 8, 4, 2],
  ")": [8, 4, 2, 2, 2, 4, 8],
  "~": [0, 0, 10, 21, 0, 0, 0],
  ">": [16, 8, 4, 2, 4, 8, 16],
  "*": [0, 4, 21, 14, 21, 4, 0],
};

export const mixRgb = (from: number, to: number, share: number): number => {
  const s = share <= 0 ? 0 : share >= 1 ? 1 : share;
  const r0 = (from >> 16) & 255;
  const g0 = (from >> 8) & 255;
  const b0 = from & 255;
  const r1 = (to >> 16) & 255;
  const g1 = (to >> 8) & 255;
  const b1 = to & 255;
  return (
    (Math.round(r0 + (r1 - r0) * s) << 16) |
    (Math.round(g0 + (g1 - g0) * s) << 8) |
    Math.round(b0 + (b1 - b0) * s)
  );
};

const clampByte = (v: number): number => (v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v));

export interface PixelClip {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/**
 * Half-block (`▀`) pixel framebuffer with 4x4 Bayer dithering, additive HDR bloom buffer,
 * and 1/8th-cell anti-aliased edges.
 */
export class PixelSurface {
  private pixels = new Uint32Array(0);
  private bloomR = new Float32Array(0);
  private bloomG = new Float32Array(0);
  private bloomB = new Float32Array(0);
  private hasBloom = false;
  private across = 0;
  private down = 0;

  private readonly edgeX = new Int32Array(2048);
  private readonly edgeY = new Float32Array(2048);
  private readonly edgeColor = new Uint32Array(2048);
  private readonly edgeAbove = new Uint32Array(2048);
  private edgeCount = 0;

  readonly heights = new Float32Array(512);

  reset(columns: number, rows: number, fillHex: number): void {
    const nextDown = rows * 2;
    const total = Math.max(0, columns * nextDown);
    if (this.across !== columns || this.down !== nextDown) {
      this.across = columns;
      this.down = nextDown;
      this.pixels = new Uint32Array(total);
      this.bloomR = new Float32Array(total);
      this.bloomG = new Float32Array(total);
      this.bloomB = new Float32Array(total);
    } else if (this.hasBloom) {
      this.bloomR.fill(0);
      this.bloomG.fill(0);
      this.bloomB.fill(0);
    }
    this.hasBloom = false;
    this.pixels.fill(fillHex & WHITE_MASK);
    this.edgeCount = 0;
  }

  get width(): number {
    return this.across;
  }

  get height(): number {
    return this.down;
  }

  /** Plots an opaque pixel with the 4x4 Bayer dither bit set for smooth 3D gradients. */
  dotSmooth(x: number, y: number, color: number): void {
    const px = Math.floor(x);
    const py = Math.floor(y);
    if (px < 0 || py < 0 || px >= this.across || py >= this.down) {
      return;
    }
    this.pixels[py * this.across + px] = SMOOTH_BIT | (color & WHITE_MASK);
  }

  dot(x: number, y: number, color: number, alpha: number): void {
    const px = Math.floor(x);
    const py = Math.floor(y);
    if (px < 0 || py < 0 || px >= this.across || py >= this.down || alpha <= 0) {
      return;
    }
    const idx = py * this.across + px;
    if (alpha >= 1) {
      this.pixels[idx] = color & WHITE_MASK;
      return;
    }
    const current = (this.pixels[idx] ?? 0) & WHITE_MASK;
    this.pixels[idx] = SMOOTH_BIT | mixRgb(current, color, alpha);
  }

  /**
   * Additive HDR light splat: accumulates glowing light over the 3D scene with smooth
   * quadratic falloff and filmic hot-core rolloff during `flush()`.
   */
  splat(
    cx: number,
    cy: number,
    color: number,
    intensity: number,
    radius: number,
    clip?: PixelClip,
  ): void {
    if (intensity <= 0 || radius <= 0) {
      return;
    }
    this.hasBloom = true;
    const minX = clip ? clip.left : 0;
    const minY = clip ? clip.top : 0;
    const maxX = clip ? clip.right : this.across;
    const maxY = clip ? clip.bottom : this.down;

    const x0 = Math.max(minX, Math.floor(cx - radius));
    const x1 = Math.min(maxX - 1, Math.ceil(cx + radius));
    const y0 = Math.max(minY, Math.floor(cy - radius));
    const y1 = Math.min(maxY - 1, Math.ceil(cy + radius));

    const r = ((color >> 16) & 255) / 255;
    const g = ((color >> 8) & 255) / 255;
    const b = (color & 255) / 255;

    for (let py = y0; py <= y1; py += 1) {
      const dy = py + 0.5 - cy;
      const rowOff = py * this.across;
      for (let px = x0; px <= x1; px += 1) {
        const dx = px + 0.5 - cx;
        const dist = Math.hypot(dx, dy);
        if (dist >= radius) {
          continue;
        }
        const falloff = 1 - dist / radius;
        const w = intensity * falloff * falloff;
        const idx = rowOff + px;
        this.bloomR[idx] = (this.bloomR[idx] ?? 0) + r * w;
        this.bloomG[idx] = (this.bloomG[idx] ?? 0) + g * w;
        this.bloomB[idx] = (this.bloomB[idx] ?? 0) + b * w;
      }
    }
  }

  /** Measures pixel width of a string rendered with `pixelText`. */
  measurePixelText(value: string, scale = 1): number {
    return Math.max(0, value.length * 6 * scale - scale);
  }

  /** Renders crisp scaled 5x7 pixel typography directly into the pixel buffer (stays large on fine grids). */
  pixelText(x: number, y: number, value: string, color: number, scale = 1, alpha = 1): number {
    const up = value.toUpperCase();
    let cx = Math.round(x);
    const cy = Math.round(y);
    for (let i = 0; i < up.length; i += 1) {
      const ch = up[i] ?? " ";
      const glyph = PIXEL_FONT_5X7[ch] ?? PIXEL_FONT_5X7[" "]!;
      for (let row = 0; row < 7; row += 1) {
        const bits = glyph[row] ?? 0;
        if (bits === 0) {
          continue;
        }
        for (let col = 0; col < 5; col += 1) {
          if ((bits & (1 << (4 - col))) === 0) {
            continue;
          }
          for (let sy = 0; sy < scale; sy += 1) {
            for (let sx = 0; sx < scale; sx += 1) {
              this.dot(cx + col * scale + sx, cy + row * scale + sy, color, alpha);
            }
          }
        }
      }
      cx += 6 * scale;
    }
    return cx;
  }

  /**
   * Renders a crisp dark-backed spatial callout pill with an optional left accent bar
   * directly into the pixel buffer (stays readable over grids, bloom, and fine fonts).
   */
  pixelBadge(
    x: number,
    y: number,
    value: string,
    fgColor: number,
    accentColor?: number,
    scale = 1,
  ): { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number } {
    const textW = this.measurePixelText(value, scale);
    const textH = 7 * scale;
    const padX = 3 * scale;
    const padY = 2 * scale;
    const accentW = accentColor !== undefined ? 2 * scale : 0;
    const left = Math.max(1, Math.min(this.across - textW - padX * 2 - accentW - 2, Math.round(x)));
    const top = Math.max(1, Math.min(this.down - textH - padY * 2 - 2, Math.round(y)));
    const right = left + accentW + padX * 2 + textW;
    const bottom = top + padY * 2 + textH;

    for (let py = top; py < bottom; py += 1) {
      for (let px = left; px < right; px += 1) {
        this.dot(px, py, PALETTE.ground, 0.84);
      }
    }
    if (accentColor !== undefined) {
      this.block(left, top, left + accentW, bottom, accentColor);
    }
    this.pixelText(left + accentW + padX, top + padY, value, fgColor, scale);
    return { left, top, right, bottom };
  }

  /** Draws an anti-aliased glowing 1px line into the pixel buffer. */
  lineSmooth(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: number,
    alpha: number,
    clip?: PixelClip,
  ): void {
    const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 1.4));
    for (let i = 0; i <= steps; i += 1) {
      const t = i / steps;
      const px = x0 + (x1 - x0) * t;
      const py = y0 + (y1 - y0) * t;
      if (clip && (px < clip.left || px >= clip.right || py < clip.top || py >= clip.bottom)) {
        continue;
      }
      this.dot(px, py, color, alpha);
    }
  }

  block(left: number, top: number, right: number, bottom: number, color: number): void {
    const x0 = Math.max(0, Math.floor(left));
    const y0 = Math.max(0, Math.floor(top));
    const x1 = Math.min(this.across, Math.floor(right));
    const y1 = Math.min(this.down, Math.floor(bottom));
    const clean = color & WHITE_MASK;
    for (let y = y0; y < y1; y += 1) {
      const rowOffset = y * this.across;
      for (let x = x0; x < x1; x += 1) {
        this.pixels[rowOffset + x] = clean;
      }
    }
  }

  /** Draws a dark obsidian slab with 1-pixel chamfered corners and an optional left accent rail. */
  chamferPanel(
    rect: Rect,
    surfaceColor: number,
    options?: {
      readonly accentColor?: number;
      readonly accentActive?: boolean;
      readonly groundColor?: number;
    },
  ): void {
    if (rect.columns <= 0 || rect.rows <= 0) {
      return;
    }
    const ground = options?.groundColor ?? PALETTE.ground;
    const left = rect.x;
    const right = rect.x + rect.columns;
    const top = rect.y * 2;
    const bottom = (rect.y + rect.rows) * 2;

    this.block(left, top, right, bottom, surfaceColor);
    this.block(left, top, left + 1, top + 1, ground);
    this.block(right - 1, top, right, top + 1, ground);
    this.block(left, bottom - 1, left + 1, bottom, ground);
    this.block(right - 1, bottom - 1, right, bottom, ground);

    if (options?.accentColor !== undefined) {
      const railTop = top + 1;
      const railBottom = bottom - 1;
      const tone = options.accentActive
        ? options.accentColor
        : mixRgb(surfaceColor, options.accentColor, 0.32);
      this.block(left, railTop, left + 1, railBottom, tone);
    }
  }

  /** Soft radial light restricted to one active focal element per panel. */
  glow(
    cx: number,
    cy: number,
    radius: number,
    color: number,
    strength: number,
    clip: PixelClip,
  ): void {
    if (radius <= 0 || strength <= 0) {
      return;
    }
    const top = Math.max(clip.top, Math.floor(cy - radius));
    const bottom = Math.min(clip.bottom - 1, Math.ceil(cy + radius));
    const left = Math.max(clip.left, Math.floor(cx - radius));
    const right = Math.min(clip.right - 1, Math.ceil(cx + radius));
    for (let py = top; py <= bottom; py += 1) {
      for (let px = left; px <= right; px += 1) {
        const share = 1 - Math.hypot(px - cx, py + 0.5 - cy) / radius;
        if (share > 0) {
          this.dot(px, py, color, strength * share * share);
        }
      }
    }
  }

  /** Horizontal 1-pixel meter bar with gradient fill and optional inner segment + threshold ticks. */
  pixelBar(
    left: number,
    py: number,
    width: number,
    ratio: number,
    fillColor: number,
    options?: {
      readonly trackColor?: number;
      readonly innerRatio?: number;
      readonly innerColor?: number;
      readonly ticks?: ReadonlyArray<number>;
      readonly tickColor?: number;
    },
  ): void {
    if (width <= 0) {
      return;
    }
    const track = options?.trackColor ?? PALETTE.hairline;
    this.block(left, py, left + width, py + 1, track);
    const clamped = Math.max(0, Math.min(1, ratio));
    const filled = clamped * width;
    for (let x = 0; x < filled; x += 1) {
      const progress = filled > 0 ? (x + 1) / filled : 1;
      const tone = mixRgb(mixRgb(fillColor, PALETTE.panel, 0.5), fillColor, progress);
      this.dot(left + x, py, tone, Math.min(0.999, filled - x));
    }

    if (options?.innerRatio !== undefined && options.innerColor !== undefined && clamped > 0) {
      const innerSpan = Math.min(filled, Math.max(0, Math.min(1, options.innerRatio)) * filled);
      for (let x = 0; x < innerSpan; x += 1) {
        this.dot(left + x, py, options.innerColor, 0.45 * Math.min(1, innerSpan - x));
      }
    }

    if (options?.ticks) {
      const tickTone = options.tickColor ?? PALETTE.textMuted;
      for (const tick of options.ticks) {
        const tx = left + Math.round(Math.max(0, Math.min(1, tick)) * (width - 1));
        this.dot(tx, py, tickTone, 0.85);
      }
    }
  }

  /** Multi-segment proportional ribbon (e.g. 4-layer token/cost context distribution). */
  segmentedBar(
    left: number,
    py: number,
    width: number,
    segments: ReadonlyArray<{ readonly weight: number; readonly color: number }>,
  ): void {
    if (width <= 0) {
      return;
    }
    this.block(left, py, left + width, py + 1, PALETTE.hairline);
    const total = segments.reduce((sum, seg) => sum + Math.max(0, seg.weight), 0);
    if (total <= 0) {
      return;
    }
    let cursor = 0;
    for (const seg of segments) {
      if (seg.weight <= 0) {
        continue;
      }
      const share = (seg.weight / total) * width;
      const start = Math.round(cursor);
      cursor += share;
      const end = Math.min(width, Math.max(start + 1, Math.round(cursor)));
      if (end > start) {
        this.block(left + start, py, left + end, py + 1, seg.color);
      }
    }
  }

  /** Smooth filled area curve with glowing top edge stored for 1/8th-cell sub-pixel pass. */
  areaCurve(
    left: number,
    top: number,
    width: number,
    height: number,
    color: number,
    fillAlpha: number,
    fadeCols = 0,
  ): void {
    const bottom = top + height;
    const bright = mixRgb(color, WHITE_MASK, 0.35);
    for (let x = 0; x < width; x += 1) {
      const rawLine = this.heights[x] ?? bottom;
      const line = Math.max(top, Math.min(bottom - 0.25, rawLine));
      const share = fadeCols > 0 && x < fadeCols ? x / fadeCols : 1;
      const aboveIdx = Math.max(0, Math.min(this.down - 1, Math.floor(line))) * this.across + left + x;
      const above = (this.pixels[aboveIdx] ?? PALETTE.panel) & WHITE_MASK;

      for (let y = Math.floor(line); y < bottom; y += 1) {
        const under = y + 0.5 - line;
        if (under > 0) {
          const depth = under / Math.max(1, bottom - line);
          const alpha = fillAlpha * (1 - depth) ** 1.7 + 0.65 * Math.exp(-under / 1.3);
          this.dot(left + x, y, color, Math.min(0.95, alpha) * share);
        }
      }

      if (this.edgeCount < this.edgeX.length) {
        this.edgeX[this.edgeCount] = left + x;
        this.edgeY[this.edgeCount] = line;
        this.edgeColor[this.edgeCount] = mixRgb(above, bright, share);
        this.edgeAbove[this.edgeCount] = above;
        this.edgeCount += 1;
      }
    }
  }

  private sampleComposite(idx: number): { readonly rgb: number; readonly smooth: boolean } {
    const raw = this.pixels[idx] ?? PALETTE.ground;
    let rgbVal = raw & WHITE_MASK;
    let smooth = (raw & SMOOTH_BIT) !== 0;

    if (this.hasBloom) {
      const br = this.bloomR[idx] ?? 0;
      const bg = this.bloomG[idx] ?? 0;
      const bb = this.bloomB[idx] ?? 0;
      if (br > 0.004 || bg > 0.004 || bb > 0.004) {
        // Filmic soft shoulder so intense light stays jewel-toned instead of clipping to flat white
        const peak = Math.max(br, bg, bb);
        const soft = peak > 0.65 ? (0.65 + (peak - 0.65) / (1 + (peak - 0.65) * 1.4)) / peak : 1;
        const core = Math.max(0, peak - 1.15) * 0.45;
        const r = clampByte(((rgbVal >> 16) & 255) + (br * soft + core) * 255);
        const g = clampByte(((rgbVal >> 8) & 255) + (bg * soft + core) * 255);
        const b = clampByte((rgbVal & 255) + (bb * soft + core) * 255);
        rgbVal = (r << 16) | (g << 8) | b;
        smooth = true;
      }
    }
    return { rgb: rgbVal, smooth };
  }

  /** Returns the composited RGB color of the underlying solid surface at a terminal cell. */
  cellColor(col: number, row: number): number {
    if (col < 0 || row < 0 || col >= this.across || row * 2 + 1 >= this.down) {
      return PALETTE.ground;
    }
    const idx0 = row * 2 * this.across + col;
    const u = this.sampleComposite(idx0).rgb;
    const l = this.sampleComposite(idx0 + this.across).rgb;
    return mixRgb(u, l, 0.5);
  }

  /** Returns perceived luminance (0..1) of the underlying surface at a terminal cell. */
  cellLuma(col: number, row: number): number {
    if (col < 0 || row < 0 || col >= this.across || row * 2 + 1 >= this.down) {
      return 0;
    }
    const idx0 = row * 2 * this.across + col;
    const u = this.sampleComposite(idx0).rgb;
    const l = this.sampleComposite(idx0 + this.across).rgb;
    const lu = (((u >> 16) & 255) * 0.299 + ((u >> 8) & 255) * 0.587 + (u & 255) * 0.114) / 255;
    const ll = (((l >> 16) & 255) * 0.299 + ((l >> 8) & 255) * 0.587 + (l & 255) * 0.114) / 255;
    return Math.max(lu, ll);
  }

  /** Flushes the pixel + HDR bloom buffer into terminal cells using half-block (`▀`) + 4x4 Bayer dithering. */
  flush(frame: Frame, rect: Rect): void {
    const rowEnd = Math.min(frame.rect.rows, rect.y + rect.rows);
    const colEnd = Math.min(frame.rect.columns, rect.x + rect.columns);
    for (let row = Math.max(0, rect.y); row < rowEnd; row += 1) {
      const upperRowOffset = row * 2 * this.across;
      const lowerRowOffset = upperRowOffset + this.across;
      for (let col = Math.max(0, rect.x); col < colEnd; col += 1) {
        const u = this.sampleComposite(upperRowOffset + col);
        const l = this.sampleComposite(lowerRowOffset + col);
        if (!u.smooth && !l.smooth && u.rgb === l.rgb) {
          setCell(frame.cells, col, row, 0x20, frame.styles.rgb(u.rgb, u.rgb));
          continue;
        }
        const cell = ((row & 1) << 3) | (col & 3);
        const fgThresh = u.smooth ? ((BAYER_4X4[cell] ?? 0) + 0.5) / 16 : 0.5;
        const bgThresh = l.smooth ? ((BAYER_4X4[cell + 4] ?? 0) + 0.5) / 16 : 0.5;
        const style = frame.styles.rgb(u.rgb, l.rgb, fgThresh, bgThresh);
        setCell(frame.cells, col, row, UPPER_HALF, style);
      }
    }
  }

  /** Draws sub-cell 1/8th-block curve edges on top of the flushed pixel cells. */
  flushEdges(frame: Frame): void {
    for (let i = 0; i < this.edgeCount; i += 1) {
      const x = this.edgeX[i] ?? 0;
      const y = (this.edgeY[i] ?? 0) / 2;
      const cellRow = Math.floor(y);
      const filled = Math.round((1 - (y - cellRow)) * 8);
      const targetRow = filled > 0 ? cellRow : cellRow + 1;
      if (targetRow < 0 || targetRow >= frame.rect.rows || x < 0 || x >= frame.rect.columns) {
        continue;
      }
      const glyph = UPPER_HALF + (filled > 0 ? filled : 8);
      const style = frame.styles.rgb(this.edgeColor[i] ?? 0, this.edgeAbove[i] ?? PALETTE.panel);
      setCell(frame.cells, x, targetRow, glyph, style);
    }
  }

  /** Places a glyph on top of the pixel buffer while inheriting the pixel's true background. */
  mark(frame: Frame, x: number, row: number, glyphCode: number, fgHex: number): void {
    if (x < 0 || row < 0 || x >= this.across || row * 2 >= this.down) {
      return;
    }
    const under = (this.pixels[row * 2 * this.across + x] ?? PALETTE.panel) & WHITE_MASK;
    setCell(frame.cells, x, row, glyphCode, frame.styles.rgb(fgHex & WHITE_MASK, under));
  }
}
