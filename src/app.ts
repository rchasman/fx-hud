import {
  type AppOptions,
  type Frame,
  type Key,
  matchesShortcut,
  paint,
  type Rect,
  split,
} from "tui";
import { computeHud, pruneParticles } from "./data.ts";
import { classifyLayout } from "./layout.ts";
import { cycleDockMode } from "./rex.ts";
import { buildTuiTheme, createInks, type SurfaceInks } from "./theme.ts";
import type {
  CliOptions,
  ComputedHud,
  DetailPayload,
  HitRegion,
  HudStore,
  LayoutMode,
  ViewTab,
} from "./types.ts";
import {
  createInspectorDrawerState,
  renderDetailDrawer,
} from "./views/detail-dialog.ts";
import { renderFooter, renderHeader, renderHelpDialog } from "./views/header-footer.ts";
import {
  createMonitorMotion,
  renderMonitorView,
  stepTransition,
} from "./views/monitor-view.ts";
import { renderSessionsView } from "./views/sessions-view.ts";

export interface HudAppHooks {
  readonly now?: () => number;
  readonly onQuit?: () => void;
  readonly onBeforeFrame?: (nowMs: number) => void;
}

export interface HudAppBundle {
  readonly options: AppOptions;
  readonly getLastComputed: () => ComputedHud | null;
}

const normalizeYawDeg = (deg: number): number => {
  const wrapped = deg % 360;
  if (wrapped <= -180) return wrapped + 360;
  if (wrapped > 180) return wrapped - 360;
  return wrapped || 0;
};

