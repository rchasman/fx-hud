import { basename } from "node:path";
import { setCell, type Frame, type Rect, text, truncate, widthOf } from "tui";
import { DEFAULT_ADVISOR_MODEL, cleanJevName, effortCount, formatDurationMs, formatTokens, formatUsd, inReturnWindow, shortModelName } from "./data.ts";
import { mixRgb, type PixelClip, type PixelSurface } from "./pixel-engine.ts";
import { areChangesRelevant, openPrsForHierarchy, prDisplayState, prLifecycleState } from "./pr-enrichment.ts";
import { layerColor, PALETTE, type SurfaceInks } from "./theme.ts";
import type { ActiveToolInfo, ComputedHud, HitRegion, PrItem, TraceItem, WorkerState } from "./types.ts";

const WHITE = 0xffffff;
const BRAILLE_BITS = [0x01, 0x08, 0x02, 0x10, 0x04, 0x20, 0x40, 0x80];

/**
 * 2x4 sub-pixel Braille overlay composited ON TOP of the solid-shaded half-block PixelSurface.
 * Each non-empty Braille cell inherits the exact shaded + bloom surface color behind it as `bg`,
 * giving 100% solid filled 3D volumes WITH 4x finer sub-pixel edges, rings, arcs, and flying birds.
 */
export class BrailleOverlay {
  private mask = new Uint8Array(0);
  private color = new Uint32Array(0);
  private prio = new Uint8Array(0);
  private cols = 0;
  private rows = 0;
  private ox = 0;
  private oy = 0;

  reset(rect: Rect): void {
    this.ox = rect.x;
    this.oy = rect.y;
    const total = Math.max(0, rect.columns * rect.rows);
    if (this.cols !== rect.columns || this.rows !== rect.rows) {
      this.cols = rect.columns;
      this.rows = rect.rows;
      this.mask = new Uint8Array(total);
      this.color = new Uint32Array(total);
      this.prio = new Uint8Array(total);
    } else {
      this.mask.fill(0);
      this.prio.fill(0);
    }
  }

  /** Plots a single 2x4 sub-pixel dot using PixelSurface coordinates (`px` in cols, `py` in half-rows). */
  dotFromPx(px: number, py: number, rgbHex: number, priority = 1): void {
    const bx = Math.floor((px - this.ox) * 2);
    const by = Math.floor((py - this.oy * 2) * 2);
    if (bx < 0 || by < 0 || bx >= this.cols * 2 || by >= this.rows * 4) {
      return;
    }
    const idx = (by >> 2) * this.cols + (bx >> 1);
    const bit = BRAILLE_BITS[((by & 3) << 1) | (bx & 1)] ?? 0;
    const previous = this.prio[idx] ?? 0;
    if (priority < 2 && previous > priority) return;
    if (previous < 2 && priority > previous) this.mask[idx] = 0;
    this.mask[idx] = (this.mask[idx] ?? 0) | bit;
    if (priority >= (this.prio[idx] ?? 0)) {
      this.prio[idx] = priority;
      this.color[idx] = rgbHex & 0xffffff;
    }
  }

  snapshotStructure(): (x: number, y: number) => boolean {
    const ox = this.ox;
    const oy = this.oy;
    const cols = this.cols;
    const rows = this.rows;
    const frozen = new Uint8Array(cols * rows);
    for (let i = 0; i < frozen.length; i += 1) {
      const priority = this.prio[i] ?? 0;
      if (priority >= 2 && priority <= 5) frozen[i] = 1;
    }
    return (x: number, y: number): boolean => {
      const col = x - ox;
      const row = y - oy;
      if (col < 0 || col >= cols || row < 0 || row >= rows) return false;
      return frozen[row * cols + col] === 1;
    };
  }

  occludePx(px: number, py: number): void {
    const col = Math.floor(px) - this.ox;
    const row = Math.floor(py / 2) - this.oy;
    if (col < 0 || row < 0 || col >= this.cols || row >= this.rows) {
      return;
    }
    const idx = row * this.cols + col;
    this.mask[idx] = (this.mask[idx] ?? 0) & (py % 2 === 0 ? 0xe4 : 0x1b);
    if (!this.mask[idx]) {
      this.prio[idx] = 0;
    }
  }

  /** Draws a razor-thin 1-sub-pixel line using PixelSurface coordinates (`px`, `py`). */
  lineFromPx(x0: number, y0: number, x1: number, y1: number, rgbHex: number, priority = 1, dashed = false): void {
    const steps = Math.max(1, Math.ceil(2 * Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0))));
    const stride = dashed ? 2 : 1;
    for (let i = 0; i <= steps; i += stride) {
      const t = i / steps;
      this.dotFromPx(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, rgbHex, priority);
    }
  }

  /** Composites non-empty 2x4 Braille cells cleanly onto `frame`, inheriting exact solid `bg` from `surface`. */
  flush(frame: Frame, surface: PixelSurface): void {
    for (let r = 0; r < this.rows; r += 1) {
      const rowOff = r * this.cols;
      const screenY = this.oy + r;
      if (screenY < 0 || screenY >= frame.rect.rows) {
        continue;
      }
      for (let c = 0; c < this.cols; c += 1) {
        const m = this.mask[rowOff + c] ?? 0;
        if (m === 0) {
          continue;
        }
        const screenX = this.ox + c;
        if (screenX < 0 || screenX >= frame.rect.columns) {
          continue;
        }
        const bgHex = surface.cellColor(screenX, screenY);
        const fgHex = this.color[rowOff + c] ?? WHITE;
        setCell(frame.cells, screenX, screenY, 0x2800 | m, frame.styles.rgb(fgHex, bgHex));
      }
    }
  }
}

interface FlyingDot {
  readonly channel: string;
  readonly from: readonly [number, number, number];
  readonly to: readonly [number, number, number];
  readonly arcHeight: number;
  readonly bankAmp: number;
  readonly bankPhase: number;
  readonly bornMs: number;
  readonly durationMs: number;
  readonly hue: number;
  readonly brightness: number;
}

interface FlockBird {
  readonly channel: string;
  readonly centerX: number;
  readonly centerY: number;
  readonly crownZ: number;
  readonly startRadius: number;
  readonly startZOffset: number;
  readonly startAngle: number;
  readonly turns: number;
  readonly direction: 1 | -1;
  readonly wavePhase: number;
  readonly bornMs: number;
  readonly durationMs: number;
  readonly hue: number;
}

export class IsoParticleSystem {
  private dots: Array<FlyingDot> = [];
  private birds: Array<FlockBird> = [];
  private readonly lastEmit = new Map<string, number>();
  private readonly popBorn = new Map<string, number>();
  private seq = 0;
  private lastCtxRatio = -1;
  private compactionWaveBornMs = -1e9;

  clear(): void {
    this.dots = [];
    this.birds = [];
    this.lastEmit.clear();
  }

  /** Detects sharp context compaction drops and launches an expanding emerald reset wave. */
  observeContextRatio(ctxRatio: number, timeMs: number, reducedMotion: boolean): number | null {
    if (!reducedMotion && this.lastCtxRatio >= 0.45 && ctxRatio < this.lastCtxRatio - 0.18) {
      this.compactionWaveBornMs = timeMs;
    }
    this.lastCtxRatio = ctxRatio;
    const elapsed = timeMs - this.compactionWaveBornMs;
    if (elapsed >= 0 && elapsed < 2_400) {
      return elapsed / 2_400;
    }
    return null;
  }

  hasActiveWave(timeMs: number): boolean {
    const elapsed = timeMs - this.compactionWaveBornMs;
    return elapsed >= 0 && elapsed < 2_400;
  }

  popScale(key: string, timeMs: number, reducedMotion: boolean): number {
    if (reducedMotion) {
      return 1;
    }
    let born = this.popBorn.get(key);
    if (born === undefined) {
      born = timeMs;
      this.popBorn.set(key, born);
    }
    const elapsedSec = Math.max(0, (timeMs - born) / 1000);
    if (elapsedSec >= 0.55) {
      return 1;
    }
    const s = 1 - Math.exp(-8.5 * elapsedSec) * Math.cos(11.5 * elapsedSec);
    return Math.max(0.08, Math.min(1.12, s));
  }

  get activeCount(): number {
    return this.dots.length + this.birds.length;
  }

  emitDot(
    channel: string,
    intervalMs: number,
    timeMs: number,
    from: readonly [number, number, number],
    to: readonly [number, number, number],
    arcHeight: number,
    durationMs: number,
    hue: number,
    brightness = 1,
  ): void {
    const prev = this.lastEmit.get(channel) ?? -1e9;
    if (timeMs - prev < intervalMs) {
      return;
    }
    this.lastEmit.set(channel, timeMs);
    this.seq += 1;
    this.dots.push({
      channel,
      from,
      to,
      arcHeight,
      bankAmp: 1.5 + (this.seq % 3) * 0.55,
      bankPhase: this.seq * 1.35,
      bornMs: timeMs,
      durationMs,
      hue,
      brightness,
    });
    if (this.dots.length > 72) {
      this.dots = this.dots.slice(-72);
    }
  }

  emitFlockBird(
    channel: string,
    intervalMs: number,
    timeMs: number,
    centerX: number,
    centerY: number,
    crownZ: number,
    orbitRadius: number,
    hue: number,
    speedMultiplier = 1,
  ): void {
    const prev = this.lastEmit.get(channel) ?? -1e9;
    if (timeMs - prev < intervalMs) {
      return;
    }
    this.lastEmit.set(channel, timeMs);
    this.seq += 1;
    const clusterAngle = timeMs / 1_400 + ((this.seq % 5) - 2) * 0.16;
    const jitterR = orbitRadius * (0.88 + ((this.seq * 29) % 32) / 100);
    const startZOffset = 3.2 + ((this.seq * 17) % 24) / 10;
    const clampedSpeed = Math.max(0.55, Math.min(2.2, speedMultiplier));
    this.birds.push({
      channel,
      centerX,
      centerY,
      crownZ,
      startRadius: jitterR,
      startZOffset,
      startAngle: clusterAngle,
      turns: 1.15 + (this.seq % 3) * 0.22,
      direction: 1,
      wavePhase: this.seq * 0.65,
      bornMs: timeMs,
      durationMs: Math.round((1_950 + (this.seq % 4) * 180) / clampedSpeed),
      hue,
    });
    if (this.birds.length > 56) {
      this.birds = this.birds.slice(-56);
    }
  }

  prune(timeMs: number): void {
    this.dots = this.dots.filter((d) => timeMs - d.bornMs <= d.durationMs * 1.22);
    this.birds = this.birds.filter(bird => timeMs - bird.bornMs <= bird.durationMs * 1.16);
  }

  get liveDots(): ReadonlyArray<FlyingDot> {
    return this.dots;
  }

  get liveBirds(): ReadonlyArray<FlockBird> {
    return this.birds;
  }
}

interface IsoCamera {
  readonly originX: number;
  readonly originY: number;
  readonly scale: number;
  readonly tilt: number;
  readonly pivotX: number;
  readonly pivotY: number;
  readonly yawRad: number;
  readonly clip: PixelClip;
  readonly overlay: BrailleOverlay;
}

const projectPx = (
  cam: IsoCamera,
  wx: number,
  wy: number,
  wz: number,
): { readonly px: number; readonly py: number } => {
  const cos = Math.cos(cam.yawRad);
  const sin = Math.sin(cam.yawRad);
  const dx = wx - cam.pivotX;
  const dy = wy - cam.pivotY;
  const rx = dx * cos - dy * sin;
  const ry = dx * sin + dy * cos;
  return {
    px: cam.originX + (rx - ry) * cam.scale,
    py: cam.originY + (rx + ry) * cam.tilt * cam.scale - wz * cam.scale,
  };
};

type Point = ReturnType<typeof projectPx>;

const depthOf = (cam: IsoCamera, wx: number, wy: number): number => {
  const cos = Math.cos(cam.yawRad);
  const sin = Math.sin(cam.yawRad);
  return (wx - cam.pivotX) * (cos + sin) + (wy - cam.pivotY) * (cos - sin);
};

const boxCorners = (cam: IsoCamera, wx: number, wy: number, side: number, baseZ: number, tall: number) => {
  const h = side * 0.25;
  const top = [
    projectPx(cam, wx - h, wy - h, baseZ + tall),
    projectPx(cam, wx + h, wy - h, baseZ + tall),
    projectPx(cam, wx + h, wy + h, baseZ + tall),
    projectPx(cam, wx - h, wy + h, baseZ + tall),
  ];
  const bot = top.map(({ px, py }) => ({ px, py: py + tall * cam.scale }));
  const front = top.reduce((best, p, i) => p.py > top[best]!.py ? i : best, 0);
  return { top, bot, front, left: (front + 1) % 4, right: (front + 3) % 4, back: (front + 2) % 4 };
};

const edge = (overlay: BrailleOverlay, a: Point, b: Point, ink: number, priority: number, dashed = false) =>
  overlay.lineFromPx(a.px, a.py, b.px, b.py, ink, priority, dashed);

const fillQuad = (clip: PixelClip, quad: readonly Point[], paint: (x: number, y: number, fraction: number) => void) => {
  const xs = quad.map(p => p.px);
  const start = Math.max(clip.left, Math.ceil(Math.min(...xs) - 0.5));
  const end = Math.min(clip.right - 1, Math.floor(Math.max(...xs) - 0.5));
  for (let x = start; x <= end; x += 1) {
    const sample = x + 0.5;
    let min = Infinity;
    let max = -Infinity;
    for (const [i, a] of quad.entries()) {
      const b = quad[(i + 1) % 4]!;
      if (a.px === b.px || sample < Math.min(a.px, b.px) || sample > Math.max(a.px, b.px)) continue;
      const y = a.py + (sample - a.px) * (b.py - a.py) / (b.px - a.px);
      min = Math.min(min, y);
      max = Math.max(max, y);
    }
    const from = Math.round(min);
    const to = Math.round(max);
    for (let y = Math.max(from, clip.top); y < Math.min(to, clip.bottom); y += 1) {
      paint(x, y, (y - from) / (to - from));
    }
  }
};

const drawSolidIsoBox = (
  surface: PixelSurface,
  cam: IsoCamera,
  wx: number,
  wy: number,
  side: number,
  baseZ: number,
  tall: number,
  topHex: number,
  leftHex: number,
  rightHex: number,
  lit = 0,
): void => {
  if (tall <= 0.18) {
    return;
  }
  const { top, bot, left, front, right } = boxCorners(cam, wx, wy, side, baseZ, tall);
  const paint = (x: number, y: number, color: number) => {
    surface.dot(x, y, color, 1);
    cam.overlay.occludePx(x, y);
  };
  fillQuad(cam.clip, top, (x, y, t) => paint(x, y, mixRgb(topHex, WHITE, (1 - t) * 0.12 + lit * 0.4)));
  for (const i of [left, right]) {
    const a = top[i]!;
    const b = top[front]!;
    // The projected edge slope gives the horizontal component of the rotated unit normal.
    const nx = (a.py - b.py) / (cam.tilt * Math.SQRT2 * side * 0.5 * cam.scale);
    const face = mixRgb(rightHex, leftHex, 0.5 + (i === left ? -nx : nx) * 0.5);
    fillQuad(cam.clip, [a, b, bot[front]!, bot[i]!], (x, y, t) => {
      paint(x, y, mixRgb(mixRgb(face, PALETTE.ground, t * 0.24), WHITE, lit * 0.24));
    });
  }
};

const drawSolidShadow = (
  surface: PixelSurface,
  cam: IsoCamera,
  wx: number,
  wy: number,
  side: number,
  baseZ: number,
  tall: number,
): void => {
  if (tall <= 0.4) {
    return;
  }
  const reach = Math.max(1, Math.round(tall * 0.48));
  for (let step = 1; step <= reach; step += 1) {
    const shadow = boxCorners(cam, wx + step, wy + step * 0.28, side, baseZ, 0);
    const fade = 0.16 * (1 - step / (reach + 2));
    fillQuad(cam.clip, shadow.top, (x, y) => surface.dot(x, y, 0, fade));
  }
};

const shadesOf = (
  hex: number,
  active: boolean,
): { readonly top: number; readonly left: number; readonly right: number } => {
  if (!active) {
    return {
      top: mixRgb(0x1b2434, hex, 0.14),
      left: mixRgb(0x111824, hex, 0.09),
      right: mixRgb(0x090d14, hex, 0.05),
    };
  }
  return {
    top: mixRgb(hex, WHITE, 0.28),
    left: mixRgb(hex, 0x05080f, 0.26),
    right: mixRgb(hex, 0x03050a, 0.62),
  };
};