export const createHudAppBundle = (
  store: HudStore,
  opts: CliOptions,
  hooks?: HudAppHooks,
): HudAppBundle => {
  const motion = createMonitorMotion();
  const drawerState = createInspectorDrawerState();
  const theme = buildTuiTheme(opts.noColor);

  let inks: SurfaceInks | null = null;
  let lastLayout: LayoutMode | null = null;
  let lastComputed: ComputedHud | null = null;
  let hits: Array<HitRegion> = [];
  let stageRect: Rect | null = null;
  let traceRect: Rect | null = null;
  let dragStartX: number | null = null;
  let dragStartYaw = 0;
  let didDrag = false;
  let pendingStageHit: HitRegion | null = null;
  let lastAutoOrbitTimeMs: number | null = null;

  let frozenFrameTime: number | null = null;
  let pausedMs = 0;

  const canOrbit = (): boolean => stageRect !== null && !opts.noColor;
  const resetStagePress = (): void => {
    dragStartX = null;
    pendingStageHit = null;
    didDrag = false;
  };

  const toggleOrbit = (): void => {
    store.isoAutoOrbit = !store.isoAutoOrbit;
  };

  const getNow = (): number => (hooks?.now ? hooks.now() : Date.now());

  const selectTab = (tab: ViewTab): void => {
    store.activeTab = tab;
    store.detail = null;
  };

  const openDetail = (payload: DetailPayload): void => {
    store.detail = payload;
  };

  const view = (frame: Frame): void => {
    const nowMs = getNow();
    if (store.frozen) {
      frozenFrameTime ??= frame.time;
    } else if (frozenFrameTime !== null) {
      pausedMs += frame.time - frozenFrameTime;
      frozenFrameTime = null;
    }
    motion.stageTime = (frozenFrameTime ?? frame.time) - pausedMs;
    if (!store.frozen) {
      hooks?.onBeforeFrame?.(nowMs);
      pruneParticles(store, nowMs);
      lastComputed = computeHud(store, nowMs);
    }
    const hud = lastComputed ?? computeHud(store, nowMs);
    lastComputed = hud;

    inks ??= createInks(frame, opts.noColor);
    hits = [];

    paint(frame, frame.rect, inks.ground);

    const orbiting = store.isoAutoOrbit && !opts.reducedMotion && !store.frozen &&
      store.activeTab === "monitor" && dragStartX === null;
    if (!orbiting || !stageRect) lastAutoOrbitTimeMs = null;
    const setStageRect = (rect: Rect | null): void => {
      stageRect = rect;
      if (!rect || !store.isoAutoOrbit) return;
      frame.animate();
      if (!orbiting) return;
      const dtSec = Math.max(0, Math.min(0.1, (frame.time - (lastAutoOrbitTimeMs ?? frame.time)) / 1000));
      lastAutoOrbitTimeMs = frame.time;
      store.isoYawDeg = normalizeYawDeg(store.isoYawDeg + dtSec * 24);
    };

    if (opts.showcase) {
      renderMonitorView(
        frame,
        frame.rect,
        "wide",
        hud,
        store,
        motion,
        inks,
        hits,
        opts.reducedMotion,
        openDetail,
        setStageRect,
        (tr) => {
          traceRect = tr;
        },
        true,
      );
      renderDetailDrawer(frame, store, drawerState, inks, hits, getNow);
      if (
        !opts.reducedMotion &&
        !store.frozen &&
        (hud.anyActive ||
          hud.particles.length > 0 ||
          motion.isoParticles.activeCount > 0 ||
          motion.isoParticles.hasActiveWave(motion.stageTime))
      ) {
        frame.animate();
      }
      return;
    }

    const topGap = frame.rect.rows >= 18 ? 1 : 0;
    const [headerRect, , bodyRect, footerRect] = split(frame.rect, "rows", [1, topGap, -1, 1]);
    if (!headerRect || !bodyRect || !footerRect) {
      return;
    }

    const displayTotal = stepTransition(
      motion.totalCost,
      hud.totalCost,
      frame,
      opts.reducedMotion,
    );

    renderHeader(frame, headerRect, hud, store, inks, hits, displayTotal, selectTab);

    if (store.activeTab === "monitor") {
      lastLayout = classifyLayout(bodyRect.columns, bodyRect.rows, lastLayout);
      renderMonitorView(
        frame,
        bodyRect,
        lastLayout,
        hud,
        store,
        motion,
        inks,
        hits,
        opts.reducedMotion,
        openDetail,
        setStageRect,
        (tr) => {
          traceRect = tr;
        },
      );
    } else {
      stageRect = null;
      traceRect = null;
      renderSessionsView(frame, bodyRect, hud, store, inks);
    }

    renderFooter(frame, footerRect, hud, store, inks, hits, canOrbit(), toggleOrbit);
    renderDetailDrawer(frame, store, drawerState, inks, hits, getNow);
    renderHelpDialog(frame, store, inks);

    if (
      !opts.reducedMotion &&
      !store.frozen &&
      store.activeTab === "monitor" &&
      (hud.anyActive ||
        hud.particles.length > 0 ||
        motion.isoParticles.activeCount > 0 ||
        motion.isoParticles.hasActiveWave(motion.stageTime))
    ) {
      frame.animate();
    }
  };

  const keys = (key: Key, frame: Frame): boolean => {
    if (matchesShortcut(key, "ctrl+c")) {
      hooks?.onQuit?.();
      return true;
    }

    if (key.name === "mouse" && key.mouse) {
      const mx = key.mouse.x;
      const my = key.mouse.y;

      const inStage =
        stageRect !== null &&
        mx >= stageRect.x &&
        mx < stageRect.x + stageRect.columns &&
        my >= stageRect.y &&
        my < stageRect.y + stageRect.rows;

      const inDrawer =
        store.detail !== null &&
        drawerState.rect !== null &&
        mx >= drawerState.rect.x &&
        mx < drawerState.rect.x + drawerState.rect.columns &&
        my >= drawerState.rect.y &&
        my < drawerState.rect.y + drawerState.rect.rows;

      if (key.mouse.action === "move") {
        if (inStage) {
          frame.redraw();
          return true;
        }
        return false;
      }

      if (key.mouse.action === "drag" && dragStartX !== null) {
        const dx = mx - dragStartX;
        if (didDrag || Math.abs(dx) >= 2) {
          didDrag = true;
          pendingStageHit = null;
          store.isoAutoOrbit = false;
          store.isoYawDeg = normalizeYawDeg(dragStartYaw + Math.round(dx * 1.4));
          frame.redraw();
        }
        return true;
      }

      if (key.mouse.action === "release") {
        const wasDragging = didDrag;
        const hitToFire = pendingStageHit;
        const stagePressed = dragStartX !== null;
        resetStagePress();
        if (!wasDragging && stagePressed) {
          if (hitToFire) {
            hitToFire.onClick();
            frame.redraw();
            return true;
          }
          if (store.detail) {
            store.detail = null;
            frame.redraw();
            return true;
          }
        }
        return wasDragging;
      }

      if (key.mouse.action === "press" && key.mouse.button === "left") {
        resetStagePress();
        if (store.helpOpen) {
          store.helpOpen = false;
          frame.redraw();
          return true;
        }
        const hit = hits.findLast(region => mx >= region.x && mx < region.x + region.width &&
          my >= region.y && my < region.y + region.height);
        if (inStage && !inDrawer) {
          dragStartX = mx;
          dragStartYaw = store.isoYawDeg;
          pendingStageHit = hit ?? null;
          return true;
        }
        if (hit) {
          hit.onClick();
          frame.redraw();
          return true;
        }
        if (store.detail) {
          store.detail = null;
          frame.redraw();
          return true;
        }
        return false;
      }

      if (key.mouse.action === "scroll-up" || key.mouse.action === "scroll-down") {
        const delta = key.mouse.action === "scroll-up" ? -3 : 3;
        if (inDrawer) {
          drawerState.scrollOffset = Math.max(0, drawerState.scrollOffset + delta);
          frame.redraw();
          return true;
        }
        if (store.activeTab === "monitor" && !store.helpOpen && traceRect !== null) {
          store.traceScrollOffset = Math.max(0, store.traceScrollOffset + delta);
          frame.redraw();
          return true;
        }
      }
      return false;
    }

    if (store.detail) {
      if (key.name === "escape") {
        store.detail = null;
        frame.redraw();
        return true;
      }
      if (key.name === "char" && key.alone && (key.text === "y" || key.text === "Y")) {
        frame.copy(store.detail.jsonBody);
        store.copyFeedbackUntilMs = getNow() + 2_200;
        frame.redraw();
        return true;
      }
      if (key.name === "down" || (key.name === "char" && key.alone && key.text === "j")) {
        drawerState.scrollOffset += 1;
        frame.redraw();
        return true;
      }
      if (key.name === "up" || (key.name === "char" && key.alone && key.text === "k")) {
        drawerState.scrollOffset = Math.max(0, drawerState.scrollOffset - 1);
        frame.redraw();
        return true;
      }
      if (key.name === "pagedown") {
        drawerState.scrollOffset += 6;
        frame.redraw();
        return true;
      }
      if (key.name === "pageup") {
        drawerState.scrollOffset = Math.max(0, drawerState.scrollOffset - 6);
        frame.redraw();
        return true;
      }
    }

    if (store.helpOpen) {
      if (key.name === "escape" || (key.name === "char" && key.text === "?")) {
        store.helpOpen = false;
        frame.redraw();
        return true;
      }
      return false;
    }

    if (!store.detail && store.activeTab === "monitor" && canOrbit()) {
      const ch = key.name === "char" && !key.ctrl && !key.alt ? key.text : "";
      if (key.alone && (ch === "o" || ch === "O")) {
        toggleOrbit();
        frame.redraw();
        return true;
      }
      const left = ch === "[" || key.name === "left";
      const right = ch === "]" || key.name === "right";
      if (left || right || ch === "0") {
        store.isoAutoOrbit = false;
        store.isoYawDeg = ch === "0" ? 0 : normalizeYawDeg(store.isoYawDeg + (left ? -12 : 12));
        frame.redraw();
        return true;
      }
    }

    if (key.name === "char" && key.alone) {
      const ch = key.text;
      if (ch === "q" || ch === "Q") {
        hooks?.onQuit?.();
        return true;
      }
      if (ch === "1") {
        selectTab("monitor");
        frame.redraw();
        return true;
      }
      if (ch === "2") {
        selectTab("sessions");
        frame.redraw();
        return true;
      }
      if (ch === "?") {
        store.helpOpen = !store.helpOpen;
        frame.redraw();
        return true;
      }
      if (store.activeTab === "monitor" && (ch === "v" || ch === "V")) {
        const nextMode: Record<HudStore["panelMode"], HudStore["panelMode"]> = {
          traces: "swarm", swarm: "flow", flow: "traces",
        };
        store.panelMode = nextMode[store.panelMode];
        store.showTraces = true;
        frame.redraw();
        return true;
      }
      if (ch === "t" || ch === "T") {
        const currentlyShowing =
          store.showTraces !== null ? store.showTraces : lastLayout !== "wide";
        store.showTraces = !currentlyShowing;
        frame.redraw();
        return true;
      }
      if (ch === "s" || ch === "S") {
        store.scope = store.scope === "active" ? "all" : "active";
        frame.redraw();
        return true;
      }
      if (ch === "f" || ch === "F") {
        if (store.pinnedSessionId) {
          store.pinnedSessionId = null;
          store.followTabs = true;
        } else {
          store.followTabs = !store.followTabs;
        }
        frame.redraw();
        return true;
      }
      if (ch === "d" || ch === "D") {
        store.dockSide = cycleDockMode(store.dockSide);
        frame.redraw();
        return true;
      }
      if (ch === "p" || ch === "P") {
        store.frozen = !store.frozen;
        frame.redraw();
        return true;
      }
      if (ch === "c" || ch === "C") {
        store.clearedAtMs = getNow();
        store.collapsedTraceUids.clear();
        store.traceScrollOffset = 0;
        frame.redraw();
        return true;
      }
      if (traceRect !== null) {
        if (ch === "j") {
          store.traceScrollOffset += 1;
          frame.redraw();
          return true;
        }
        if (ch === "k") {
          store.traceScrollOffset = Math.max(0, store.traceScrollOffset - 1);
          frame.redraw();
          return true;
        }
        if (ch === "g") {
          store.traceScrollOffset = 0;
          frame.redraw();
          return true;
        }
      }
    }

    if (traceRect !== null) {
      if (key.name === "down") {
        store.traceScrollOffset += 1;
        frame.redraw();
        return true;
      }
      if (key.name === "up") {
        store.traceScrollOffset = Math.max(0, store.traceScrollOffset - 1);
        frame.redraw();
        return true;
      }
      if (key.name === "pagedown") {
        store.traceScrollOffset += 6;
        frame.redraw();
        return true;
      }
      if (key.name === "pageup") {
        store.traceScrollOffset = Math.max(0, store.traceScrollOffset - 6);
        frame.redraw();
        return true;
      }
      if (key.name === "home") {
        store.traceScrollOffset = 0;
        frame.redraw();
        return true;
      }
    }

    if (key.name === "tab") {
      selectTab(store.activeTab === "monitor" ? "sessions" : "monitor");
      frame.redraw();
      return true;
    }

    if (key.name === "escape") {
      if (store.compactFocus) {
        store.compactFocus = null;
        frame.redraw();
        return true;
      }
      if (store.activeTab !== "monitor") {
        selectTab("monitor");
        frame.redraw();
        return true;
      }
    }

    return false;
  };

  return {
    options: {
      fps: opts.fps ?? 30,
      mouse: true,
      theme,
      view,
      keys,
    },
    getLastComputed: () => lastComputed,
  };
};