const drawDiamondRing = (
  cam: IsoCamera,
  wx: number,
  wy: number,
  radius: number,
  wz: number,
  color: number,
  alpha: number,
  dashed: boolean,
  tick = 0,
): void => {
  const { px, py } = projectPx(cam, wx, wy, wz);
  const { top } = boxCorners(cam, wx, wy, radius * 2, wz, 0);
  const ink = mixRgb(PALETTE.ground, color, alpha);
  for (const [i, point] of top.entries()) {
    edge(cam.overlay, point, top[(i + 1) % 4]!, ink, 3, dashed);
    if (tick <= 0) continue;
    const dx = point.px - px;
    const dy = point.py - py;
    const offset = tick / Math.max(0.001, Math.hypot(dx, dy));
    cam.overlay.lineFromPx(point.px, point.py, point.px + dx * offset, point.py + dy * offset,
      mixRgb(ink, WHITE, 0.24 * alpha), 4);
  }
};

const outlineSolidBox = (
  overlay: BrailleOverlay,
  cam: IsoCamera,
  wx: number,
  wy: number,
  side: number,
  baseZ: number,
  tall: number,
  edgeHex: number,
  priority = 2,
  baseEdges = true,
): void => {
  if (tall <= 0.18) return;
  const { top, bot, left, front, right, back } = boxCorners(cam, wx, wy, side, baseZ, tall);
  for (const i of [left, right]) {
    const bevel = mixRgb(edgeHex, PALETTE.ground, i === left ? 0.22 : 0.48);
    edge(overlay, top[back]!, top[i]!, bevel, priority);
    edge(overlay, top[i]!, bot[i]!, bevel, priority);
    if (baseEdges) edge(overlay, bot[i]!, bot[front]!, bevel, priority);
    edge(overlay, top[i]!, top[front]!, i === left ? mixRgb(edgeHex, WHITE, 0.28) : edgeHex, priority + 1);
  }
  edge(overlay, top[front]!, bot[front]!, edgeHex, priority);
};

const drawSolidOctahedron = (
  surface: PixelSurface,
  overlay: BrailleOverlay,
  cam: IsoCamera,
  wx: number,
  wy: number,
  wz: number,
  radius: number,
  halfHeight: number,
  hue: number,
  active: boolean,
  lit = 0,
): void => {
  const top = projectPx(cam, wx, wy, wz + halfHeight);
  const bottom = projectPx(cam, wx, wy, wz - halfHeight);
  const belt = Array.from({ length: 4 }, (_, i) => {
    const angle = Math.PI / 4 + i * Math.PI / 2;
    return projectPx(cam, wx + radius * Math.cos(angle), wy + radius * Math.sin(angle), wz);
  });
  const violet = active ? hue : mixRgb(hue, 0x302051, 0.44);
  const glint = mixRgb(violet, WHITE, 0.52 + lit);
  const facet = (a: Point, b: Point, tip: Point, color: number, ridge: number) => {
    const area = (b.px - a.px) * (tip.py - a.py) - (b.py - a.py) * (tip.px - a.px);
    if (area <= 0) return;
    const shade = mixRgb(color, WHITE, lit);
    fillQuad(cam.clip, [a, b, tip, tip], (x, y) => {
      surface.dot(x, y, shade, 1);
      overlay.occludePx(x, y);
    });
    edge(overlay, a, tip, ridge, 4);
    edge(overlay, b, tip, ridge, 4);
    edge(overlay, a, b, violet, 3);
  };
  for (const [i, a] of belt.entries()) {
    const b = belt[(i + 1) % belt.length]!;
    const left = a.px + b.px < 2 * top.px;
    facet(a, b, top, left ? mixRgb(violet, WHITE, 0.62) : mixRgb(violet, 0x6014ff, 0.55), glint);
    facet(b, a, bottom, mixRgb(violet, 0x21064a, left ? 0.55 : 0.82), violet);
  }
  overlay.dotFromPx(top.px, top.py, active ? WHITE : glint, 5);
};

const drawTiltedGyroRing = (
  overlay: BrailleOverlay,
  cam: IsoCamera,
  wx: number,
  wy: number,
  wz: number,
  radius: number,
  tiltX: number,
  phaseRad: number,
  hue: number,
  alpha: number,
): void => {
  const cos = Math.cos(phaseRad);
  const sin = Math.sin(phaseRad);
  const ink = mixRgb(PALETTE.ground, hue, alpha);
  const point = (index: number) => {
    const angle = index * Math.PI / 24;
    const x = radius * Math.cos(angle);
    const y = radius * Math.sin(angle);
    const tiltedY = y * Math.cos(tiltX);
    return projectPx(cam, wx + x * cos - tiltedY * sin, wy + x * sin + tiltedY * cos, wz + y * Math.sin(tiltX));
  };
  let previous = point(0);
  for (let i = 1; i <= 48; i += 1) {
    const next = point(i);
    edge(overlay, previous, next, ink, 3);
    previous = next;
  }
};

const drawOctahedron = (
  cam: IsoCamera,
  wx: number,
  wy: number,
  wz: number,
  radius: number,
  spin: number,
  hue: number,
): void => {
  const { px, py } = projectPx(cam, wx, wy, wz);
  const height = radius * cam.scale;
  const belt = Array.from({ length: 4 }, (_, i) => {
    const angle = cam.yawRad + spin + (i * Math.PI) / 2;
    return {
      x: px + radius * cam.scale * Math.cos(angle),
      y: py + radius * cam.scale * cam.tilt * Math.sin(angle),
    };
  });
  for (const [i, a] of belt.entries()) {
    const b = belt[(i + 1) % 4]!;
    const edge = a.y < py ? mixRgb(hue, PALETTE.ground, 0.45) : hue;
    cam.overlay.lineFromPx(a.x, a.y, b.x, b.y, edge, 3);
    cam.overlay.lineFromPx(a.x, a.y, px, py - height, mixRgb(edge, WHITE, 0.28), 4);
    cam.overlay.lineFromPx(a.x, a.y, px, py + height, edge, 3);
  }
};

const drawGlowingArc = (
  cam: IsoCamera,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  arcHeight: number,
  color: number,
  active: boolean,
): void => {
  const a = projectPx(cam, ...from);
  const b = projectPx(cam, ...to);
  const lift = arcHeight * cam.scale;
  const steps = Math.ceil(2 * Math.max(1, Math.abs(b.px - a.px), Math.abs(b.py - a.py) + Math.PI * lift));
  for (let i = 0; i <= steps; i += 1) {
    if (!active && i % 6 >= 2) continue;
    const t = i / steps;
    const crest = Math.sin(t * Math.PI);
    const value = active ? 0.44 + 0.25 * crest + 0.2 * t : 0.72;
    const ink = mixRgb(PALETTE.ground, color, value);
    cam.overlay.dotFromPx(a.px + (b.px - a.px) * t, a.py + (b.py - a.py) * t - crest * lift, ink, 1);
  }
};

const drawParticleHead = (
  surface: PixelSurface,
  cam: IsoCamera,
  px: number,
  py: number,
  hue: number,
  brightness: number,
): void => {
  surface.splat(px, py, hue, Math.min(0.28, brightness * 0.2), 1.4, cam.clip);
  const neighbor = Math.floor(px * 2) % 2 === 0 ? px - 0.5 : px + 0.5;
  cam.overlay.dotFromPx(neighbor, py, hue, 5);
  cam.overlay.dotFromPx(px, py, WHITE, 6);
};

const drawGlowingPacket = (
  surface: PixelSurface,
  overlay: BrailleOverlay,
  cam: IsoCamera,
  from: readonly [number, number, number],
  to: readonly [number, number, number],
  arcHeight: number,
  progress: number,
  hue: number,
  brightness = 1,
  bankAmp = 0,
  bankPhase = 0,
): void => {
  const dx = to[0] - from[0];
  const dy = to[1] - from[1];
  const len = Math.max(0.01, Math.hypot(dx, dy));
  const perpX = -dy / len;
  const perpY = dx / len;

  for (let tail = 10; tail >= 0; tail -= 1) {
    const t = progress - tail * 0.014;
    if (t < 0 || t > 1) {
      continue;
    }
    const env = Math.sin(t * Math.PI);
    const bank = bankAmp * env * Math.sin(t * Math.PI * 2 + bankPhase);
    const wx = from[0] + dx * t + perpX * bank;
    const wy = from[1] + dy * t + perpY * bank;
    const wz = from[2] + (to[2] - from[2]) * t + env * arcHeight;
    const pt = projectPx(cam, wx, wy, wz);
    if (pt.px < cam.clip.left || pt.px >= cam.clip.right || pt.py < cam.clip.top || pt.py >= cam.clip.bottom) {
      continue;
    }
    if (tail === 0) {
      drawParticleHead(surface, cam, pt.px, pt.py, hue, brightness);
    } else {
      const share = (1 - tail / 11) ** 1.4;
      overlay.dotFromPx(pt.px, pt.py, mixRgb(PALETTE.ground, hue, share * brightness), 4);
    }
  }
};

const flockBirdPos = (bird: FlockBird, t: number, timeMs: number): readonly [number, number, number] => {
  const clamped = Math.max(0, Math.min(1, t));
  const radiusScale = (1 - clamped) ** 1.35;
  const r = bird.startRadius * radiusScale;
  const theta = bird.startAngle + bird.direction * clamped * bird.turns * Math.PI * 2;
  const wave = Math.sin(timeMs / 460 + bird.wavePhase + clamped * 4.2) * 1.15 * (1 - clamped);
  const wx = bird.centerX + Math.cos(theta) * r;
  const wy = bird.centerY + Math.sin(theta) * r;
  const lift = bird.startZOffset * (1 - clamped * clamped) + Math.sin(clamped * Math.PI) * 1.2;
  const wz = bird.crownZ + lift + wave;
  return [wx, wy, wz];
};

const drawFlockBird = (
  surface: PixelSurface,
  overlay: BrailleOverlay,
  cam: IsoCamera,
  bird: FlockBird,
  progress: number,
  timeMs: number,
): void => {
  for (let tail = 7; tail >= 0; tail -= 1) {
    const t = progress - tail * 0.016;
    if (t < 0 || t > 1) {
      continue;
    }
    const [wx, wy, wz] = flockBirdPos(bird, t, timeMs);
    const pt = projectPx(cam, wx, wy, wz);
    if (pt.px < cam.clip.left || pt.px >= cam.clip.right || pt.py < cam.clip.top || pt.py >= cam.clip.bottom) {
      continue;
    }
    const fadeIn = Math.min(1, t / 0.14);
    if (tail === 0) {
      drawParticleHead(surface, cam, pt.px, pt.py, bird.hue, fadeIn);
    } else {
      const share = (1 - tail / 8) ** 1.4 * fadeIn;
      overlay.dotFromPx(pt.px, pt.py, mixRgb(PALETTE.ground, bird.hue, share), 4);
    }
  }
};

interface WorkerAnchor {
  readonly worker: WorkerState;
  readonly cellX: number;
  readonly cellY: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly halfCols: number;
}

export interface IsoHoverTip {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly title: string;
  readonly line1: string;
  readonly line2: string;
  readonly line3: string;
  readonly accent: "pr" | "change" | "lead" | "jev" | "astra" | "fable";
}

interface FileNoduleAnchor {
  readonly path: string;
  readonly name: string;
  readonly cellX: number;
  readonly cellY: number;
  readonly touchedBy: string;
}

interface PrNoduleAnchor {
  readonly pr: PrItem;
  readonly cellX: number;
  readonly cellY: number;
}

const prDockLabel = (prs: readonly PrItem[]): string => {
  const outputs = prs.filter(pr => pr.kind === "output").length;
  const refs = prs.length - outputs;
  if (!refs) return outputs === 1 ? "1 PR" : `PRS ${outputs}`;
  if (!outputs) return refs === 1 ? "1 PR REF" : `PR REFS ${refs}`;
  return `PRS ${outputs} · ${refs} REF`;
};

const prHeight = (pr: PrItem) => {
  const output = pr.kind === "output";
  switch (prLifecycleState(pr)) {
    case "OPEN": return output ? 2.8 : 2;
    case "MERGED": return output ? 1.4 : 1.1;
    case "CLOSED": return output ? 1.7 : 1.3;
    case "UNKNOWN": return output ? 2.4 : 1.7;
  }
};

export const prHue = (pr: PrItem): number => {
  const state = prLifecycleState(pr);
  if (state === "MERGED") return PALETTE.fable;
  if (state === "CLOSED") return PALETTE.err;
  if (state === "OPEN") return PALETTE.ok;
  return 0x4e6782;
};

const prAccent = (prs: readonly PrItem[]) => {
  const states = prs.map(prLifecycleState);
  if (states.includes("OPEN")) return "ok";
  if (states.includes("MERGED")) return "fable";
  if (states.includes("CLOSED")) return "err";
  return "neon";
};

const prTipLines = (pr: PrItem): [string, string, string, string] => {
  const { metadata, owner, repo } = pr;
  const output = pr.kind === "output";
  const prefix = `PR #${pr.number} · `;
  if (!metadata) {
    const loading = pr.enrichStatus === "loading";
    return [
      prefix + (output ? "OUTPUT" : "REF"),
      loading ? `${owner}/${repo}` : pr.url,
      `${output ? "system output" : "referenced PR"} · ${pr.source}`,
      loading ? "loading gh metadata... · click to inspect" : `gh unavailable (${pr.enrichError || "offline"}) · click`,
    ];
  }
  const state = prDisplayState(pr);
  const ci = {
    pass: `CI ${metadata.ciPassed}/${metadata.ciTotal} pass`,
    fail: `CI ${metadata.ciFailed} fail`,
    pending: `CI ${metadata.ciPending} pending`,
    none: "CI none",
    unknown: "CI ?",
  }[metadata.ciStatus];
  const review = metadata.reviewDecision.toLowerCase().replace("changes_requested", "changes req").replace("review_required", "review req");
  return [
    `${prefix}${state}${output ? "" : " (REF)"}`,
    metadata.title,
    `${owner}/${repo} · ${metadata.headRefName || "?"} → ${metadata.baseRefName || "?"}`,
    [ci, review, output ? "output" : "ref"].filter(Boolean).join(" · "),
  ];
};

interface NoduleSlot<T> {
  readonly wx: number;
  readonly wy: number;
  readonly anchor: T;
}

// Keep the world geometry fixed. Separate cap markers only when terminal cells alias.
const capCell = (cap: Point, clip: PixelClip, placed: readonly NoduleSlot<FileNoduleAnchor | PrNoduleAnchor>[]) => {
  const x = Math.floor(cap.px);
  const y = Math.floor(cap.py / 2);
  for (let radius = 0; radius <= placed.length; radius += 1) {
    for (let dy = -Math.floor(radius / 2); dy <= Math.floor(radius / 2); dy += 1) {
      const dx = radius - 2 * Math.abs(dy);
      for (const cellX of [x - dx, x + dx]) {
        const cellY = y + dy;
        if (cellX < clip.left || cellX >= clip.right || cellY * 2 < clip.top || cellY * 2 >= clip.bottom) continue;
        if (!placed.some(s => s.anchor.cellX === cellX && s.anchor.cellY === cellY)) return { cellX, cellY };
      }
    }
  }
  return { cellX: x, cellY: y };
};

export const artifactTraces = (hud: ComputedHud, path: string) => {
  const name = basename(path);
  const matches: TraceItem[] = [];
  const visit = (traces: readonly TraceItem[]): void => {
    for (const trace of traces) {
      const target = "target" in trace.raw ? trace.raw.target : "";
      if (`${trace.title} ${trace.detail} ${target}`.includes(name)) matches.push(trace);
      if (trace.children) visit(trace.children);
    }
  };
  visit(hud.unifiedTraces);
  return matches.sort((a, b) => a.ts - b.ts);
};

const artifactSource = (hud: ComputedHud, path: string) => {
  const name = basename(path);
  const spans = artifactTraces(hud, path).slice(-8).reverse().map(t => `${t.layer.toUpperCase()} ${t.title.split(" ")[0]}`);
  const workers = hud.workers.filter(w => `${w.target ?? ""} ${w.summary ?? ""}`.includes(name)).map(w => `worker:${w.id}`);
  return [...new Set([...spans, ...workers])].join(" · ") || "system change";
};

export interface WorkerToolSatAnchor {
  readonly worker: WorkerState;
  readonly tool: ActiveToolInfo;
  readonly cellX: number;
  readonly cellY: number;
  readonly labelX: number;
  readonly labelY: number;
  readonly label: string;
  readonly detail: string;
}

export const shortToolName = (name: string) => truncate(name.replace(/_files?$/, ""), 7);

export const workerTools = (worker: WorkerState): readonly ActiveToolInfo[] => {
  if (worker.activeTools?.length) return worker.activeTools;
  if (!worker.tool) return [];
  return [{ id: worker.tool, name: worker.tool, target: worker.target ?? "", ts: worker.updatedAt }];
};

export interface IsoStageAnchors {
  readonly workerToolSats: ReadonlyArray<WorkerToolSatAnchor>;
  readonly hierarchicalChanges: boolean;
  readonly prNodules: ReadonlyArray<PrNoduleAnchor>;
  readonly prLabel?: { readonly cellX: number; readonly cellY: number };
  readonly fileNodules: ReadonlyArray<FileNoduleAnchor>;
  readonly lead: { readonly cellX: number; readonly cellY: number };
  readonly route: { readonly cellX: number; readonly cellY: number };
  readonly swarm: { readonly cellX: number; readonly cellY: number };
  readonly advisor: { readonly cellX: number; readonly cellY: number };
  readonly horizon80: { readonly cellX: number; readonly cellY: number } | null;
  readonly toolSats: ReadonlyArray<{
    readonly cellX: number;
    readonly cellY: number;
    readonly labelX: number;
    readonly labelY: number;
    readonly label: string;
    readonly detail: string;
  }>;
  readonly workers: ReadonlyArray<WorkerAnchor>;
  readonly hoverTip: IsoHoverTip | null;
  readonly structure?: (x: number, y: number) => boolean;
  readonly cellLuma?: (x: number, y: number) => number;
}

/** Places 1..6 parallel LEAD tools in a clean floating 3D arc around LEAD's upper-left sky. */
const toolOrbSlots = (count: number): ReadonlyArray<readonly [number, number, number]> => {
  return Array.from({ length: count }, (_, i): readonly [number, number, number] => {
    const t = count === 1 ? 0.5 : i / (count - 1);
    const u = -8 - (1 - t) * Math.max(13, (count - 1) * 4.5);
    return [u / 2, -u / 2, 9 + t * 4 + Math.sin(t * Math.PI) * 5];
  });
};

/** Draws a spinning 3D 2x4 Braille dodecahedron-style faceted orb with dual pentagonal rings + glowing core. */
const drawBrailleDodecahedron = (
  overlay: BrailleOverlay,
  cam: IsoCamera,
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  spinAngle: number,
  hue: number,
): void => {
  const centerPt = projectPx(cam, cx, cy, cz);

  const rBelt = radius * 0.92;
  const rCap = radius * 0.48;
  const zBelt = radius * 0.34;
  const zCap = radius * 0.96;

  const upperBelt: Array<{ readonly px: number; readonly py: number }> = [];
  const lowerBelt: Array<{ readonly px: number; readonly py: number }> = [];
  const upperCap: Array<{ readonly px: number; readonly py: number }> = [];
  const lowerCap: Array<{ readonly px: number; readonly py: number }> = [];

  for (let k = 0; k < 5; k += 1) {
    const aTop = spinAngle + (k / 5) * Math.PI * 2;
    const aBot = aTop + Math.PI / 5;
    upperCap.push(projectPx(cam, cx + Math.cos(aTop) * rCap, cy + Math.sin(aTop) * rCap, cz + zCap));
    upperBelt.push(projectPx(cam, cx + Math.cos(aTop) * rBelt, cy + Math.sin(aTop) * rBelt, cz + zBelt));
    lowerBelt.push(projectPx(cam, cx + Math.cos(aBot) * rBelt, cy + Math.sin(aBot) * rBelt, cz - zBelt));
    lowerCap.push(projectPx(cam, cx + Math.cos(aBot) * rCap, cy + Math.sin(aBot) * rCap, cz - zCap));
  }

  const bright = mixRgb(hue, WHITE, 0.58);
  const mid = hue;
  const dim = mixRgb(hue, PALETTE.ground, 0.3);

  for (let k = 0; k < 5; k += 1) {
    const nxt = (k + 1) % 5;
    const uc = upperCap[k]!;
    const ucn = upperCap[nxt]!;
    const ub = upperBelt[k]!;
    const lb = lowerBelt[k]!;
    const lbPrev = lowerBelt[(k + 4) % 5]!;
    const lc = lowerCap[k]!;
    const lcn = lowerCap[nxt]!;

    // Upper pentagonal cap + upper belt ribs
    overlay.lineFromPx(uc.px, uc.py, ucn.px, ucn.py, bright, 4);
    overlay.lineFromPx(uc.px, uc.py, ub.px, ub.py, bright, 4);
    // Zig-zag dodecahedral waist between upper & lower pentagons
    overlay.lineFromPx(ub.px, ub.py, lb.px, lb.py, mid, 4);
    overlay.lineFromPx(ub.px, ub.py, lbPrev.px, lbPrev.py, mid, 4);
    // Lower pentagonal cap + lower ribs
    overlay.lineFromPx(lb.px, lb.py, lc.px, lc.py, dim, 3);
    overlay.lineFromPx(lc.px, lc.py, lcn.px, lcn.py, dim, 3);
  }
  overlay.dotFromPx(centerPt.px, centerPt.py, WHITE, 5);
  overlay.dotFromPx(centerPt.px + 0.5, centerPt.py, bright, 5);
};

const swarmFanSlots = (hud: ComputedHud) => {
  const workers = hud.workers.slice(0, 9);
  const count = workers.length;
  const backCount = count > 4 ? Math.ceil(count / 2) : count;
  const pitch = 24 / Math.max(1, count - 1);
  const side = Math.min(3.6, pitch * 0.68);
  return workers.map((worker, i) => {
    const front = i >= backCount;
    const index = front ? 2 * (i - backCount) + 1 : i * (count > 4 ? 2 : 1);
    const u = count === 1 ? -11 : -22 + index * pitch;
    const v = (front ? 28 : 19) + 2 * Math.sin((Math.PI * (u + 22)) / 24);
    return { worker, wx: (u + v) / 2, wy: (v - u) / 2, side };
  });
};

interface StageExtent {
  readonly wx: number;
  readonly wy: number;
  readonly radius: number;
  readonly low: number;
  readonly high: number;
}

const drawBlueprint = (cam: IsoCamera, stages: readonly StageExtent[]): void => {
  const minX = 4 * Math.floor(Math.min(...stages.map(s => s.wx - s.radius / 2 - 1)) / 4);
  const minY = 4 * Math.floor(Math.min(...stages.map(s => s.wy - s.radius / 2 - 1)) / 4);
  const maxX = 4 * Math.ceil(Math.max(...stages.map(s => s.wx + s.radius / 2 + 1)) / 4);
  const maxY = 4 * Math.ceil(Math.max(...stages.map(s => s.wy + s.radius / 2 + 1)) / 4);
  const point = (x: number, y: number) => projectPx(cam, x, y, 0);
  const ink = (coord: number, min: number, max: number) => {
    if (coord === min || coord === max) return 0x364c67;
    return coord % 8 === 0 ? 0x263750 : 0x19273a;
  };
  for (let x = minX; x <= maxX; x += 4) {
    edge(cam.overlay, point(x, minY), point(x, maxY), ink(x, minX, maxX), 0);
  }
  for (let y = minY; y <= maxY; y += 4) {
    edge(cam.overlay, point(minX, y), point(maxX, y), ink(y, minY, maxY), 0);
    if (y % 8 || y === minY || y === maxY) continue;
    for (let x = minX + 4; x < maxX; x += 4) {
      if (x % 8) continue;
      const { px, py } = point(x, y);
      cam.overlay.lineFromPx(px - 0.5, py, px + 0.5, py, 0x405774, 0);
      cam.overlay.lineFromPx(px, py - 0.5, px, py + 0.5, 0x405774, 0);
    }
  }
};

const inferRouteLane = (hud: ComputedHud): "swarm" | "advisor" | "inline" | null => {
  const winner = hud.mcp.jevLastBars.find((b) => b.kind === "choice" && b.winner);
  const textSrc = `${winner?.label ?? ""} ${hud.mcp.jevLastSummary}`.toLowerCase();
  if (textSrc.includes("swarm")) {
    return "swarm";
  }
  if (textSrc.includes("advisor") || textSrc.includes("fable") || textSrc.includes("opus")) {
    return "advisor";
  }
  if (textSrc.includes("inline")) {
    return "inline";
  }
  return null;
};

const isPointerNearCell = (
  pointer: { readonly x: number; readonly y: number },
  cellX: number,
  cellY: number,
  halfCols: number,
  halfRows: number,
): boolean => {
  if (pointer.x < 0 || pointer.y < 0) {
    return false;
  }
  return Math.abs(pointer.x - cellX) <= halfCols && Math.abs(pointer.y - cellY) <= halfRows;
};

const nearestAnchor = <T extends { readonly cellX: number; readonly cellY: number }>(
  pointer: { readonly x: number; readonly y: number }, anchors: readonly T[],
): T | undefined => {
  const distance = (a: T) => Math.hypot(pointer.x - a.cellX, 2 * (pointer.y - a.cellY));
  return anchors.filter(a => isPointerNearCell(pointer, a.cellX, a.cellY, 2, 1))
    .toSorted((a, b) => distance(a) - distance(b))[0];
};

export const ADVISOR_HOME = { wx: 16, wy: -9.5, wz: 2.1 };

export const advisorLift = (approach: number) => Math.sin(approach * Math.PI) * 2.2;

const resolveAdvisorTarget = (hud: ComputedHud, workerSlots: ReturnType<typeof swarmFanSlots>) => {
  if (!hud.fableActive && !inReturnWindow(hud.mcp.fableDoneAt, hud.now)) {
    return { ...ADVISOR_HOME, engaged: false, targetWorkerSlot: null };
  }
  const slot = workerSlots.find(({ worker }) => worker.id === hud.fableTargetWorkerId);
  if (slot) {
    return { wx: slot.wx + 1.4, wy: slot.wy - 2.4, wz: 9.8, engaged: true, targetWorkerSlot: slot };
  }
  return { wx: 8.8, wy: -4.8, wz: 8.6, engaged: true, targetWorkerSlot: null };
};

export const resolveStageLayout = (hud: ComputedHud) => {
  const slots = swarmFanSlots(hud);
  return { slots, target: resolveAdvisorTarget(hud, slots) };
};

export const drawIsoHierarchyPixels = (
  surface: PixelSurface,
  overlay: BrailleOverlay,
  rect: Rect,
  hud: ComputedHud,
  ctxVal: number,
  _jevVals: ReadonlyArray<number>,
  timeMs: number,
  yawOffsetDeg: number,
  reducedMotion: boolean,
  pointer: { readonly x: number; readonly y: number },
  particleSystem: IsoParticleSystem,
  fullBleed = false,
  advisorApproach?: number,
  advisorTargetPos?: readonly [number, number, number],
  { slots, target } = resolveStageLayout(hud),
): IsoStageAnchors => {
  if (!fullBleed) {
    surface.chamferPanel(rect, PALETTE.panel, { groundColor: PALETTE.ground });
  } else {
    surface.block(rect.x, rect.y * 2, rect.x + rect.columns, (rect.y + rect.rows) * 2, PALETTE.ground);
  }

  const fineGrid = fullBleed && rect.columns >= 360;
  const leadActive = hud.neonPhase !== "idle";
  const routeHasData = hud.jevActive || hud.mcp.jevCalls > 0 || hud.mcp.jevLastBars.length > 0;
  const swarmHasData = hud.astraActive || hud.workers.length > 0;
  const advisorHasData = hud.fableActive || hud.mcp.fableCalls > 0;
  const routedLane = inferRouteLane(hud);
  const swarmSelected = routedLane === "swarm";
  const advisorSelected = routedLane === "advisor";

  const activeList =
    hud.neonActiveTools.length > 0
      ? hud.neonActiveTools.slice(0, 6)
      : [{ id: "single", name: hud.neonTool ?? "tool", target: hud.neonToolTarget ?? "", ts: hud.now }];
  const toolSatCount = hud.neonPhase === "tool" ? activeList.length : 0;
  const tools = toolOrbSlots(toolSatCount);
  const swarmBounds = (axis: "wx" | "wy") => {
    const min = Math.min(...slots.map(slot => slot[axis] - slot.side * 0.5));
    const max = Math.max(...slots.map(slot => slot[axis] + slot.side * 0.5));
    return { center: (min + max) / 2, span: max - min };
  };
  const swarmX = slots.length ? swarmBounds("wx") : { center: 5, span: 0 };
  const swarmY = slots.length ? swarmBounds("wy") : { center: 16, span: 0 };
  const swarmSide = 2 * Math.max(swarmX.span, swarmY.span);
  const footerRows = 2 + Number(slots.length > 0) + Number(slots.length > 3 && rect.rows >= 14);
  const topPadRows = fineGrid ? 10 : 2 + Number(rect.rows >= 14) + Number(rect.rows >= 16);
  const botPadRows = fineGrid ? 6 + 6 * Number(hud.prs.length > 0) : footerRows;
  const clip: PixelClip = {
    left: rect.x + (fullBleed ? 0 : 1),
    top: (rect.y + topPadRows) * 2,
    right: rect.x + rect.columns - (fullBleed ? 0 : 1),
    bottom: (rect.y + rect.rows - botPadRows) * 2,
  };
  const W = Math.max(1, clip.right - clip.left);
  const H = Math.max(2, clip.bottom - clip.top);
  overlay.reset({ x: clip.left, y: clip.top / 2, columns: W, rows: H / 2 });
  const leadTotalTall = 4.2 + Math.max(0.08, ctxVal) * 10.5;
  const approach = Math.max(0, Math.min(1, advisorApproach ?? Number(target.engaged)));
  const { wx: advHomeX, wy: advHomeY, wz: advHomeZ } = ADVISOR_HOME;
  const advFocus: readonly [number, number, number] = advisorTargetPos ?? [
    advHomeX + (target.wx - advHomeX) * approach,
    advHomeY + (target.wy - advHomeY) * approach,
    advHomeZ + (target.wz - advHomeZ) * approach + advisorLift(approach),
  ];
  const [advX, advY, advZ] = advFocus;
  const advCrown: readonly [number, number, number] = [advX, advY, advZ + 3.2];
  const advRadius = 1.45 + 1.1 * approach;
  const jevX = 12.5;
  const jevY = 6.5;
  const jevZ = 4.2;
  const yawRad = (yawOffsetDeg * Math.PI) / 180;
  const prs = hud.prs.slice(0, 6);
  const changePrs = hud.activeSessionPrs ?? hud.prs;
  const changesRelevant = areChangesRelevant(changePrs, hud.latestFileModifiedTs);
  const files = changesRelevant ? hud.modifiedFiles.slice(0, 12) : [];
  const openPrs = openPrsForHierarchy(changePrs).filter(pr => prs.some(slot => slot.key === pr.key));
  const hierarchicalChanges = openPrs.length > 0 && files.length > 0;
  const prDeckZ = hierarchicalChanges ? 3.4 : 0;
  const prTop = prDeckZ + 0.7;
  const dockX = prs.length ? 24.5 : 21.5;
  const dockY = prs.length ? 15.5 : 4.5;
  const prDockX = 25.5;
  const prDockY = 5.5;
  const prSide = prs.length > 2 ? 17 : 11;
  const dockSide = files.length > 4 ? 24 : 18;
  const stages: StageExtent[] = [
    { wx: 0, wy: 0, radius: 8, low: -4, high: 6 + leadTotalTall + 4 },
    ...slots.map(({ wx, wy }) => ({ wx, wy, radius: 2.5, low: -2, high: 13 })),
  ];
  if (swarmHasData && !slots.length) stages.push({ wx: 5, wy: 16, radius: 4, low: -1, high: 8 });
  if (routeHasData) stages.push({ wx: jevX, wy: jevY, radius: 5, low: -1, high: 8 });
  if (advisorHasData) stages.push({
    wx: advHomeX, wy: advHomeY, radius: 5.5, low: -2, high: 14.5,
  });
  if (files.length) stages.push({ wx: dockX, wy: dockY, radius: dockSide / 2, low: -dockSide * 0.24, high: 8 });
  if (prs.length) stages.push({ wx: prDockX, wy: prDockY, radius: prSide / 2, low: -prSide * 0.24 - 3, high: 8 });
  const pivotX = stages.reduce((sum, stage) => sum + stage.wx, 0) / stages.length;
  const pivotY = stages.reduce((sum, stage) => sum + stage.wy, 0) / stages.length;
  const unit: IsoCamera = { originX: 0, originY: 0, pivotX, pivotY, scale: 1, tilt: 0.48, yawRad, clip, overlay };
  const objects = [...stages, ...tools.map(([wx, wy, z]) => ({ wx, wy, radius: 3, low: z - 3, high: z + 3 }))];
  const extents = [-180, -150, -120, -90, -60, -30, 0, 30, 60, 90, 120, 150].flatMap(angle => {
    const sample = { ...unit, yawRad: angle * Math.PI / 180 };
    return objects.map(({ wx, wy, radius, low, high }) => {
      const { px, py } = projectPx(sample, wx, wy, 0);
      return { l: px - radius, r: px + radius, t: py - high, b: py - low };
    });
  });
  const left = Math.min(...extents.map(e => e.l));
  const right = Math.max(...extents.map(e => e.r));
  const top = Math.min(...extents.map(e => e.t));
  const bottom = Math.max(...extents.map(e => e.b));
  const scale = Math.min(W * 0.88 / Math.max(1, right - left), (H - 2) / Math.max(1, bottom - top));
  const cam: IsoCamera = {
    ...unit, scale,
    originX: clip.left + (W - (left + right) * scale) / 2,
    originY: clip.top + (H - (top + bottom) * scale) / 2,
  };
  const glowRadius = 2.4 * Math.max(0.75, scale * 0.35);

  const toScreenCell = (pt: {
    readonly px: number;
    readonly py: number;
  }): { readonly cellX: number; readonly cellY: number } => ({
    cellX: Math.round(pt.px),
    cellY: Math.round(pt.py / 2),
  });

  const leadCell = toScreenCell(projectPx(cam, 0, 0, 6.5 + leadTotalTall * 0.6));
  const routeCell = toScreenCell(projectPx(cam, jevX, jevY, jevZ + 1.2));
  const swarmCell = toScreenCell(projectPx(cam, swarmX.center, swarmY.center, 4));
  const advisorPoint = projectPx(cam, ...advFocus);
  const advisorCell = toScreenCell(advisorPoint);

  const columns = Math.min(4, files.length);
  const fileSlots = files.reduce<readonly NoduleSlot<FileNoduleAnchor>[]>((placed, path: string, i) => {
    const row = Math.floor(i / columns);
    const count = Math.min(columns, files.length - row * columns);
    const pitch = files.length === 4 ? 2.4 : 3;
    const wx = dockX + (i % columns - (count - 1) / 2) * pitch + (row % 2) * 0.65;
    const wy = dockY + (row - (Math.ceil(files.length / columns) - 1) / 2) * 3.6;
    const { cellX, cellY } = capCell(projectPx(cam, wx, wy, 1.9), clip, placed);
    const anchor: FileNoduleAnchor = { path, name: basename(path), cellX, cellY, touchedBy: artifactSource(hud, path) };
    return [...placed, { wx, wy, anchor }];
  }, []);
  const fileNodules = fileSlots.map(slot => slot.anchor);
  const dockFoot = (wx: number, wy: number, side: number, baseZ = 0) => {
    const { bot } = boxCorners(cam, wx, wy, side, baseZ, 0.7);
    return { px: projectPx(cam, wx, wy, baseZ).px, py: Math.max(...bot.map(p => p.py)) + 2 };
  };
  const deckBounds = (wx: number, wy: number, side: number, baseZ: number) => {
    const { top, bot } = boxCorners(cam, wx, wy, side, baseZ, 0.7);
    const left = Math.floor(Math.min(...top.map(p => p.px)));
    const right = Math.ceil(Math.max(...top.map(p => p.px)));
    const first = Math.floor(Math.min(...top.map(p => p.py)) / 2);
    const last = Math.floor(Math.max(...bot.map(p => p.py)) / 2);
    return (x: number, y: number) => x >= left && x < right && y >= first && y <= last;
  };
  const overFiles = files.length ? deckBounds(dockX, dockY, dockSide, 0) : undefined;
  const overPrs = prs.length ? deckBounds(prDockX, prDockY, prSide, prDeckZ) : undefined;
  const prFoot = prs.length ? dockFoot(prDockX, prDockY, prSide, prDeckZ) : undefined;
  const prColumns = Math.min(prs.length, 3);
  const prSlots = prs.reduce<readonly NoduleSlot<PrNoduleAnchor>[]>((placed, pr, i) => {
    const row = Math.floor(i / prColumns);
    const count = Math.min(prColumns, prs.length - row * prColumns);
    const stagger = prs.length > prColumns ? row - 0.5 : 0;
    const wx = prDockX + (i % prColumns - (count - 1) / 2) * 3 + stagger * 0.7;
    const wy = prDockY + stagger * 4.6;
    const cell = capCell(projectPx(cam, wx, wy, prTop + prHeight(pr)), clip, [...fileSlots, ...placed]);
    return [...placed, { wx, wy, anchor: { pr, ...cell } }];
  }, []);
  const prNodules = prSlots.map(slot => slot.anchor);
  const hoveredNodule = nearestAnchor(pointer, [...prNodules, ...fileNodules]);
  const hoveredPr = hoveredNodule && "pr" in hoveredNodule ? hoveredNodule : undefined;
  const hoveredFile = hoveredNodule && "path" in hoveredNodule ? hoveredNodule : undefined;
  const hoverLead = !hoveredNodule && isPointerNearCell(pointer, leadCell.cellX, leadCell.cellY, 6, 3);
  const hoverRoute =
    routeHasData && !hoveredNodule && !hoverLead && isPointerNearCell(pointer, routeCell.cellX, routeCell.cellY, 5, 2);
  const hoverAdvisor =
    advisorHasData &&
    !hoveredNodule &&
    !hoverLead &&
    !hoverRoute &&
    isPointerNearCell(pointer, advisorCell.cellX, advisorCell.cellY, 6, 3);

  drawBlueprint(cam, stages);

  const compactionProgress = particleSystem.observeContextRatio(ctxVal, timeMs, reducedMotion);

  // Low-intensity floor pools cast beneath active stages (LEAD shifts warm under high context pressure)
  const floorPool = (wx: number, wy: number, hue: number, strength: number, radius = 8) => {
    const p = projectPx(cam, wx, wy, 0);
    surface.splat(p.px, p.py, hue, strength, Math.min(24, radius * scale), clip);
  };
  const pressureShare = Math.max(0, Math.min(1, (ctxVal - 0.7) / 0.25));
  const leadPoolHue =
    pressureShare > 0
      ? mixRgb(PALETTE.neon, ctxVal >= 0.88 ? PALETTE.err : PALETTE.astra, pressureShare * 0.8)
      : PALETTE.neon;
  if (leadActive) floorPool(0, 0, leadPoolHue, 0.095);
  if (hud.jevActive) floorPool(jevX, jevY, PALETTE.jev, 0.08);
  if (hud.astraActive) floorPool(swarmX.center, swarmY.center, PALETTE.astra, 0.085, Math.max(8, swarmSide * 0.6));
  if (hud.fableActive) floorPool(advHomeX, advHomeY, PALETTE.fable, 0.085);
  if (openPrs.length) floorPool(prDockX, prDockY, PALETTE.ok, 0.08, prSide * 0.7);
  if (files.length) floorPool(dockX, dockY, PALETTE.ok, 0.075, dockSide * 0.7);

  const passes: Array<{ depth: number; paint: () => void }> = [];
  const queue = (wx: number, wy: number, paint: () => void) => {
    passes.push({ depth: depthOf(cam, wx, wy), paint });
  };
  const markCap = (cap: Point, { cellX, cellY }: FileNoduleAnchor | PrNoduleAnchor, thread: number, dot: number) => {
    const px = cellX + cap.px % 1;
    const py = cellY * 2 + cap.py % 2;
    if (Math.floor(cap.px) !== cellX || Math.floor(cap.py / 2) !== cellY) {
      overlay.lineFromPx(cap.px, cap.py, px, py, thread, 3);
    }
    overlay.dotFromPx(px, py, dot, 5);
    return { px, py };
  };
  const fileDeckDepth = Math.min(...fileSlots.map(slot => depthOf(cam, slot.wx, slot.wy)));
  if (fileSlots.length) {
    if (!hierarchicalChanges) drawGlowingArc(cam, [2, 2, 6], [dockX, dockY, 0.7], 1.5, 0x358875, false);
    if (swarmHasData) drawGlowingArc(cam, [swarmX.center, swarmY.center, 1], [dockX, dockY, 0.7], 1, 0x358875, false);
    // Paint the supporting deck before the farthest crystal, even at oblique angles.
    passes.push({ depth: fileDeckDepth, paint: () => {
      drawSolidShadow(surface, cam, dockX, dockY, dockSide, 0, 0.7);
      drawSolidIsoBox(surface, cam, dockX, dockY, dockSide, 0, 0.7, 0x102e2e, 0x0c2025, 0x08151b);
      outlineSolidBox(overlay, cam, dockX, dockY, dockSide, 0, 0.7, 0x32ac89);
    } });
    for (const { wx, wy, anchor } of fileSlots) {
      queue(wx, wy, () => {
        const hot = hoveredFile?.path === anchor.path;
        drawSolidIsoBox(surface, cam, wx, wy, 2.3, 0.7, 1.2, 0x63ebbb, 0x229b7a, 0x125949, hot ? 0.55 : 0);
        outlineSolidBox(overlay, cam, wx, wy, 2.3, 0.7, 1.2, hot ? WHITE : PALETTE.ok);
        if (hot) drawDiamondRing(cam, wx, wy, 1.85, 0.75, 0xcaffea, 1, false, 0.5);
        const { px, py } = markCap(projectPx(cam, wx, wy, 1.9), anchor, 0x3a917a, hot ? WHITE : 0xaaffda);
        surface.splat(px, py, PALETTE.ok, hot ? 0.35 : 0.18, 1.1, clip);
      });
    }
  }

  if (prSlots.length) {
    if (hierarchicalChanges || prs.some(pr => pr.kind === "output")) {
      drawGlowingArc(cam, routeHasData ? [jevX, jevY, jevZ] : [2, 2, 3], [prDockX, prDockY, prTop],
        1, hierarchicalChanges ? PALETTE.ok : 0x395674, hierarchicalChanges);
    }
    const deckDepth = Math.min(...prSlots.map(slot => depthOf(cam, slot.wx, slot.wy)));
    passes.push({ depth: deckDepth, paint: () => {
      drawSolidShadow(surface, cam, prDockX, prDockY, prSide, 0, 0.7);
      if (hierarchicalChanges) {
        drawSolidIsoBox(surface, cam, prDockX, prDockY, prSide, 0, prDeckZ, 0x1c3441, 0x102331, 0x091823);
        outlineSolidBox(overlay, cam, prDockX, prDockY, prSide, 0, prDeckZ, 0x246654);
      }
      drawSolidIsoBox(surface, cam, prDockX, prDockY, prSide, prDeckZ, 0.7, 0x192238, 0x101827, 0x090e18);
      outlineSolidBox(overlay, cam, prDockX, prDockY, prSide, prDeckZ, 0.7, hierarchicalChanges ? PALETTE.ok : 0x7395c6);
    } });
    if (hierarchicalChanges) {
      const openSlots = prSlots.filter(slot => openPrs.some(pr => pr.key === slot.anchor.pr.key));
      const openPrSlot = openSlots[0];
      if (openPrSlot && !reducedMotion && hud.anyActive) {
        particleSystem.emitDot("changes-to-pr", 620, timeMs, [dockX, dockY, 1.4],
          [openPrSlot.wx, openPrSlot.wy, prTop + 1.2], 2.4, 920, PALETTE.ok, 0.9);
      }
      // Paint the bridge above both decks, before the near caps.
      passes.push({ depth: Math.max(deckDepth, fileDeckDepth), paint: () => {
        for (const { wx, wy } of openSlots) {
          drawGlowingArc(cam, [wx, wy, prTop + 1.2], [dockX, dockY, 0.7], 2, PALETTE.ok, true);
        }
        for (const offset of [-1, 0, 1]) {
          const from = projectPx(cam, prDockX + offset, prDockY + prSide / 4, prTop);
          const to = projectPx(cam, dockX + offset, dockY - dockSide / 4, 0.7);
          edge(overlay, from, to, offset === 0 ? 0x1e6b54 : PALETTE.ok, 2);
        }
      } });
    }
    for (const { wx, wy, anchor } of prSlots) {
      queue(wx, wy, () => {
        const { pr } = anchor;
        const hot = hoveredPr === anchor;
        const hue = prHue(pr);
        const shades = shadesOf(hue, true);
        const tall = prHeight(pr);
        const reference = pr.kind === "reference";
        const side = reference ? 1.7 : 2.2;
        drawSolidIsoBox(surface, cam, wx, wy, side, prTop, tall, shades.top, shades.left, shades.right, hot ? 0.55 : 0);
        outlineSolidBox(overlay, cam, wx, wy, side, prTop, tall, hot ? WHITE : hue);
        const dashed = reference || !pr.metadata;
        drawDiamondRing(cam, wx, wy, side * 0.75, prTop + tall + 1, hue, dashed ? 0.72 : 1, dashed);
        if (hot) drawDiamondRing(cam, wx, wy, 2, prTop + 0.05, WHITE, 1, false, 0.5);
        const { px, py } = markCap(projectPx(cam, wx, wy, prTop + tall), anchor, hue, hot ? WHITE : shades.top);
        if (prLifecycleState(pr) === "CLOSED") {
          const arm = Math.max(0.75, Math.min(1.5, scale * side * 0.4));
          overlay.lineFromPx(px - arm, py - arm, px + arm, py + arm, PALETTE.err, 5);
          overlay.lineFromPx(px - arm, py + arm, px + arm, py - arm, PALETTE.err, 5);
        }
      });
    }
  }

  const { targetWorkerSlot } = target;
  const counselFrom: readonly [number, number, number] = targetWorkerSlot
    ? [targetWorkerSlot.wx, targetWorkerSlot.wy, 6.2] : [3, -1, 10.5];
  const returnTo: readonly [number, number, number] = targetWorkerSlot
    ? [targetWorkerSlot.wx, targetWorkerSlot.wy, 6.8] : [2, -3, 13.0];
  const packetAnchor = targetWorkerSlot ? advFocus : advCrown;
  const retColor = hud.returnBusActive ? PALETTE.ok : 0x1c3035;
  if (advisorHasData) {
    const routeHue = advisorSelected ? PALETTE.jev : 0x2a3950;
    const directAdvHue = hud.fableActive ? PALETTE.fable : routeHue;
    drawGlowingArc(
      cam,
      counselFrom,
      advFocus,
      3.2,
      directAdvHue,
      hud.fableActive || advisorSelected,
    );
    drawGlowingArc(
      cam,
      advFocus,
      returnTo,
      3.6,
      retColor,
      hud.returnBusActive,
    );
  }

  const leadSide = Math.min(8.6, 6.2 + Math.min(1, hud.neonTurn / 20) * 1.8);
  const cacheShare = Math.max(0, Math.min(0.8, (hud.neonCachePct / 100) * 0.7));
  const cacheTall = leadTotalTall * cacheShare;
  const activeTall = Math.max(1.4, leadTotalTall - cacheTall);
  const leadPulse =
    (leadActive && !reducedMotion ? 0.14 + 0.12 * Math.sin(timeMs / 240) : 0) + (hoverLead ? 0.3 : 0);
  const leadHue = ctxVal >= 0.92 ? PALETTE.err : PALETTE.neon;

  const showHorizon80 = ctxVal >= 0.6;
  const horizonZ = 6.0 + 4.2 + 0.8 * 10.5;
  const horizonHue = ctxVal >= 0.92 ? PALETTE.err : ctxVal >= 0.78 ? PALETTE.astra : 0x3b506e;
  const horizonSide = leadSide * 0.68;
  const horizonAnchor = showHorizon80
    ? toScreenCell(projectPx(cam, horizonSide * 0.55, -horizonSide * 0.55, horizonZ))
    : null;

  const motionOverlayPasses: Array<() => void> = [];
  queue(0, 0, () => {
    // LEAD command deck
    drawSolidShadow(surface, cam, 0, 0, 12.0, 0, 6.0);
    drawSolidIsoBox(surface, cam, 0, 0, 12.0, 0, 6.0, 0x1d2738, 0x131b28, 0x0c111b);
    outlineSolidBox(overlay, cam, 0, 0, 12, 0, 6, 0x547596);
    drawDiamondRing(cam, 0, 0, 4.8, 6, PALETTE.neon, 0.32, false);
    for (const x of [-2.75, 2.75]) {
      for (const y of [-2.75, 2.75]) {
        const foot = projectPx(cam, x, y, 6);
        const tip = projectPx(cam, x, y, 7.2);
        overlay.lineFromPx(foot.px, foot.py, tip.px, tip.py, PALETTE.neonDim, 3);
        overlay.dotFromPx(tip.px, tip.py, PALETTE.neon, 4);
      }
    }
    if (showHorizon80) {
      drawDiamondRing(cam, 0, 0, horizonSide, horizonZ, horizonHue, ctxVal >= 0.78 ? 0.85 : 0.55, true, 0.8);
    }
    drawSolidShadow(surface, cam, 0, 0, leadSide, 6.0, leadTotalTall);
    if (cacheTall >= 0.7) {
      const cacheShades = shadesOf(mixRgb(PALETTE.neon, PALETTE.ok, 0.65), leadActive || hoverLead);
      drawSolidIsoBox(
        surface,
        cam,
        0,
        0,
        leadSide,
        6.0,
        cacheTall,
        cacheShades.top,
        cacheShades.left,
        cacheShades.right,
        leadPulse * 0.35,
      );
      outlineSolidBox(overlay, cam, 0, 0, leadSide, 6, cacheTall, leadActive ? PALETTE.ok : PALETTE.okDim);
    }
    const leadShades = shadesOf(leadHue, leadActive || hoverLead);
    drawSolidIsoBox(
      surface,
      cam,
      0,
      0,
      leadSide * 0.92,
      6.0 + cacheTall,
      activeTall,
      leadShades.top,
      leadShades.left,
      leadShades.right,
      leadPulse,
    );
    outlineSolidBox(
      overlay,
      cam,
      0,
      0,
      leadSide * 0.92,
      6.0 + cacheTall,
      activeTall,
      leadActive ? mixRgb(leadHue, WHITE, 0.45) : 0x2c3c54,
      2,
    );

    const section = (z: number) => boxCorners(cam, 0, 0, leadSide * (z <= cacheTall ? 1 : 0.92), 6 + z, 0);
    const frontSeam = (z: number, hue: number, dashed: boolean): void => {
      const { top, left, right, front } = section(z);
      for (const i of [left, right]) edge(overlay, top[i]!, top[front]!, hue, dashed ? 2 : 4, dashed);
    };
    const strataCount = Math.min(7, Math.floor(hud.neonTurn / 3), Math.floor((leadTotalTall * scale) / 2));
    for (let i = 1; i <= strataCount; i += 1) {
      frontSeam((leadTotalTall * i) / (strataCount + 1), leadActive ? PALETTE.neonDim : 0x26354a, true);
    }
    if (cacheTall >= 0.7) frontSeam(cacheTall, mixRgb(PALETTE.ok, WHITE, 0.38), false);
    for (const fraction of [0.25, 0.5, 0.75]) {
      const z = leadTotalTall * fraction;
      const { top, left, front } = section(z);
      const a = top[left]!;
      const b = top[front]!;
      const t = fraction === 0.5 ? 0.45 : 0.25;
      overlay.lineFromPx(a.px, a.py, a.px + (b.px - a.px) * t, a.py + (b.py - a.py) * t,
        leadActive ? WHITE : 0x6d829b, 4);
    }
    if (leadActive) {
      const z = 6 + leadTotalTall + 2.25;
      const crown = projectPx(cam, 0, 0, z);
      motionOverlayPasses.push(() => {
        drawOctahedron(cam, 0, 0, z, 1.6, reducedMotion ? 0.35 : timeMs / 950, leadHue);
        overlay.dotFromPx(crown.px, crown.py, WHITE, 5);
        surface.splat(crown.px, crown.py, leadHue, 0.18, glowRadius, clip);
      });
    }
  });

  // Distinct 3D Phase Geometry on LEAD (parallel live 2x4 Braille dodecahedrons for every concurrent tool!)
  const toolSatAnchors: Array<{
    readonly cellX: number;
    readonly cellY: number;
    readonly labelX: number;
    readonly labelY: number;
    readonly label: string;
    readonly detail: string;
  }> = [];
  const toolSatWorlds: Array<{
    readonly id: string;
    readonly name: string;
    readonly detail: string;
    readonly pos: readonly [number, number, number];
  }> = [];
  if (hud.neonPhase === "tool") {
    const baseRadius = toolSatCount > 3 ? 1.38 : 1.92;
    for (let idx = 0; idx < activeList.length; idx += 1) {
      const toolEntry = activeList[idx];
      const slot = tools[idx];
      if (!toolEntry || !slot) {
        continue;
      }
      const satPop = Math.min(1, particleSystem.popScale(`lead:tool:${toolEntry.id}`, timeMs, reducedMotion));
      const satBob = reducedMotion ? 0 : Math.sin(timeMs / 260 + idx * 1.35) * 0.55;
      const cx = slot[0];
      const cy = slot[1];
      const restingZ = slot[2];
      const cz = restingZ + satBob;
      const spinA = reducedMotion ? 0.35 + idx * 0.6 : timeMs / (540 + idx * 70) + idx * 1.1;

      motionOverlayPasses.push(() => {
        drawBrailleDodecahedron(overlay, cam, cx, cy, cz, baseRadius * satPop, spinA, PALETTE.neon);
        drawGlowingArc(
          cam,
          [-2, 1, 6.0 + leadTotalTall * 0.72],
          [cx, cy, cz],
          1.8 + (idx % 2) * 0.7,
          PALETTE.neon,
          true,
        );
      });

      const labelShort = shortToolName(toolEntry.name);
      const detailShort = toolEntry.target ? truncate(toolEntry.target, 16) : "";
      const satLabelCell = toScreenCell(projectPx(cam, cx, cy, restingZ - baseRadius - 1.6));
      toolSatAnchors.push({
        ...toScreenCell(projectPx(cam, cx, cy, restingZ)),
        labelX: satLabelCell.cellX,
        labelY: satLabelCell.cellY,
        label: labelShort,
        detail: detailShort,
      });
      toolSatWorlds.push({ id: toolEntry.id, name: labelShort, detail: detailShort, pos: [cx, cy, cz] });
    }
  } else if (hud.neonPhase === "writing" && !reducedMotion) {
    motionOverlayPasses.push(() => {
      const crownBase = 6.0 + leadTotalTall + 1.0;
      for (let ringIdx = 0; ringIdx < 2; ringIdx += 1) {
        const p = (timeMs / 1_350 + ringIdx * 0.5) % 1;
        const ringSide = leadSide * (0.5 + p * 1.2);
        const ringCol = mixRgb(PALETTE.ok, PALETTE.neon, 0.35);
        drawDiamondRing(cam, 0, 0, ringSide, crownBase + p * 3.4, ringCol, (1 - p) * 0.9, false, (1 - p) * 0.35);
      }
    });
  }

  // 4. JEV Switch / Batch Scanner / Risk Beacon on LEAD's Outbound Rail (with 15s quiet cooldown!)
  const jevIsBatch = hud.mcp.jevMode === "batch";
  const jevRiskFlag = hud.mcp.jevHighRisk || hud.mcp.jevRiskProb >= 0.65;
  const jevWarm =
    hud.jevActive ||
    hud.astraActive ||
    hud.fableActive ||
    hoverRoute ||
    (hud.mcp.jevDoneAt > 0 && hud.now - hud.mcp.jevDoneAt < 15_000);
  const lanes = hud.mcp.jevLanes;
  const swarmBranchLit = lanes ? lanes.swarm > 0 : swarmSelected;
  const advisorBranchLit = lanes ? lanes.advisor > 0 : advisorSelected;
  const inlineBranchLit = lanes ? lanes.inline > 0 : routedLane === "inline";

  if (routeHasData) {
    queue(jevX, jevY, () => {
      const routePop = particleSystem.popScale("stage:route", timeMs, reducedMotion);
      const ringActive = hud.jevActive || hoverRoute;
      const baseHue = jevRiskFlag ? PALETTE.err : PALETTE.jev;
      const switchHue = !jevWarm ? 0x2e3e54 : ringActive ? mixRgb(baseHue, WHITE, 0.35) : baseHue;

      const jevPt = projectPx(cam, jevX, jevY, jevZ);

      // Inbound classification rail: LEAD -> JEV
      drawGlowingArc(cam, [2.5, 3.0, 7.5], [jevX, jevY, jevZ], 1.2, switchHue, jevWarm);

      if (jevIsBatch) {
        // Batch radar sweep
        const sweepR = 4.4 * routePop;
        drawDiamondRing(cam, jevX, jevY, sweepR, jevZ, switchHue, jevWarm ? 0.78 : 0.3, true, 0.5);
        if (jevWarm) {
          const sweepA = reducedMotion ? 0.7 : timeMs / 260;
          for (let ray = 0; ray < 2; ray += 1) {
            const ang = sweepA - ray * 0.22;
            const endPt = projectPx(
              cam,
              jevX + Math.cos(ang) * sweepR * 0.65,
              jevY + Math.sin(ang) * sweepR * 0.65,
              jevZ,
            );
            overlay.lineFromPx(
              jevPt.px,
              jevPt.py,
              endPt.px,
              endPt.py,
              ray === 0 ? mixRgb(PALETTE.jev, WHITE, 0.5) : mixRgb(PALETTE.jev, PALETTE.ground, ray * 0.24),
              ray === 0 ? 4 : 2,
            );
          }
        }
      }
      const gates = [
        { point: projectPx(cam, 5.5, 16.5, 3.8), routed: swarmBranchLit },
        { point: advisorPoint, routed: advisorBranchLit },
        { point: projectPx(cam, 3.5, 1.5, 9.8), routed: inlineBranchLit },
      ];
      for (const { point, routed } of gates) {
        const lit = jevWarm && routed;
        const hue = lit ? mixRgb(baseHue, WHITE, 0.3) : 0x304159;
        overlay.lineFromPx(jevPt.px, jevPt.py, point.px, point.py, hue, 1, !lit);
      }

      drawOctahedron(cam, jevX, jevY, jevZ, 2.65 * routePop, 0, switchHue);

      // Pulsing coral outer risk shield ring whenever high_risk tripped!
      if (jevRiskFlag && jevWarm) {
        const riskPulse = reducedMotion ? 1 : 1 + 0.14 * Math.sin(timeMs / 180);
        drawDiamondRing(cam, jevX, jevY, 3.7 * routePop * riskPulse, jevZ + 0.3, PALETTE.err, 0.92, false, 0.55);
      }

      const coreShades = shadesOf(baseHue, jevWarm);
      drawSolidIsoBox(
        surface,
        cam,
        jevX,
        jevY,
        (jevWarm ? 1.8 : 1.2) * routePop,
        jevZ - 0.5,
        (jevWarm ? 1.8 : 1.1) * routePop,
        coreShades.top,
        coreShades.left,
        coreShades.right,
        !jevWarm ? 0 : ringActive ? 0.3 : 0.12,
      );
      if (jevWarm) {
        surface.splat(jevPt.px, jevPt.py, baseHue, ringActive ? 0.22 : 0.14, glowRadius, clip);
      }
    });

  }

  // 5. TIER 3 LEFT: SWARM Fleet of Individual Fanned Sculptural 3D Agents (participating only)
  const workerAnchors: Array<WorkerAnchor> = [];
  const workerToolSats: WorkerToolSatAnchor[] = [];
  const workerLinks: Array<{
    readonly id: string;
    readonly crown: readonly [number, number, number];
    readonly orb: readonly [number, number, number];
  }> = [];
  let hoveredWorkerInfo: {
    readonly worker: WorkerState;
    readonly cellX: number;
    readonly cellY: number;
  } | null = null;

  if (swarmHasData) {
    if (slots.length) {
      const depth = Math.min(...slots.map(slot => depthOf(cam, slot.wx, slot.wy)));
      passes.push({ depth, paint: () => {
        drawSolidIsoBox(surface, cam, swarmX.center, swarmY.center, swarmSide, 0, 0.45, 0x18130d, 0x100c08, 0x090705);
        outlineSolidBox(overlay, cam, swarmX.center, swarmY.center, swarmSide, 0, 0.45,
          hud.astraActive ? 0x9c6724 : 0x6b471a);
      } });
    }
    let maxMetric = 0.25;
    for (const { worker: wk } of slots) {
      const m = wk.costUsd > 0 ? wk.costUsd : Math.max(0.2, (hud.now - wk.startedAt) / 15_000);
      if (m > maxMetric) {
        maxMetric = m;
      }
    }

    for (const [idx, slot] of slots.entries()) {
      const wk = slot.worker;
      const wkPop = particleSystem.popScale(`wk:${wk.swarmId}:${wk.id}`, timeMs, reducedMotion);
      const isLive = wk.status === "thinking" || wk.status === "tool";
      const isSubagent = wk.source === "subagent";
      const isIdleSubagent = isSubagent && !isLive;

      // Smooth retract during the final 1.2s before a finished disposable MCP swarm worker leaves the stage
      let retractScale = 1;
      if (!isSubagent && !isLive && !hud.astraActive && !reducedMotion) {
        const finishedAt = Math.max(wk.updatedAt, hud.mcp.astraDoneAt);
        const lingerMs = wk.status === "error" ? 60_000 : 12_000;
        const remainingMs = lingerMs - (hud.now - finishedAt);
        if (remainingMs < 1_200) {
          retractScale = Math.max(0.05, remainingMs / 1_200);
        }
      }

      const metric = wk.costUsd > 0 ? wk.costUsd : Math.max(0.2, (hud.now - wk.startedAt) / 15_000);
      const norm = Math.max(0.24, Math.min(1, metric / maxMetric));
      const breathOffset = isLive && !reducedMotion ? Math.sin(timeMs / 280 + idx) * 0.7 : 0;
      const baseHeight = isIdleSubagent ? 2.1 : 2.6 + norm * 6.5 + breathOffset;
      const totalTall = baseHeight * wkPop * retractScale;

      const stackBaseZ = isSubagent ? (isIdleSubagent ? 1.0 : 1.8) * wkPop : 0.9;
      const arcOrigin: readonly [number, number, number] = routeHasData ? [jevX, jevY, jevZ] : [1, 3, 7.0];
      const arcHue = isLive ? PALETTE.astra : wk.status === "done" ? 0x1e4038 : 0x263449;
      drawGlowingArc(cam, arcOrigin, [slot.wx, slot.wy, stackBaseZ + 0.9], 2.8 + (idx % 2) * 0.6, arcHue, isLive);

      const cellPt = toScreenCell(projectPx(cam, slot.wx, slot.wy, stackBaseZ + totalTall * 0.6));
      const labelPt = toScreenCell(dockFoot(slot.wx, slot.wy, slot.side * 1.5));
      const halfCols = Math.max(2, Math.round(slot.side * cam.scale * 0.6));
      const isHovered =
        !hoveredNodule &&
        !hoverLead &&
        !hoverRoute &&
        !hoverAdvisor &&
        isPointerNearCell(pointer, cellPt.cellX, cellPt.cellY, halfCols, 2);
      if (isHovered) {
        hoveredWorkerInfo = { worker: wk, cellX: cellPt.cellX, cellY: cellPt.cellY };
      }

      const statusHue = wk.status === "done" ? PALETTE.ok : wk.status === "error" ? PALETTE.err : PALETTE.astra;
      const activeLit = isIdleSubagent
        ? isHovered
        : isLive || wk.status === "error" || hud.astraActive || isHovered;
      const pulse =
        (isLive && !reducedMotion ? 0.16 + 0.14 * Math.sin(timeMs / 180 + idx * 1.1) : 0) + (isHovered ? 0.3 : 0);

      const inTok = wk.usage?.input_tokens ?? 0;
      const cacheTok = wk.usage?.cache_read_tokens ?? 0;
      const wkCacheFrac = inTok > 0 ? Math.min(0.55, (cacheTok / inTok) * 0.55) : 0.22;
      const baseTall = totalTall * wkCacheFrac;
      const topTall = Math.max(1.2, totalTall - baseTall);
      const height = baseTall + topTall;
      const wkTools = wk.status === "tool" ? workerTools(wk).slice(0, 3) : [];
      const crownZ = stackBaseZ + height;
      const crown: readonly [number, number, number] = [slot.wx, slot.wy, crownZ];
      const multiple = wkTools.length > 1;
      const orbR = multiple ? 0.72 : 0.92;
      for (const [tIdx, tool] of wkTools.entries()) {
        const spread = (tIdx - (wkTools.length - 1) / 2) * 1.35;
        const stagger = tIdx % 2 === 0 ? -0.45 : 0.45;
        const wx = slot.wx + spread;
        const wy = slot.wy + (multiple ? stagger : 0);
        const orb: readonly [number, number, number] = [wx, wy, Math.min(11.6, crownZ + 1.8)];
        const id = `${wk.swarmId}:${wk.id}:${tool.id}`;
        const satPop = Math.min(1, particleSystem.popScale(`wk:tool:${id}`, timeMs, reducedMotion));
        const spinA = reducedMotion ? 0.35 : timeMs / 520 + tIdx;
        motionOverlayPasses.push(() => {
          drawGlowingArc(cam, crown, orb, 0.45, PALETTE.astra, true);
          drawBrailleDodecahedron(overlay, cam, ...orb, orbR * satPop * retractScale, spinA, PALETTE.astra);
        });
        const cell = toScreenCell(projectPx(cam, ...orb));
        const label = toScreenCell(projectPx(cam, wx, wy, Math.min(11.6, stackBaseZ + baseHeight - breathOffset + 4)));
        workerToolSats.push({ worker: wk, tool, ...cell, labelX: label.cellX, labelY: label.cellY,
          label: shortToolName(tool.name), detail: tool.target });
        workerLinks.push({ id, crown, orb });
      }

      queue(slot.wx, slot.wy, () => {
        if (isSubagent) {
          drawDiamondRing(
            cam,
            slot.wx,
            slot.wy,
            slot.side * 0.8 * Math.min(1, wkPop),
            0.5,
            isLive ? PALETTE.astra : 0x3b4e68,
            isLive ? 0.85 : 0.5,
            false,
          );
        } else {
          drawSolidShadow(surface, cam, slot.wx, slot.wy, slot.side * 1.5, 0, 0.9 * wkPop);
          drawSolidIsoBox(
            surface,
            cam,
            slot.wx,
            slot.wy,
            slot.side * 1.5,
            0,
            0.9 * wkPop,
            0x1a2333,
            0x111824,
            0x0a0e17,
          );
          outlineSolidBox(overlay, cam, slot.wx, slot.wy, slot.side * 1.5, 0, 0.9 * wkPop, 0x56708c);
        }

        drawSolidShadow(surface, cam, slot.wx, slot.wy, slot.side, stackBaseZ, totalTall);
        if (baseTall >= 0.5) {
          const baseShades = shadesOf(mixRgb(0x283548, statusHue, 0.42), activeLit);
          drawSolidIsoBox(
            surface,
            cam,
            slot.wx,
            slot.wy,
            slot.side,
            stackBaseZ,
            baseTall,
            baseShades.top,
            baseShades.left,
            baseShades.right,
            pulse * 0.3,
          );
        }
        const topShades = shadesOf(statusHue, activeLit);
        drawSolidIsoBox(
          surface,
          cam,
          slot.wx,
          slot.wy,
          slot.side,
          stackBaseZ + baseTall,
          topTall,
          topShades.top,
          topShades.left,
          topShades.right,
          pulse,
        );
        const pillarHue = activeLit ? mixRgb(statusHue, WHITE, 0.28) : 0x677c97;
        outlineSolidBox(overlay, cam, slot.wx, slot.wy, slot.side, stackBaseZ, height, pillarHue);
        const notch = boxCorners(cam, slot.wx, slot.wy, slot.side, stackBaseZ + baseTall, 0);
        edge(overlay, notch.top[notch.left]!, notch.top[notch.front]!, PALETTE.ok, 4);
        if (!wkTools.length) {
          const beacon = projectPx(cam, slot.wx, slot.wy, stackBaseZ + height + 1.9);
          overlay.dotFromPx(beacon.px, beacon.py, statusHue, 5);
          if (isLive) overlay.dotFromPx(beacon.px, beacon.py - 0.5, WHITE, 5);
        }
      });

      workerAnchors.push({
        worker: wk,
        cellX: cellPt.cellX,
        cellY: cellPt.cellY,
        labelX: labelPt.cellX,
        labelY: labelPt.cellY,
        halfCols,
      });
    }
  }

  // 6. Advisor crystal and effort rings
  if (advisorHasData) {
    const ringScale = 0.55 + 0.45 * approach;
    queue(advHomeX, advHomeY, () => {
      const side = 5.6;
      const rim = hud.fableActive ? PALETTE.fable : 0x453969;
      drawDiamondRing(cam, advHomeX, advHomeY, 3.2, 0.05, PALETTE.fable, 0.22, true);
      drawSolidIsoBox(surface, cam, advHomeX, advHomeY, side, 0, 0.65, 0x1e1b30, 0x141224, 0x0c0b16);
      outlineSolidBox(overlay, cam, advHomeX, advHomeY, side, 0, 0.65, rim);
    });
    queue(advX, advY, () => {
      const halfHeight = 1.9 + 1.6 * approach;
      if (approach > 0.04) {
        const dish = projectPx(cam, advHomeX, advHomeY, 0.65);
        const tip = projectPx(cam, advX, advY, advZ - halfHeight);
        edge(overlay, dish, tip, 0x5a468c, 2, true);
        const eff = effortCount(hud.fableActive ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort);
        for (let i = 0; i < Math.min(4, eff); i += 1) {
          drawTiltedGyroRing(overlay, cam, ...advFocus, (3 + i * 0.75) * ringScale, 0, 0, PALETTE.fable, 0.85 - i * 0.12);
        }
      } else {
        drawDiamondRing(cam, advX, advY, 2.6, advZ, PALETTE.fableDim, 0.65, true);
      }
      drawSolidOctahedron(surface, overlay, cam, ...advFocus, advRadius, halfHeight,
        PALETTE.fable, hud.fableActive, hoverAdvisor ? 0.2 : 0);
    });
    if (hud.fableActive) {
      motionOverlayPasses.push(() => {
        const phase = reducedMotion ? 0 : timeMs / 900;
        drawTiltedGyroRing(overlay, cam, ...advFocus, 4.1 * ringScale, 0.95, phase, PALETTE.fable, 0.8);
        surface.splat(advisorPoint.px, advisorPoint.py, PALETTE.fable, 0.19, glowRadius, clip);
      });
    }
  }

  for (const pass of passes.toSorted((a, b) => a.depth - b.depth)) pass.paint();

  // Freeze static geometry & luminance before painting ephemeral motion so labels never jitter.
  const staticStructure = overlay.snapshotStructure();
  const lumaCols = rect.columns;
  const lumaRows = rect.rows;
  const lumaOx = rect.x;
  const lumaOy = rect.y;
  const staticLumaGrid = new Float32Array(lumaCols * lumaRows);
  for (let row = 0; row < lumaRows; row += 1) {
    for (let col = 0; col < lumaCols; col += 1) {
      staticLumaGrid[row * lumaCols + col] = surface.cellLuma(lumaOx + col, lumaOy + row);
    }
  }
  const staticCellLuma = (x: number, y: number): number => {
    const col = x - lumaOx;
    const row = y - lumaOy;
    if (col < 0 || col >= lumaCols || row < 0 || row >= lumaRows) return 0;
    return staticLumaGrid[row * lumaCols + col] ?? 0;
  };

  if (compactionProgress !== null) {
    const waveSide = 10 + compactionProgress * 44;
    const waveAlpha = (1 - compactionProgress) * 0.95;
    drawDiamondRing(cam, 0, 0, waveSide, 0.3, mixRgb(PALETTE.ok, PALETTE.neon, 0.35), waveAlpha, false);
  }
  for (const paintMotion of motionOverlayPasses) paintMotion();

  // 7. Inference flock trails and tool traffic
  if (reducedMotion) {
    particleSystem.clear();
  } else {
    const leadCrownZ = 6.0 + leadTotalTall;
    const tpsSpeed = hud.tokensPerSec !== null ? Math.max(0.55, Math.min(2.0, hud.tokensPerSec / 100)) : 1.0;
    const pressureSpeed = 1 + pressureShare * 0.45;
    const combinedSpeed = tpsSpeed * pressureSpeed;
    if (hud.neonPhase === "thinking" || hud.neonPhase === "writing") {
      const thinkingHue = pressureShare > 0.4
        ? mixRgb(leadHue, ctxVal >= 0.9 ? PALETTE.err : PALETTE.astra, pressureShare * 0.65)
        : leadHue;
      const leadFlockHue = hud.neonPhase === "writing" ? PALETTE.ok : thinkingHue;
      const leadInterval = Math.max(95, Math.round(230 / combinedSpeed));
      const leadOrbitR = leadSide * (1.18 - pressureShare * 0.25);
      particleSystem.emitFlockBird(
        "flock-lead-a",
        leadInterval,
        timeMs,
        0,
        0,
        leadCrownZ,
        leadOrbitR,
        leadFlockHue,
        combinedSpeed,
      );
    } else if (hud.neonPhase === "tool") {
      for (let i = 0; i < toolSatWorlds.length; i += 1) {
        const sat = toolSatWorlds[i];
        if (!sat) {
          continue;
        }
        particleSystem.emitDot(
          `lead-sat-out-${sat.id}`,
          340 + i * 70,
          timeMs,
          [-2, 1, leadCrownZ * 0.86],
          sat.pos,
          2.0,
          680,
          PALETTE.neon,
          1.0,
        );
        particleSystem.emitDot(
          `lead-sat-ret-${sat.id}`,
          440 + i * 90,
          timeMs,
          sat.pos,
          [-2, 1, leadCrownZ * 0.9],
          2.4,
          740,
          PALETTE.ok,
          0.95,
        );
      }
    }

    if (hud.jevActive) {
      particleSystem.emitFlockBird("flock-route", 220, timeMs, jevX, jevY, jevZ + 1.8, 3.6, PALETTE.jev);
      particleSystem.emitDot(
        "jev-in",
        360,
        timeMs,
        [2.5, 3.0, 7.5],
        [jevX, jevY, jevZ],
        1.2,
        520,
        PALETTE.jev,
        1.0,
      );
    }

    for (const { id, crown, orb } of workerLinks) {
      particleSystem.emitDot(`wk-sat-out-${id}`, 400, timeMs, crown, orb, 0.45, 540, PALETTE.astra);
      particleSystem.emitDot(`wk-sat-ret-${id}`, 520, timeMs, orb, crown, 0.6, 620, PALETTE.ok);
    }
    for (const [i, entry] of slots.entries()) {
      const isLive = entry.worker.status === "thinking" || entry.worker.status === "tool";
      if (!isLive) {
        continue;
      }
      if (entry.worker.status === "thinking") {
        particleSystem.emitFlockBird(
          `flock-wk-${entry.worker.id}`,
          320,
          timeMs,
          entry.wx,
          entry.wy,
          5.8,
          4.4,
          PALETTE.astra,
        );
      }
      particleSystem.emitDot(
        `wk-in-${entry.worker.id}`,
        420 + (i % 3) * 90,
        timeMs,
        [jevX, jevY, jevZ],
        [entry.wx, entry.wy, 2.4],
        3.2 + (i % 2) * 0.6,
        1_060,
        PALETTE.astra,
        1.0,
      );
    }

    if (hud.fableActive) {
      particleSystem.emitFlockBird(
        "flock-advisor",
        220,
        timeMs,
        ...advCrown,
        5.2,
        PALETTE.fable,
      );
      particleSystem.emitDot(
        "adv-direct",
        280,
        timeMs,
        counselFrom,
        packetAnchor,
        3.2,
        1_180,
        PALETTE.fable,
        1.0,
      );
    }

    if (hud.returnBusActive) {
      if (inReturnWindow(hud.mcp.astraDoneAt, hud.now)) {
        particleSystem.emitDot("ret-swarm", 340, timeMs, [0, 22, 2.4], [-4, 1, 8.2], 5.2, 1_060, PALETTE.ok, 1.0);
      }
      if (inReturnWindow(hud.mcp.fableDoneAt, hud.now)) {
        particleSystem.emitDot(
          "ret-advisor",
          340,
          timeMs,
          packetAnchor,
          returnTo,
          3.6,
          1_040,
          PALETTE.ok,
          1.0,
        );
      }
    }

    particleSystem.prune(timeMs);

    for (const bird of particleSystem.liveBirds) {
      const progress = (timeMs - bird.bornMs) / Math.max(1, bird.durationMs);
      if (progress >= 0) {
        const liveBird = bird.channel === "flock-advisor"
          ? { ...bird, centerX: advX, centerY: advY, crownZ: advCrown[2] }
          : bird;
        drawFlockBird(surface, overlay, cam, liveBird, progress, timeMs);
      }
    }

    for (const dot of particleSystem.liveDots) {
      const progress = (timeMs - dot.bornMs) / Math.max(1, dot.durationMs);
      if (progress >= 0) {
        drawGlowingPacket(
          surface,
          overlay,
          cam,
          dot.channel === "ret-advisor" ? packetAnchor : dot.from,
          dot.channel === "adv-direct" ? packetAnchor : dot.to,
          dot.arcHeight,
          progress,
          dot.hue,
          dot.brightness,
          dot.bankAmp,
          dot.bankPhase,
        );
      }
    }

    for (const p of hud.particles) {
      const progress = (hud.now - p.bornMs) / Math.max(1, p.durationMs);
      if (progress < 0 || progress > 1.2) {
        continue;
      }
      const hue = p.direction === "return" ? PALETTE.ok : layerColor(p.layer, true);
      if (p.layer === "astra") {
        if (p.direction === "out") {
          drawGlowingPacket(surface, overlay, cam, [1, 4, 7.2], [5, 20, 2.2], 3.6, progress, hue, 1.0, 1.2, 0);
        } else {
          drawGlowingPacket(surface, overlay, cam, [0, 22, 2.4], [-4, 1, 8.2], 5.2, progress, hue, 1.0, 1.0, 1);
        }
      } else if (p.layer === "fable") {
        if (p.direction === "out") {
          drawGlowingPacket(
            surface,
            overlay,
            cam,
            counselFrom,
            packetAnchor,
            3.2,
            progress,
            hue,
            1.0,
            1.2,
            0,
          );
        } else {
          drawGlowingPacket(
            surface,
            overlay,
            cam,
            packetAnchor,
            returnTo,
            3.6,
            progress,
            hue,
            1.0,
            1.0,
            2,
          );
        }
      }
    }
  }

  surface.segmentedBar(clip.left, (rect.y + rect.rows) * 2 - 1, W, [
    { weight: Math.max(1, hud.neonCtxTokens || hud.neonUsage.input_tokens || 1), color: PALETTE.neon },
    { weight: hud.mcp.jevInTokens, color: PALETTE.jev },
    { weight: hud.mcp.astraInTokens, color: PALETTE.astra },
    { weight: hud.mcp.fableInTokens, color: PALETTE.fable },
  ]);

  // 8. Rich 4-Line Hover Tooltip
  let hoverTip: IsoHoverTip | null = null;
  const placeTip = (
    cellX: number,
    cellY: number,
    title: string,
    line1: string,
    line2: string,
    line3: string,
    accent: IsoHoverTip["accent"],
  ): IsoHoverTip => {
    const tipW = Math.min(44, rect.columns - 4);
    const x = cellX + tipW + 3 < rect.x + rect.columns ? cellX + 2 : Math.max(rect.x + 2, cellX - tipW - 2);
    const y = Math.max(clip.top / 2, Math.min(rect.y + rect.rows - 6, cellY - 1));
    surface.block(x, y * 2, x + tipW, (y + 4) * 2, PALETTE.raised);
    return { x, y, width: tipW, title, line1, line2, line3, accent };
  };

  const hoveredWorkerSat = nearestAnchor(pointer, workerToolSats);
  const hoveredSat = nearestAnchor(pointer, toolSatAnchors);
  const tool = hoveredSat && activeList[toolSatAnchors.indexOf(hoveredSat)];
  if (hoveredPr) {
    hoverTip = placeTip(hoveredPr.cellX, hoveredPr.cellY, ...prTipLines(hoveredPr.pr), "pr");
  } else if (hoveredFile) {
    hoverTip = placeTip(hoveredFile.cellX, hoveredFile.cellY, `CHANGE · ${hoveredFile.name}`,
      `path ${hoveredFile.path}`, `by ${hoveredFile.touchedBy}${openPrs[0] ? ` · PR #${openPrs[0].number}` : ""}`,
      `artifact ${fileNodules.indexOf(hoveredFile) + 1}/${hud.modifiedFiles.length} · click to inspect`, "change");
  } else if (hoveredWorkerSat) {
    const { cellX, cellY, worker, tool, detail } = hoveredWorkerSat;
    hoverTip = placeTip(cellX, cellY, `${worker.id} · ${tool.name}`, `target ${detail || "-"}`,
      `${worker.source === "subagent" ? "subagent" : "swarm"} · ${worker.tier}`, "click to inspect worker", "astra");
  } else if (hoveredSat && tool) {
    hoverTip = placeTip(hoveredSat.cellX, hoveredSat.cellY, `TOOL · ${tool.name}`,
      `target ${tool.target || "-"}`, `phase LEAD active (${hud.neonElapsedSec}s)`,
      "click LEAD to inspect session", "lead");
  } else if (hoveredWorkerInfo) {
    const wk = hoveredWorkerInfo.worker;
    const wkIn = wk.usage?.input_tokens ?? 0;
    const wkFullPct = wkIn > 0 ? Math.min(100, Math.round((wkIn / 1_050_000) * 100)) : 0;
    const target = wk.tool ? `${wk.tool}${wk.target ? ` ${wk.target}` : ""}` : wk.summary || wk.status;
    hoverTip = placeTip(
      hoveredWorkerInfo.cellX,
      hoveredWorkerInfo.cellY,
      `${wk.id} · ${shortModelName(wk.model || "openai/gpt-6.3-astra")}`,
      `speed ${wk.tier} · ${wk.source === "subagent" ? "subagent" : "swarm"}`,
      wkIn > 0
        ? `ctx ${formatTokens(wkIn)}/1.05M (${wkFullPct}%)`
        : `status ${wk.status} · ${formatDurationMs(wk.durationMs)}`,
      `${formatUsd(wk.costUsd, wk.costEstimated)} · ${target}`,
      "astra",
    );
  } else if (hoverLead) {
    const speedTag = hud.neonFastMode ? "fast" : "standard";
    const tps = hud.tokensPerSec !== null ? `${hud.tokensPerSec} tok/s` : "-";
    const fullPct = Math.round(hud.neonCtxRatio * 100);
    hoverTip = placeTip(
      leadCell.cellX,
      leadCell.cellY,
      `LEAD · ${shortModelName(hud.neonModel)}`,
      `effort ${hud.neonEffort} · speed ${speedTag} (${tps})`,
      `ctx ${formatTokens(hud.neonCtxTokens)}/1M (${fullPct}%) · cache ${hud.neonCachePct}%`,
      `${formatUsd(hud.neonCost)}${hud.burnRatePerMin !== null ? ` · $${hud.burnRatePerMin.toFixed(2)}/m` : ""}`,
      "lead",
    );
  } else if (hoverRoute && routeHasData) {
    const decision = routedLane ? `→ ${routedLane}` : cleanJevName(hud.mcp.jevLastSummary);
    hoverTip = placeTip(
      routeCell.cellX,
      routeCell.cellY,
      `ROUTE · jev (meta-router)`,
      `speed ${formatDurationMs(hud.mcp.jevLastMs)} · system-1`,
      `decision ${decision}`,
      `calls ×${hud.mcp.jevCalls} · ${formatUsd(hud.jevCost)}`,
      "jev",
    );
  } else if (hoverAdvisor && advisorHasData) {
    const advCtxPct = Math.min(100, Math.round((hud.mcp.fableInTokens / 1_000_000) * 100));
    const eff = hud.fableActive ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort;
    hoverTip = placeTip(
      advisorCell.cellX,
      advisorCell.cellY,
      `ADVISOR · ${shortModelName(DEFAULT_ADVISOR_MODEL)}`,
      `effort ${eff} · speed standard (${formatDurationMs(hud.mcp.fableLastMs)})`,
      `ctx ${formatTokens(hud.mcp.fableInTokens)}/1M (${advCtxPct}%) · out ${formatTokens(hud.mcp.fableOutTokens)}`,
      `calls ×${hud.mcp.fableCalls} · ${formatUsd(hud.fableCost)}`,
      "fable",
    );
  }

  // 9. Crisp 3D spatial callout badges + corner telemetry on ultra-fine grids (FontSize <= 10)
  if (fineGrid) {
    const padX = 10;
    const topPx = 6;
    const botPx = (rect.y + rect.rows) * 2 - 12;
    const rightEdge = rect.x + rect.columns - padX;
    const ctxPct = Math.round(hud.neonCtxRatio * 100);

    const dockBadge = ({ px, py: y }: Point, label: string, hue: number) => {
      const width = surface.measurePixelText(label, 1) + 6;
      return { x: px - width / 2, y, width, label, hue };
    };
    const changes = fileNodules.length ? dockBadge(dockFoot(dockX, dockY, dockSide), `CHANGES ${hud.modifiedFiles.length}f`, PALETTE.ok) : null;
    const pulls = prFoot ? dockBadge(prFoot, prDockLabel(hud.prs), PALETTE[prAccent(hud.prs)]) : null;
    const sharedRow = changes && pulls && Math.abs(changes.y - pulls.y) < 13;
    if (changes) {
      const x = sharedRow ? Math.max(changes.x, pulls.x + pulls.width + 2) : changes.x;
      surface.pixelBadge(x, changes.y, changes.label, changes.hue);
    }
    if (pulls) surface.pixelBadge(pulls.x, pulls.y, pulls.label, pulls.hue);

    // Corner summary strip (quiet, non-competing)
    const leadTitle =
      hud.neonPhase === "tool"
        ? `LEAD  ${(hud.neonTool ?? "TOOL").replace(/_file$|_files$/, "")}`
        : `LEAD  ${hud.neonPhase}`;
    const leadSub = `${formatUsd(hud.neonCost)}  CTX ${formatTokens(hud.neonCtxTokens)}/1M (${ctxPct}%)  CACHE ${hud.neonCachePct}%`;
    surface.pixelText(padX, topPx, leadTitle, PALETTE.neon, 1);
    surface.pixelText(padX, topPx + 10, leadSub, PALETTE.textMuted, 1);

    if (routeHasData) {
      const topPct = hud.mcp.jevLastProb !== null ? ` ${Math.round(hud.mcp.jevLastProb * 100)}%` : "";
      const routeText = routedLane ? `JEV > ${routedLane}${topPct}` : `JEV x${hud.mcp.jevCalls}`;
      const rw = surface.measurePixelText(routeText, 1);
      surface.pixelText(rightEdge - rw, topPx, routeText, PALETTE.jev, 1);
    }

    if (swarmHasData) {
      const liveW = hud.astraThinkingCount + hud.astraToolCount;
      const swarmText = `SWARM  ${liveW}/${hud.workers.length} ACTIVE  ${formatUsd(hud.astraCost, hud.astraCostEstimated)}`;
      surface.pixelText(padX, botPx, swarmText, PALETTE.astra, 1);
    }

    if (advisorHasData) {
      const effTag = (hud.fableActive ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort).toUpperCase();
      const advText = `ADVISOR  ${effTag}  ${hud.fableElapsedSec}S  ${formatUsd(hud.fableCost)}`;
      const aw = surface.measurePixelText(advText, 1);
      surface.pixelText(rightEdge - aw, botPx, advText, PALETTE.fable, 1);
    }

    // Spatial callout badges anchored directly to each 3D element with thin leader lines!
    // 1) LEAD apex callout + 80% collar tag
    const leadTopPt = projectPx(cam, 0, 0, 6.0 + leadTotalTall);
    const leadBadge = surface.pixelBadge(
      leadTopPt.px + leadSide * cam.scale * 0.65 + 10,
      leadTopPt.py - 8,
      `LEAD ${ctxPct}% CTX`,
      PALETTE.textPrimary,
      PALETTE.neon,
      1,
    );
    overlay.lineFromPx(
      leadTopPt.px + leadSide * cam.scale * 0.45,
      leadTopPt.py,
      leadBadge.left,
      (leadBadge.top + leadBadge.bottom) * 0.5,
      PALETTE.neonDim,
      3,
    );

    if (showHorizon80) {
      const h80Pt = projectPx(cam, horizonSide * 0.55, -horizonSide * 0.55, horizonZ);
      surface.pixelBadge(h80Pt.px + 6, h80Pt.py - 5, "80% COMPACT", PALETTE.textMuted, undefined, 1);
    }

    // 2) Active parallel tool dodecahedron callouts + detail subtitle
    for (const sat of toolSatWorlds) {
      const satPt = projectPx(cam, sat.pos[0], sat.pos[1], sat.pos[2] - 2.4);
      const tName = sat.name.toUpperCase();
      const tw = surface.measurePixelText(tName, 1);
      const tb = surface.pixelBadge(
        satPt.px - Math.floor(tw / 2) - 2,
        satPt.py + 3,
        tName,
        PALETTE.neon,
        PALETTE.neon,
        1,
      );
      if (sat.detail.length > 0) {
        const subText = truncate(sat.detail, 14).toUpperCase();
        const subW = surface.measurePixelText(subText, 1);
        surface.pixelBadge(
          satPt.px - Math.floor(subW / 2) - 2,
          tb.bottom + 1,
          subText,
          PALETTE.textMuted,
          undefined,
          1,
        );
      }
    }

    // 3) JEV 3-way dispatch switch / batch scanner / risk beacon callout
    if (routeHasData && jevWarm) {
      const jevPt = projectPx(cam, jevX, jevY, jevZ + 1.4);
      const topPct = hud.mcp.jevLastProb !== null ? ` ${Math.round(hud.mcp.jevLastProb * 100)}%` : "";
      const riskBar = hud.mcp.jevLastBars.find((b) => b.kind === "noul");
      const jevLabel = jevIsBatch
        ? `JEV: SCAN ${hud.mcp.jevBatchOk}/${hud.mcp.jevBatchTotal || "?"}`
        : lanes && lanes.swarm + lanes.advisor + lanes.inline > 1
          ? `JEV: ${[lanes.swarm ? `${lanes.swarm} SW` : "", lanes.advisor ? `${lanes.advisor} ADV` : "", lanes.inline ? `${lanes.inline} IN` : ""].filter(Boolean).join(" ")}`
          : routedLane
            ? `JEV: TASK > ${routedLane.toUpperCase()}${topPct}`
            : `JEV TASK SWITCH`;
      const jbCol = jevRiskFlag ? PALETTE.err : PALETTE.jev;
      const jb = surface.pixelBadge(jevPt.px + 14, jevPt.py + 8, jevLabel, jbCol, jbCol, 1);
      overlay.lineFromPx(jevPt.px + 2, jevPt.py, jb.left, (jb.top + jb.bottom) * 0.5, jbCol, 4);
      if (jevRiskFlag) {
        const riskPct = Math.round(Math.max(hud.mcp.jevRiskProb, 0.65) * 100);
        surface.pixelBadge(jb.left, jb.bottom + 2, `RISK ! ${riskPct}%`, PALETTE.err, PALETTE.err, 1);
      } else if (riskBar) {
        const cleanRisk = riskBar.label
          .replace(/^worktree_/, "")
          .replace(/_/g, " ")
          .toUpperCase();
        const riskTxt = `GATE: ${truncate(cleanRisk, 10)} ${Math.round(riskBar.prob * 100)}%`;
        surface.pixelBadge(jb.left, jb.bottom + 2, riskTxt, PALETTE.textSecondary, undefined, 1);
      }
    }

    // 4) ADVISOR crystal callout
    if (advisorHasData) {
      const crystalRight = advisorPoint.px + advRadius * Math.SQRT2 * cam.scale;
      const effTag = (hud.fableActive ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort).toUpperCase();
      const ab = surface.pixelBadge(
        crystalRight + 6,
        advisorPoint.py - 4,
        `ADVISOR (${effTag})`,
        PALETTE.fable,
        PALETTE.fable,
        1,
      );
      overlay.lineFromPx(
        crystalRight,
        advisorPoint.py,
        ab.left,
        (ab.top + ab.bottom) * 0.5,
        PALETTE.fableDim,
        3,
      );
    }

    // 5) Individual SWARM agent tags tucked cleanly beside/below each base pad (avoiding bright adjacent crowns)
    for (const wa of workerAnchors) {
      const baseTag = `${truncate(wa.worker.id, 7)}${wa.worker.source === "subagent" ? " SUB" : ""}`;
      const tagStr = wa.worker.status === "tool" && wa.worker.tool
        ? `${baseTag} · ${shortToolName(wa.worker.tool)}` : baseTag;
      const tagW = surface.measurePixelText(tagStr, 1);
      let px = wa.labelX - Math.floor(tagW / 2);
      const py = wa.labelY * 2 + 2;
      // Nudge left if the right end of the badge sits over a bright neighboring pillar
      if (surface.cellLuma(Math.round(px + tagW + 2), Math.floor(py / 2)) > 0.22) {
        px -= Math.floor(tagW * 0.65);
      }
      const isLive = wa.worker.status === "thinking" || wa.worker.status === "tool";
      const statusHue = isLive ? PALETTE.astra : PALETTE.textSecondary;
      const tagCol = wa.worker.status === "error" ? PALETTE.err : statusHue;
      surface.pixelBadge(px, py, tagStr, tagCol, undefined, 1);
    }
  }

  return {
    lead: leadCell,
    route: routeCell,
    swarm: swarmCell,
    advisor: advisorCell,
    horizon80: horizonAnchor,
    toolSats: toolSatAnchors,
    workerToolSats,
    fileNodules,
    prNodules,
    hierarchicalChanges,
    prLabel: prFoot && toScreenCell(prFoot),
    workers: workerAnchors,
    hoverTip,
    structure: (x, y) => staticStructure(x, y) || Boolean(overFiles?.(x, y) || overPrs?.(x, y)),
    cellLuma: staticCellLuma,
  };
};

const renderStageTip = (frame: Frame, anchors: IsoStageAnchors, inks: SurfaceInks) => {
  const tip = anchors.hoverTip;
  if (tip) {
    const tipClip: Rect = { x: tip.x, y: tip.y, columns: tip.width, rows: 4 };
    for (let r = tip.y; r < tip.y + 4; r += 1) {
      for (let c = tip.x; c < tip.x + tip.width; c += 1) {
        setCell(frame.cells, c, r, 0x20, inks.raised);
      }
    }
    text(frame, tip.x + 1, tip.y, truncate(tip.title, tip.width - 2), tip.accent === "change" ? inks.raisedOk : inks.raisedBold, tipClip);
    text(frame, tip.x + 1, tip.y + 1, truncate(tip.line1, tip.width - 2), inks.raisedSecondary, tipClip);
    text(frame, tip.x + 1, tip.y + 2, truncate(tip.line2, tip.width - 2), inks.raisedSecondary, tipClip);
    text(frame, tip.x + 1, tip.y + 3, truncate(tip.line3, tip.width - 2), inks.raisedMuted, tipClip);
  }
};

export const renderIsoHierarchyOverlay = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  anchors: IsoStageAnchors,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  spin: string,
  onInspectLayer: (layer: "lead" | "jev" | "astra" | "fable") => void,
  onInspectWorker?: (worker: WorkerState) => void,
  fullBleed = false,
  surface?: PixelSurface,
  onInspectFile?: (filePath: string, touchedBy: string) => void,
  onInspectPr?: (pr: PrItem) => void,
): void => {
  const registerObjects = () => {
    const clippedHit = (cellX: number, cellY: number, onClick: () => void) => {
      const x = Math.max(rect.x, cellX - 2);
      const y = Math.max(rect.y, cellY - 1);
      const width = Math.min(rect.x + rect.columns, cellX + 3) - x;
      const height = Math.min(rect.y + rect.rows, cellY + 2) - y;
      return { x, y, width, height, onClick };
    };
    const visible = (hit: HitRegion) => hit.width > 0 && hit.height > 0;
    for (const sat of anchors.toolSats) {
      const hit = clippedHit(sat.cellX, sat.cellY, () => onInspectLayer("lead"));
      if (visible(hit)) hits.push(hit);
    }
    const nodules = [
      ...(onInspectWorker ? anchors.workerToolSats.map(s => ({ ...s, onClick: () => onInspectWorker(s.worker) })) : []),
      ...(onInspectPr ? anchors.prNodules.map(n => ({ ...n, onClick: () => onInspectPr(n.pr) })) : []),
      ...(onInspectFile ? anchors.fileNodules.map(n => ({ ...n, onClick: () => onInspectFile(n.path, n.touchedBy) })) : []),
    ];
    const regions = nodules.map(n => clippedHit(n.cellX, n.cellY, n.onClick));
    hits.push(...regions.filter(visible));
    // The app resolves the last matching rectangle. Give shared cells to the nearest cap.
    for (const [i, region] of regions.entries()) {
      for (let x = region.x; x < region.x + region.width; x += 1) {
        for (let y = region.y; y < region.y + region.height; y += 1) {
          if (!regions.some((r, j) => j > i && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height)) continue;
          const nearest = nearestAnchor({ x, y }, nodules);
          if (nearest === nodules[i]) hits.push({ x, y, width: 1, height: 1, onClick: region.onClick });
        }
      }
    }
  };
  // On ultra-fine showcase grids, corner telemetry is rendered in crisp 2x pixel typography above
  if (fullBleed && rect.columns >= 360) {
    registerObjects();
    renderStageTip(frame, anchors, inks);
    return;
  }
  const left = rect.x + 2;
  const right = rect.x + rect.columns - 2;
  const topY = rect.rows >= 16 ? rect.y + 1 : rect.y;
  const botY = rect.y + rect.rows - 2;

  const baseInk = fullBleed ? inks.groundSecondary : inks.panelSecondary;
  const mutedInk = fullBleed ? inks.groundMuted : inks.panelMuted;
  const faintInk = fullBleed ? inks.groundFaint : inks.panelFaint;
  const boldInk = fullBleed ? inks.groundPrimary : inks.panelBold;
  const leadInk = fullBleed ? inks.groundNeon : inks.panelNeon;
  const jevInk = fullBleed ? inks.groundJev : inks.panelJev;
  const astraInk = fullBleed ? inks.groundAstra : inks.panelAstra;
  const fableInk = fullBleed ? inks.groundFable : inks.panelFable;
  const okInk = fullBleed ? inks.groundOk : inks.panelOk;
  const errInk = fullBleed ? inks.groundErr : inks.panelErr;

  const leadActive = hud.neonPhase !== "idle";
  let leadPhaseText = "○ idle";
  if (hud.neonPhase === "thinking") {
    leadPhaseText = `${spin} thinking ${hud.neonElapsedSec}s`;
  } else if (hud.neonPhase === "tool") {
    const toolDesc = hud.neonToolTarget
      ? `${hud.neonTool ?? "tool"}: ${hud.neonToolTarget}`
      : (hud.neonTool ?? "tool");
    leadPhaseText = `${spin} ${toolDesc} ${hud.neonElapsedSec}s`;
  } else if (hud.neonPhase === "writing") {
    leadPhaseText = `${spin} writing ${hud.neonElapsedSec}s`;
  }
  const lx = text(frame, left, topY, "◆ LEAD", leadActive ? leadInk : mutedInk, rect);
  let phaseRight = right;
  const routeHasData = hud.jevActive || hud.mcp.jevCalls > 0 || hud.mcp.jevLastBars.length > 0;
  const swarmHasData = hud.astraActive || hud.workers.length > 0;
  const advisorHasData = hud.fableActive || hud.mcp.fableCalls > 0;

  let routeSub = "";
  if (routeHasData && rect.rows >= 3 && hud.mcp.jevLastBars.length > 0) {
    const riskBar = hud.mcp.jevLastBars.find((b) => b.kind === "noul" && b.prob >= 0.5);
    routeSub = riskBar
      ? `${truncate(riskBar.label, 14)} ${Math.round(riskBar.prob * 100)}%`
      : `${formatDurationMs(hud.mcp.jevLastMs)} · ${formatUsd(hud.jevCost)}`;
  }

  if (rect.rows >= 3) {
    const ctxPct = Math.round(hud.neonCtxRatio * 100);
    const statLine = `${formatUsd(hud.neonCost)} · ctx ${formatTokens(hud.neonCtxTokens)}/1M (${ctxPct}%) · cache ${hud.neonCachePct}%`;
    const statRoom = right - left;
    if (widthOf(statLine) + widthOf(routeSub) + 2 > statRoom) routeSub = "";
    text(frame, left, topY + 1, truncate(statLine, statRoom), baseInk, rect);
  }
  if (rect.rows >= 14) {
    const rateParts: Array<string> = [];
    if (hud.burnRatePerMin !== null) {
      rateParts.push(`$${hud.burnRatePerMin.toFixed(2)}/m`);
    }
    if (hud.tokensPerSec !== null) {
      rateParts.push(`${hud.tokensPerSec} tok/s`);
    }
    if (hud.turnsTo80Pct !== null) {
      rateParts.push(`~${hud.turnsTo80Pct}t→80%`);
    }
    if (anchors.fileNodules.length > 0) {
      rateParts.push(`${hud.modifiedFiles.length}f`);
    }
    if (rateParts.length > 0) {
      text(frame, left, topY + 2, truncate(rateParts.join(" · "), right - left), faintInk, rect);
    }
  }

  if (routeHasData) {
    const routedLane = inferRouteLane(hud);
    const topPct = hud.mcp.jevLastProb !== null ? `${Math.round(hud.mcp.jevLastProb * 100)}%` : "";
    const jevRiskFlag = hud.mcp.jevHighRisk || hud.mcp.jevRiskProb >= 0.65;
    const jevWarm =
      hud.jevActive ||
      hud.astraActive ||
      hud.fableActive ||
      (hud.mcp.jevDoneAt > 0 && hud.now - hud.mcp.jevDoneAt < 15_000);
    const lanes = hud.mcp.jevLanes;
    const multiLaneStr =
      lanes && lanes.swarm + lanes.advisor + lanes.inline > 1
        ? [
            lanes.swarm > 0 ? `${lanes.swarm}sw` : "",
            lanes.advisor > 0 ? `${lanes.advisor}adv` : "",
            lanes.inline > 0 ? `${lanes.inline}in` : "",
          ]
            .filter(Boolean)
            .join("·")
        : "";
    const routeBadge = hud.jevActive
      ? hud.mcp.jevMode === "batch"
        ? `⟐ JEV ${spin} scan`
        : `⟐ JEV ${spin} ${hud.jevElapsedMs}ms`
      : !jevWarm
        ? `⟐ JEV ○ ×${hud.mcp.jevCalls}`
        : hud.mcp.jevMode === "batch"
          ? `⟐ JEV scan ${hud.mcp.jevBatchOk}/${hud.mcp.jevBatchTotal || "?"}`
          : jevRiskFlag
            ? `⟐ JEV RISK ! ${Math.round(Math.max(hud.mcp.jevRiskProb, 0.65) * 100)}%`
            : multiLaneStr
              ? `⟐ JEV → ${multiLaneStr}`
              : routedLane
                ? `⟐ JEV → ${routedLane}${topPct ? ` ${topPct}` : ""}`
                : `⟐ JEV ○ ×${hud.mcp.jevCalls}`;
    const badge = truncate(routeBadge, Math.max(1, right - lx - 3));
    phaseRight = right - widthOf(badge) - 1;
    text(
      frame,
      phaseRight + 1,
      topY,
      badge,
      !jevWarm ? mutedInk : jevRiskFlag ? errInk : hud.jevActive || routedLane || multiLaneStr ? jevInk : mutedInk,
      rect,
    );
    if (routeSub.length > 0 && jevWarm) {
      text(frame, right - widthOf(routeSub), topY + 1, routeSub, faintInk, rect);
    }
  }

  const phaseRoom = Math.max(0, phaseRight - lx - 1);
  if (hud.neonPhase === "tool" && widthOf(leadPhaseText) > phaseRoom) {
    leadPhaseText = leadPhaseText.replace(/ \d+s$/, "");
    if (widthOf(leadPhaseText) > phaseRoom) leadPhaseText = leadPhaseText.slice(spin.length + 1);
  }
  text(frame, lx + 1, topY, truncate(leadPhaseText, phaseRoom), leadActive ? boldInk : faintInk, rect);

  if (botY > topY + 2) {
    const summaryRoom = swarmHasData && advisorHasData ? Math.floor((right - left - 1) / 2) : right - left;
    if (swarmHasData) {
      const liveW = hud.astraThinkingCount + hud.astraToolCount;
      const swarmStr = hud.astraActive
        ? `⊞ SWARM ${spin} ${liveW}/${hud.workers.length} ${formatUsd(hud.astraCost, hud.astraCostEstimated)}`
        : `⊞ SWARM ✓ ${hud.astraDoneCount}/${hud.workers.length} ${formatUsd(hud.astraCost, hud.astraCostEstimated)}`;
      text(frame, left, botY, truncate(swarmStr, summaryRoom), hud.astraActive ? astraInk : mutedInk, rect);
    }

    if (advisorHasData) {
      const advStr = hud.fableActive
        ? `◉ ADVISOR ${spin} ${hud.fableElapsedSec}s ${formatUsd(hud.fableCost)}`
        : `◉ ADVISOR ○ ×${hud.mcp.fableCalls} ${formatUsd(hud.fableCost)}`;
      const summary = truncate(advStr, summaryRoom);
      text(frame, right - widthOf(summary), botY, summary, hud.fableActive ? fableInk : mutedInk, rect);
    }
  }

  const placedLabels: Array<{ readonly x: number; readonly y: number; readonly width: number }> = [];
  const labelHits: Array<HitRegion> = [];
  const firstLabelY = topY + (rect.rows >= 14 ? 3 : 2);
  const canPlaceLabel = (x: number, y: number, w: number): boolean => {
    if (y < firstLabelY || y >= botY || x < left || x + w > right) return false;
    if (placedLabels.some((p) => p.y === y && x <= p.x + p.width && x + w >= p.x)) return false;
    const tip = anchors.hoverTip;
    if (tip && y >= tip.y && y < tip.y + 4 && x < tip.x + tip.width && x + w > tip.x) return false;
    let luma = 0;
    for (let c = x; c < x + w; c += 1) {
      if (anchors.structure?.(c, y)) return false;
      luma += anchors.cellLuma?.(c, y) ?? surface?.cellLuma(c, y) ?? 0;
    }
    return luma <= 0.24 * w;
  };
  const place = (
    name: string,
    cx: number,
    cy: number,
    ink: typeof leadInk,
    onClick?: () => void,
    reach = 6,
    rowOffsets = [0, 1, -1, 2, -2, 3, -3],
  ): void => {
    const width = widthOf(name);
    const x0 = Math.max(left, Math.min(right - width, cx - Math.floor(width / 2)));
    const y0 = Math.max(firstLabelY, Math.min(botY - 1, cy));
    for (let distance = 0; distance <= reach; distance += 1) {
      for (const dy of rowOffsets) {
        const dx = distance - 2 * Math.abs(dy);
        if (dx < 0) continue;
        for (const x of [x0 + dx, x0 - dx]) {
          const y = y0 + dy;
          if (!canPlaceLabel(x, y, width)) continue;
          text(frame, x, y, name, ink, rect);
          placedLabels.push({ x, y, width });
          if (onClick) labelHits.push({ x, y, width, height: 1, onClick });
          return;
        }
      }
    }
  };
  const ordered = anchors.workers.toSorted((a, b) => a.labelX - b.labelX);
  const nameWidth = (wa: WorkerAnchor) => widthOf(truncate(wa.worker.id, 7));
  const rowWidth = ordered.reduce((sum, wa) => sum + nameWidth(wa) + 1, -1);
  const compactRow = rect.rows < 14 && rowWidth <= right - left;
  const firstX = Math.min(right - rowWidth, Math.max(left, (ordered[0]?.labelX ?? left) - 3));
  const live = (wa: WorkerAnchor) => wa.worker.status === "thinking" || wa.worker.status === "tool";
  for (const wa of anchors.workers.toSorted((a, b) => Number(live(b)) - Number(live(a)))) {
    const statusInk = live(wa) ? astraInk : baseInk;
    const ink = wa.worker.status === "error" ? errInk : statusInk;
    const inspect = onInspectWorker ? () => onInspectWorker(wa.worker) : undefined;
    const preceding = ordered.slice(0, ordered.indexOf(wa));
    const packedX = preceding.reduce((x, item) => x + nameWidth(item) + 1, firstX) + Math.floor(nameWidth(wa) / 2);
    place(
      truncate(wa.worker.id, 7),
      compactRow ? packedX : wa.labelX,
      compactRow ? botY - 1 : wa.labelY,
      ink,
      inspect,
      12,
      [0, 1, 2, 3, 4],
    );
  }
  for (const sat of anchors.toolSats) {
    place(sat.label, sat.labelX, sat.labelY, leadInk, () => onInspectLayer("lead"));
  }
  if (anchors.fileNodules.length) {
    const cx = Math.round(anchors.fileNodules.reduce((sum, f) => sum + f.cellX, 0) / anchors.fileNodules.length);
    const cy = Math.max(...anchors.fileNodules.map(f => f.cellY)) + 2;
    place(`${anchors.hierarchicalChanges ? "└─ " : ""}CHANGES ${hud.modifiedFiles.length}f`, cx, cy, okInk, undefined, 14);
  }
  if (anchors.prLabel) {
    const ink = { ok: okInk, fable: fableInk, err: errInk, neon: leadInk }[prAccent(hud.prs)];
    place(prDockLabel(hud.prs), anchors.prLabel.cellX, anchors.prLabel.cellY, ink, undefined, 14);
  }
  const h80 = anchors.horizon80;
  if (h80) place("80% cap", h80.cellX + 5, h80.cellY, hud.neonCtxRatio >= 0.92 ? errInk : astraInk);
  if (routeHasData)
    place("JEV", anchors.route.cellX + 5, anchors.route.cellY, jevInk, () => onInspectLayer("jev"));
  const counselRows = [0, 1, -1, 2, -2, 3, -3, 4, -4, 5, -5, 6, -6, 7, -7, 8, -8];
  if (advisorHasData)
    place(
      "ADVISOR",
      anchors.advisor.cellX,
      anchors.advisor.cellY - 3,
      fableInk,
      () => onInspectLayer("fable"),
      20,
      counselRows,
    );
  place("LEAD", anchors.lead.cellX + 7, anchors.lead.cellY, leadInk, () => onInspectLayer("lead"), 20, counselRows);

  for (const sat of anchors.workerToolSats) {
    place(sat.label, sat.labelX, sat.labelY, astraInk,
      onInspectWorker ? () => onInspectWorker(sat.worker) : undefined, 8, [0, -1, 1, -2, 2]);
  }

  const addZone = (
    pt: { readonly cellX: number; readonly cellY: number },
    layer: "lead" | "jev" | "astra" | "fable",
  ): void => {
    hits.push({
      x: Math.max(rect.x, pt.cellX - 5),
      y: Math.max(rect.y, pt.cellY - 2),
      width: 11,
      height: 5,
      onClick: () => onInspectLayer(layer),
    });
  };

  addZone(anchors.lead, "lead");
  if (routeHasData) {
    addZone(anchors.route, "jev");
  }
  if (swarmHasData) {
    addZone(anchors.swarm, "astra");
  }
  if (advisorHasData) {
    addZone(anchors.advisor, "fable");
  }

  if (onInspectWorker) {
    for (const wa of anchors.workers) {
      const w = Math.max(3, wa.halfCols * 2);
      const wk = wa.worker;
      hits.push({
        x: Math.max(rect.x, wa.cellX - Math.floor(w / 2)),
        y: Math.max(rect.y, wa.cellY - 1),
        width: w,
        height: 3,
        onClick: () => onInspectWorker(wk),
      });
    }
  }
  hits.push(...labelHits);
  registerObjects();
  renderStageTip(frame, anchors, inks);
};
