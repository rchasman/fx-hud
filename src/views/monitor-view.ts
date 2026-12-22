import { basename } from "node:path";
import {
  createSpring,
  createTransition,
  drawBox,
  drawMeter,
  drawSparkline,
  paint,
  setCell,
  split,
  type Frame,
  type Rect,
  type Spring,
  type Transition,
  text,
  truncate,
  widthOf,
} from "tui";
import {
  cleanJevName,
  effortCount,
  formatClock,
  formatDurationMs,
  formatProbShort,
  formatTokens,
  formatUsd,
  parseFableSegments,
  shortModelName,
  DEFAULT_ADVISOR_MODEL,
  tierBadge,
  toolGlyph,
} from "../data.ts";
import {
  ADVISOR_HOME,
  advisorLift,
  artifactTraces,
  BrailleOverlay,
  drawIsoHierarchyPixels,
  IsoParticleSystem,
  renderIsoHierarchyOverlay,
  resolveStageLayout,
} from "../iso-stage.ts";
import { openPrsForHierarchy, prDisplayState } from "../pr-enrichment.ts";
import { mixRgb, PixelSurface } from "../pixel-engine.ts";
import {
  layerColor,
  layerGlyph,
  layerTitle,
  PALETTE,
  panelLayerInk,
  type SurfaceInks,
  traceToolGlyph,
} from "../theme.ts";
import type {
  ComputedHud,
  DetailPayload,
  HitRegion,
  HudStore,
  LayoutMode,
  PrItem,
  TraceItem,
  WorkerState,
} from "../types.ts";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export interface MonitorMotion {
  stageTime: number;
  readonly surface: PixelSurface;
  readonly overlay: BrailleOverlay;
  readonly isoParticles: IsoParticleSystem;
  readonly ctxRatio: Spring;
  readonly advisorApproach: Spring;
  readonly advisorX: Spring;
  readonly advisorY: Spring;
  readonly advisorZ: Spring;
  readonly totalCost: Transition;
  readonly jevBars: ReadonlyArray<Spring>;
}

const advisorSpring = (value: number) => createSpring(value, { stiffness: 115, damping: 22 });

export const createMonitorMotion = (): MonitorMotion => ({
  stageTime: 0,
  surface: new PixelSurface(),
  overlay: new BrailleOverlay(),
  isoParticles: new IsoParticleSystem(),
  advisorApproach: advisorSpring(0),
  advisorX: advisorSpring(ADVISOR_HOME.wx),
  advisorY: advisorSpring(ADVISOR_HOME.wy),
  advisorZ: advisorSpring(ADVISOR_HOME.wz),
  ctxRatio: createSpring(0, { stiffness: 210, damping: 30 }),
  totalCost: createTransition(0, { duration: 420 }),
  jevBars: [
    createSpring(0, { stiffness: 240, damping: 32 }),
    createSpring(0, { stiffness: 240, damping: 32 }),
    createSpring(0, { stiffness: 240, damping: 32 }),
    createSpring(0, { stiffness: 240, damping: 32 }),
  ],
});

const stepSpring = (
  spring: Spring,
  target: number,
  frame: Frame,
  reducedMotion: boolean,
): number => {
  if (reducedMotion) {
    spring.set(target);
    return target;
  }
  spring.to(target);
  return spring.update(frame);
};

export const stepTransition = (
  transition: Transition,
  target: number,
  frame: Frame,
  reducedMotion: boolean,
): number => {
  if (reducedMotion) {
    transition.set(target);
    return target;
  }
  transition.to(target);
  return transition.update(frame);
};

const drawSlabFrame = (
  frame: Frame,
  surface: PixelSurface,
  rect: Rect,
  accentHex: number,
  active: boolean,
  inks: SurfaceInks,
): void => {
  if (inks.noColor) {
    drawBox(frame.cells, rect, {
      border: active ? "heavy" : "rounded",
      style: active ? inks.panelBold : inks.panelMuted,
    });
    return;
  }
  surface.chamferPanel(rect, PALETTE.panel, {
    accentColor: accentHex,
    accentActive: active,
    groundColor: PALETTE.ground,
  });
};

// ---------------------------------------------------------------------------
// Detail inspector payloads
// ---------------------------------------------------------------------------

const buildLeadDetail = (hud: ComputedHud): DetailPayload => {
  const rateParts: Array<string> = [];
  if (hud.burnRatePerMin !== null) {
    rateParts.push(`$${hud.burnRatePerMin.toFixed(2)}/m`);
  }
  if (hud.tokensPerSec !== null) {
    rateParts.push(`${hud.tokensPerSec} tok/s`);
  }
  if (hud.turnsTo80Pct !== null) {
    rateParts.push(`~${hud.turnsTo80Pct}t to 80%`);
  }
  const filesSummary =
    hud.modifiedFiles.length > 0
      ? hud.modifiedFiles.slice(-6).map((p) => basename(p) || p).join(", ")
      : "none";

  const phaseVal =
    hud.neonPhase === "tool" && hud.neonTool
      ? hud.neonToolTarget
        ? `${hud.neonTool}: ${hud.neonToolTarget}`
        : hud.neonTool
      : hud.neonPhase;

  return {
    title: hud.sessionTitle,
    subtitle: `${hud.neonModel} · turn ${hud.neonTurn}${rateParts.length > 0 ? ` · ${rateParts.join(" · ")}` : ""}`,
    layer: "lead",
    summaryRows: [
      ["Phase", phaseVal],
      ["Context", `${formatTokens(hud.neonCtxTokens)} / 1.0M (${Math.round(hud.neonCtxRatio * 100)}%) · cache ${hud.neonCachePct}%`],
      ["Files", filesSummary],
      ["Cost", formatUsd(hud.neonCost)],
    ],
    jsonBody: JSON.stringify(
      {
        session_id: hud.activeSession?.id ?? null,
        model: hud.neonModel,
        phase: hud.neonPhase,
        active_tool: hud.neonTool,
        active_tool_target: hud.neonToolTarget,
        turn: hud.neonTurn,
        context_tokens: hud.neonCtxTokens,
        cache_pct: hud.neonCachePct,
        tokens_per_sec: hud.tokensPerSec,
        burn_rate_per_min: hud.burnRatePerMin,
        turns_to_80_pct: hud.turnsTo80Pct,
        modified_files: hud.modifiedFiles,
        usage: hud.neonUsage,
        cost_usd: hud.neonCost,
      },
      null,
      2,
    ),
  };
};

const prLayer = (source: string): DetailPayload["layer"] => {
  if (source.startsWith("subagent:") || source.startsWith("astra")) return "astra";
  if (source.startsWith("fable")) return "fable";
  return "lead";
};

const buildPrDetail = (pr: PrItem): DetailPayload => {
  const { metadata } = pr;
  const missing = pr.enrichStatus === "loading" ? "Loading via gh..." : `Unavailable (${pr.enrichError || "gh offline"})`;
  const state = prDisplayState(pr) ?? missing;
  return {
    title: `PR #${pr.number} · ${pr.owner}/${pr.repo}`,
    subtitle: metadata?.title ?? pr.url,
    layer: prLayer(pr.source),
    summaryRows: [
      ["Origin", pr.kind === "output" ? "System output (created/updated by active session)" : "Referenced PR (mentioned in session; not proven output)"],
      ["State", state],
      ["Branch", metadata ? `${metadata.headRefName} → ${metadata.baseRefName}` : "-"],
      ["Checks", metadata ? `${metadata.ciStatus} (${metadata.ciPassed} pass, ${metadata.ciFailed} fail, ${metadata.ciPending} pending)` : "-"],
      ["Source", `${pr.source} · ${pr.url}`],
    ],
    jsonBody: JSON.stringify(pr, null, 2),
  };
};

const buildWorkerDetail = (worker: WorkerState): DetailPayload => ({
  title: `worker:${worker.id}`,
  subtitle: `swarm ${worker.swarmId} · tier ${tierBadge(worker.tier)}`,
  layer: "astra",
  summaryRows: [
    ["Status", worker.status],
    ["Tool", worker.tool ? `${worker.tool}${worker.target ? ` (${worker.target})` : ""}` : "-"],
    ["Duration", formatDurationMs(worker.durationMs)],
    ["Cost", formatUsd(worker.costUsd, worker.costEstimated)],
    ["Summary", worker.summary || "-"],
  ],
  jsonBody: JSON.stringify(worker, null, 2),
});

const buildRouteDetail = (hud: ComputedHud): DetailPayload => ({
  title: cleanJevName(hud.mcp.jevLastSummary),
  subtitle: `Jev Route · ${hud.mcp.jevCalls} call${hud.mcp.jevCalls === 1 ? "" : "s"}`,
  layer: "jev",
  summaryRows: [
    ["Latency", formatDurationMs(hud.mcp.jevLastMs)],
    ["Top Prob", hud.mcp.jevLastProb !== null ? formatProbShort(hud.mcp.jevLastProb) : "-"],
    ["Context In", formatTokens(hud.mcp.jevInTokens)],
    ["Cost", formatUsd(hud.jevCost)],
    ["Summary", hud.mcp.jevLastSummary],
  ],
  jsonBody: JSON.stringify(
    {
      calls: hud.mcp.jevCalls,
      in_tokens: hud.mcp.jevInTokens,
      last_ms: hud.mcp.jevLastMs,
      last_summary: hud.mcp.jevLastSummary,
      bars: hud.mcp.jevLastBars,
      cost_usd: hud.jevCost,
    },
    null,
    2,
  ),
});

const buildAdvisorDetail = (hud: ComputedHud): DetailPayload => ({
  title: `Advisor (${hud.mcp.fableLastEffort})`,
  subtitle: `${shortModelName(DEFAULT_ADVISOR_MODEL)} · ${hud.mcp.fableCalls} call${hud.mcp.fableCalls === 1 ? "" : "s"}`,
  layer: "fable",
  summaryRows: [
    ["State", hud.fableActive ? `thinking (${hud.fableElapsedSec}s)` : "standby"],
    ["Target", hud.fableTargetWorkerId ? `worker:${hud.fableTargetWorkerId}` : "LEAD"],
    ["Effort", hud.fableActive ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort],
    ["Flow", `in ${formatTokens(hud.mcp.fableInTokens)} → out ${formatTokens(hud.mcp.fableOutTokens)}`],
    ["Last Wall", formatDurationMs(hud.mcp.fableLastMs)],
    ["Cost", formatUsd(hud.fableCost)],
  ],
  jsonBody: JSON.stringify(
    {
      active: hud.fableActive,
      calls: hud.mcp.fableCalls,
      effort: hud.fableActive ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort,
      in_tokens: hud.mcp.fableInTokens,
      out_tokens: hud.mcp.fableOutTokens,
      last_ms: hud.mcp.fableLastMs,
      last_summary: hud.mcp.fableLastSummary,
      cost_usd: hud.fableCost,
    },
    null,
    2,
  ),
});

const buildTraceItemDetail = (item: TraceItem): DetailPayload => {
  const rawModel = "model" in item.raw && typeof item.raw.model === "string" ? item.raw.model : "lead";
  return {
    title: item.title,
    subtitle: `${formatClock(item.ts)} · id ${item.raw.id}`,
    layer: item.layer,
    summaryRows: [
      ["Status", item.ok ? "ok" : "error"],
      ["Model", rawModel],
      ["Duration", formatDurationMs(item.durationMs)],
      ["Cost", formatUsd(item.costUsd, item.estimated)],
      ["Detail", item.detail || "-"],
    ],
    jsonBody: JSON.stringify(item.raw, null, 2),
  };
};

// ---------------------------------------------------------------------------
// Stage Renderers (used by strip / compact fallback & swarm table)
// ---------------------------------------------------------------------------

const renderLeadCore = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  ctxDisplay: number,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onInspect: (payload: DetailPayload) => void,
  spin: string,
): void => {
  const left = rect.x + 2;
  const right = rect.x + rect.columns - 2;
  const innerW = Math.max(8, right - left);
  const topY = inks.noColor ? rect.y + 1 : rect.y;
  const availRows = inks.noColor ? rect.rows - 2 : rect.rows;
  const active = hud.neonPhase !== "idle";

  const costStr = formatUsd(hud.neonCost);
  const costW = widthOf(costStr);
  let x = text(frame, left, topY, "◆", panelLayerInk(inks, "lead", active), rect);
  x = text(frame, x + 1, topY, "LEAD", active ? inks.panelBold : inks.panelSecondary, rect);

  let phaseTag = "idle";
  if (hud.neonPhase === "thinking") {
    phaseTag = `${spin} thinking ${hud.neonElapsedSec}s`;
  } else if (hud.neonPhase === "tool") {
    const tName = hud.neonToolTarget
      ? `${hud.neonTool ?? "tool"}: ${hud.neonToolTarget}`
      : hud.neonTool ?? "tool";
    phaseTag = `${toolGlyph(hud.neonTool ?? "")} ${tName} ${hud.neonElapsedSec}s`;
  } else if (hud.neonPhase === "writing") {
    phaseTag = `${spin} writing ${hud.neonElapsedSec}s`;
  }
  const phaseRoom = Math.max(0, right - costW - x - 3);
  if (phaseRoom >= 6) {
    text(
      frame,
      x + 2,
      topY,
      truncate(phaseTag, phaseRoom),
      active ? inks.panelNeon : inks.panelMuted,
      rect,
    );
  }
  text(frame, right - costW, topY, costStr, active ? inks.panelBold : inks.panelSecondary, rect);

  // Row 1: Model · Turn · Cache ratio
  if (availRows >= 2) {
    const modelStr = `${shortModelName(hud.neonModel)} · turn ${hud.neonTurn}`;
    const cacheStr = `cache ${hud.neonCachePct}%`;
    text(frame, left, topY + 1, truncate(modelStr, Math.max(8, innerW - widthOf(cacheStr) - 2)), inks.panelMuted, rect);
    text(
      frame,
      right - widthOf(cacheStr),
      topY + 1,
      cacheStr,
      hud.neonCachePct >= 60 ? inks.panelOk : inks.panelMuted,
      rect,
    );
  }

  const hasOsc = availRows >= 7;
  const ctxLabelRow = hasOsc ? topY + 4 : topY + 2;
  const ctxBarRow = ctxLabelRow + 1;
  const tokRow = ctxBarRow + 1;

  if (hasOsc && active) {
    text(frame, right - 4, topY + 2, "LIVE", inks.panelNeon, rect);
  }

  if (ctxLabelRow < topY + availRows) {
    const pct = Math.round(ctxDisplay * 100);
    const ctxText = `CTX ${formatTokens(hud.neonCtxTokens)} / 1M`;
    const pctText = `${pct}%`;
    text(frame, left, ctxLabelRow, ctxText, inks.panelSecondary, rect);
    text(
      frame,
      right - widthOf(pctText),
      ctxLabelRow,
      pctText,
      pct >= 92 ? inks.panelErr : inks.panelSecondary,
      rect,
    );
  }

  if (ctxBarRow < topY + availRows && inks.noColor) {
    drawMeter(
      frame,
      { x: left, y: ctxBarRow, columns: innerW, rows: 1 },
      ctxDisplay,
      { style: inks.panelBold, track: inks.panelMuted },
    );
  }

  if (tokRow < topY + availRows) {
    const tokStr = `↓${formatTokens(hud.neonUsage.input_tokens ?? 0)}  ↑${formatTokens(hud.neonUsage.output_tokens ?? 0)}  ◈${formatTokens(hud.neonUsage.reasoning_tokens ?? 0)}`;
    text(frame, left, tokRow, truncate(tokStr, innerW), inks.panelMuted, rect);
    const trail = hud.neonRecentTools
      .slice(-6)
      .map((name) => toolGlyph(name))
      .join(" ");
    if (trail.length > 0 && widthOf(tokStr) + widthOf(trail) + 2 <= innerW) {
      text(frame, right - widthOf(trail), tokRow, trail, inks.panelNeonDim, rect);
    }
  }

  hits.push({
    x: rect.x,
    y: rect.y,
    width: rect.columns,
    height: rect.rows,
    onClick: () => onInspect(buildLeadDetail(hud)),
  });
};

const renderMagiRoute = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  barRatios: ReadonlyArray<number>,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onInspect: (payload: DetailPayload) => void,
  spin: string,
): void => {
  const left = rect.x + 2;
  const right = rect.x + rect.columns - 2;
  const topY = inks.noColor ? rect.y + 1 : rect.y;
  const availRows = inks.noColor ? rect.rows - 2 : rect.rows;
  const active = hud.jevActive;

  const costStr = formatUsd(hud.jevCost);
  const costW = widthOf(costStr);
  let x = text(frame, left, topY, "⟐", panelLayerInk(inks, "jev", active), rect);
  x = text(frame, x + 1, topY, "ROUTE", active ? inks.panelBold : inks.panelSecondary, rect);

  const latencyPart = hud.mcp.jevLastMs !== null ? formatDurationMs(hud.mcp.jevLastMs) : "standby";
  const metaStr = active
    ? `${spin} ${hud.jevElapsedMs}ms`
    : `${latencyPart} · ×${hud.mcp.jevCalls}`;
  const metaRoom = Math.max(0, right - costW - x - 3);
  if (metaRoom >= 4) {
    text(
      frame,
      x + 2,
      topY,
      truncate(metaStr, metaRoom),
      active ? inks.panelJev : inks.panelMuted,
      rect,
    );
  }
  text(frame, right - costW, topY, costStr, active ? inks.panelBold : inks.panelSecondary, rect);

  const maxBars = Math.max(0, Math.min(4, availRows - 1));
  const bars = hud.mcp.jevLastBars.slice(0, maxBars);
  const labelW = Math.max(8, Math.min(18, Math.floor((right - left) * 0.42)));
  const barStartX = left + labelW + 2;
  const barW = Math.max(6, right - barStartX - 5);

  bars.forEach((bar, idx) => {
    const y = topY + 1 + idx;
    if (y >= topY + availRows) {
      return;
    }
    const isStrong = bar.winner || (bar.kind === "noul" && bar.prob >= 0.5);
    const glyph = bar.kind === "noul" ? "●" : bar.kind === "score" ? "◆" : bar.winner ? "›" : "·";
    text(frame, left, y, glyph, isStrong ? inks.panelJev : inks.panelFaint, rect);
    text(
      frame,
      left + 2,
      y,
      truncate(bar.label, labelW - 2),
      isStrong ? inks.panelPrimary : inks.panelMuted,
      rect,
    );
    if (inks.noColor && barW >= 4) {
      drawMeter(
        frame,
        { x: barStartX, y, columns: barW, rows: 1 },
        barRatios[idx] ?? bar.prob,
        { style: inks.panelBold, track: inks.panelMuted },
      );
    }
    const probStr = formatProbShort(bar.prob);
    text(
      frame,
      right - widthOf(probStr),
      y,
      probStr,
      isStrong ? inks.panelBold : inks.panelMuted,
      rect,
    );
  });

  hits.push({
    x: rect.x,
    y: rect.y,
    width: rect.columns,
    height: rect.rows,
    onClick: () => onInspect(buildRouteDetail(hud)),
  });
};

const workerStatus = (worker: WorkerState, inks: SurfaceInks, spin: string) => {
  if (worker.status === "done") return { glyph: "✓", ink: inks.panelOk };
  if (worker.status === "error") return { glyph: "✕", ink: inks.panelErr };
  return { glyph: worker.status === "tool" ? "▸" : spin, ink: inks.panelAstra };
};

const renderSwarmUnits = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onInspect: (payload: DetailPayload) => void,
  spin: string,
  inPanel = false,
): void => {
  const left = rect.x + 2;
  const right = rect.x + rect.columns - 2;
  const topY = inks.noColor ? rect.y + 1 : rect.y;
  const availRows = inks.noColor ? rect.rows - 2 : rect.rows;
  if (!inPanel) {
    const active = hud.astraActive;

    const costStr = formatUsd(hud.astraCost, hud.astraCostEstimated);
    const costW = widthOf(costStr);
    let x = text(frame, left, topY, "⊞", panelLayerInk(inks, "astra", active), rect);
    x = text(frame, x + 1, topY, "SWARM", active ? inks.panelBold : inks.panelSecondary, rect);

    const totalW = hud.workers.length;
    const liveCount = hud.astraThinkingCount + hud.astraToolCount;
    const statusMeta = active
      ? `${spin} ${liveCount}/${totalW} ${tierBadge(hud.mcp.astraTier)}`
      : `✓ ${hud.astraDoneCount}/${totalW} ${hud.astraWallSec}`.trim();
    const metaRoom = Math.max(0, right - costW - x - 2);
    if (metaRoom >= 4) {
      text(
        frame,
        x + 1,
        topY,
        truncate(statusMeta, metaRoom),
        active ? inks.panelAstra : hud.astraErrCount > 0 ? inks.panelErr : inks.panelMuted,
        rect,
      );
    }
    text(frame, right - costW, topY, costStr, active ? inks.panelBold : inks.panelSecondary, rect);
  }

  const workerRowsAvail = Math.max(0, availRows - 1);
  if (inPanel && !hud.workers.length) {
    text(frame, left, topY + 1, "No workers", inks.panelMuted, rect);
    return;
  }
  const maxListed =
    hud.workers.length > workerRowsAvail ? Math.max(0, workerRowsAvail - 1) : hud.workers.length;
  const listed = hud.workers.slice(0, maxListed);

  for (const [idx, wk] of listed.entries()) {
    const y = topY + 1 + idx;
    const isWorking = wk.status === "thinking" || wk.status === "tool";
    const { glyph, ink } = workerStatus(wk, inks, spin);
    text(frame, left, y, glyph, ink, rect);
    const idColW = Math.min(10, Math.max(5, Math.floor((right - left) * 0.34)));
    text(
      frame,
      left + 2,
      y,
      truncate(wk.id, idColW),
      isWorking ? inks.panelBold : inks.panelPrimary,
      rect,
    );

    const duration = formatDurationMs(wk.durationMs ?? Math.max(0, hud.now - wk.startedAt));
    const cost = formatUsd(wk.costUsd, wk.costEstimated);
    const rightVal = wk.costUsd > 0 || inPanel ? cost : duration;
    const rightValW = inPanel ? TRACE_COST_COL_W : widthOf(rightVal);
    const durationW = inPanel ? TRACE_DUR_COL_W + 1 : 0;
    if (inPanel) {
      text(frame, right - rightValW - 1 - widthOf(duration), y, duration, inks.panelMuted, rect);
    }

    const detailStart = left + 2 + idColW + 1;
    const detailRoom = Math.max(0, right - rightValW - durationW - detailStart - 1);
    if (detailRoom >= 4) {
      let detailStr = wk.summary || wk.status;
      if (wk.status === "tool" && wk.tool) {
        detailStr = wk.target ? `${wk.tool} ${wk.target}` : wk.tool;
      }
      text(
        frame,
        detailStart,
        y,
        truncate(detailStr, detailRoom),
        isWorking ? inks.panelSecondary : inks.panelMuted,
        rect,
      );
    }

    text(frame, right - widthOf(rightVal), y, rightVal, inks.panelMuted, rect);

    hits.push({
      x: rect.x,
      y,
      width: rect.columns,
      height: 1,
      onClick: () => onInspect(buildWorkerDetail(wk)),
    });
  }

  if (hud.workers.length > maxListed && workerRowsAvail >= 1) {
    text(frame, left, topY + 1 + maxListed, `+${hud.workers.length - maxListed} more`, inks.panelMuted, rect);
  }
};

const renderAdvisorCore = (
  frame: Frame,
  rect: Rect,
  hud: ComputedHud,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onInspect: (payload: DetailPayload) => void,
  spin: string,
  hasOrbSpace: boolean,
): void => {
  const orbGutter = hasOrbSpace ? 6 : 0;
  const left = rect.x + 2 + orbGutter;
  const right = rect.x + rect.columns - 2;
  const topY = inks.noColor ? rect.y + 1 : rect.y;
  const availRows = inks.noColor ? rect.rows - 2 : rect.rows;
  const active = hud.fableActive;

  const costStr = formatUsd(hud.fableCost);
  const costW = widthOf(costStr);
  let x = text(frame, left, topY, "◉", panelLayerInk(inks, "fable", active), rect);
  x = text(frame, x + 1, topY, "ADVISOR", active ? inks.panelBold : inks.panelSecondary, rect);

  const meta = active
    ? `${spin} ${hud.fableElapsedSec}s`
    : `×${hud.mcp.fableCalls} · ${formatDurationMs(hud.mcp.fableLastMs)}`;
  const metaRoom = Math.max(0, right - costW - x - 2);
  if (metaRoom >= 4) {
    text(
      frame,
      x + 1,
      topY,
      truncate(meta, metaRoom),
      active ? inks.panelFable : inks.panelMuted,
      rect,
    );
  }
  text(frame, right - costW, topY, costStr, active ? inks.panelBold : inks.panelSecondary, rect);

  if (availRows >= 2) {
    const effort = active ? hud.mcp.fableActiveEffort : hud.mcp.fableLastEffort;
    const filled = effortCount(effort);
    const pips = `${"▪".repeat(filled)}${"▫".repeat(5 - filled)}`;
    let ex = text(frame, left, topY + 1, pips, active ? inks.panelFable : inks.panelFableDim, rect);
    ex = text(frame, ex + 1, topY + 1, effort.toUpperCase(), inks.panelMuted, rect);

    const segs = parseFableSegments(hud.mcp.fableLastSummary).join(" ");
    const segRoom = Math.max(0, right - ex - 2);
    if (segs.length > 0 && segRoom >= 5) {
      const shown = truncate(segs, segRoom);
      text(frame, right - widthOf(shown), topY + 1, shown, inks.panelSecondary, rect);
    }
  }

  if (availRows >= 3) {
    const flowLine = active
      ? "thinking"
      : hud.mcp.fableInTokens > 0
        ? `ctx ${formatTokens(hud.mcp.fableInTokens)} → out ${formatTokens(hud.mcp.fableOutTokens)}`
        : `${shortModelName(DEFAULT_ADVISOR_MODEL)} · idle`;
    text(frame, left, topY + 2, truncate(flowLine, Math.max(6, right - left)), inks.panelFaint, rect);
  }

  hits.push({
    x: rect.x,
    y: rect.y,
    width: rect.columns,
    height: rect.rows,
    onClick: () => onInspect(buildAdvisorDetail(hud)),
  });
};

/**
 * Live Execution Trace Waterfall embedded directly inside the main Monitor view!
 * Each span renders a proportional pixel duration bar in its layer hue alongside status, summary, and cost.
 */
const TRACE_COST_COL_W = 8;
const TRACE_DUR_COL_W = 6;
const TRACE_RIGHT_RESERVED = TRACE_COST_COL_W + 1 + TRACE_DUR_COL_W + 1;

interface TraceDisplayRow {
  readonly kind: "group" | "item";
  readonly prefix: "" | "├─" | "└─";
  readonly ts: number;
  readonly layer: "lead" | "jev" | "astra" | "fable";
  readonly ok: boolean;
  readonly live: boolean;
  readonly glyph: string;
  readonly title: string;
  readonly durationMs: number | null;
  readonly costUsd: number;
  readonly estimated: boolean;
  readonly item: TraceItem | null;
}

const isLeadToolItem = (item: TraceItem): boolean =>
  item.layer === "lead" && !item.title.toLowerCase().startsWith("model") && !item.title.toLowerCase().startsWith("lead ");

const swarmGroupIdOf = (item: TraceItem): string | null => {
  if (item.layer !== "astra") {
    return null;
  }
  if ("id" in item.raw && typeof item.raw.id === "string" && item.raw.id.length > 0) {
    return item.raw.id;
  }
  return item.live ? "live-swarm" : null;
};

/**
 * Organizes newest-first traces into a clean visual hierarchy:
 * - Concurrent LEAD tools (live or finished within 400ms) group under `∥ N parallel` with `├─`/`└─`.
 * - Concurrent SWARM workers sharing a swarm group under `⊞ ∥ N swarm` with `├─`/`└─`.
 * - Single LEAD tool calls attach with `└─` to show child hierarchy beneath model turns.
 */
const buildHierarchicalTraceRows = (
  newestFirst: ReadonlyArray<TraceItem>,
): ReadonlyArray<TraceDisplayRow> => {
  const rows: Array<TraceDisplayRow> = [];
  let i = 0;

  while (i < newestFirst.length) {
    const cur = newestFirst[i]!;

    // 1) Parallel LEAD tool batch (2+ live tools or 2+ completed tools finishing together <= 400ms)
    if (isLeadToolItem(cur)) {
      let end = i + 1;
      while (end < newestFirst.length) {
        const next = newestFirst[end]!;
        if (!isLeadToolItem(next)) {
          break;
        }
        const sameLiveState = Boolean(cur.live) === Boolean(next.live);
        const closeInTime = Math.abs(cur.ts - next.ts) <= 400;
        if (sameLiveState && (cur.live || closeInTime)) {
          end += 1;
        } else {
          break;
        }
      }
      const batchSize = end - i;
      if (batchSize >= 2) {
        const batch = newestFirst.slice(i, end);
        const maxDur = batch.reduce<number | null>(
          (acc, it) => (it.durationMs !== null && (acc === null || it.durationMs > acc) ? it.durationMs : acc),
          null,
        );
        const sumCost = batch.reduce((s, it) => s + it.costUsd, 0);
        const allOk = batch.every((it) => it.ok);
        rows.push({
          kind: "group",
          prefix: "",
          ts: cur.ts,
          layer: "lead",
          ok: allOk,
          live: Boolean(cur.live),
          glyph: "∥",
          title: `${batchSize} parallel tools`,
          durationMs: maxDur,
          costUsd: sumCost,
          estimated: false,
          item: cur,
        });
        batch.forEach((it, idx) => {
          rows.push({
            kind: "item",
            prefix: idx === batch.length - 1 ? "└─" : "├─",
            ts: it.ts,
            layer: it.layer,
            ok: it.ok,
            live: Boolean(it.live),
            glyph: traceToolGlyph(it.layer, it.title),
            title: it.title,
            durationMs: it.durationMs,
            costUsd: it.costUsd,
            estimated: it.estimated,
            item: it,
          });
        });
        i = end;
        continue;
      }

      // Single LEAD tool call nested as child
      rows.push({
        kind: "item",
        prefix: "└─",
        ts: cur.ts,
        layer: cur.layer,
        ok: cur.ok,
        live: Boolean(cur.live),
        glyph: traceToolGlyph(cur.layer, cur.title),
        title: cur.title,
        durationMs: cur.durationMs,
        costUsd: cur.costUsd,
        estimated: cur.estimated,
        item: cur,
      });
      i += 1;
      continue;
    }

    // 2) Parallel SWARM workers sharing a swarm dispatch
    const swId = swarmGroupIdOf(cur);
    if (swId !== null) {
      let end = i + 1;
      while (end < newestFirst.length) {
        const next = newestFirst[end]!;
        if (swarmGroupIdOf(next) === swId && Boolean(cur.live) === Boolean(next.live)) {
          end += 1;
        } else {
          break;
        }
      }
      const batchSize = end - i;
      if (batchSize >= 2) {
        const batch = newestFirst.slice(i, end);
        const maxDur = batch.reduce<number | null>(
          (acc, it) => (it.durationMs !== null && (acc === null || it.durationMs > acc) ? it.durationMs : acc),
          null,
        );
        const sumCost = batch.reduce((s, it) => s + it.costUsd, 0);
        const allOk = batch.every((it) => it.ok);
        const anyEst = batch.some((it) => it.estimated);
        rows.push({
          kind: "group",
          prefix: "",
          ts: cur.ts,
          layer: "astra",
          ok: allOk,
          live: Boolean(cur.live),
          glyph: "∥",
          title: `${batchSize} parallel swarm`,
          durationMs: maxDur,
          costUsd: sumCost,
          estimated: anyEst,
          item: cur,
        });
        batch.forEach((it, idx) => {
          rows.push({
            kind: "item",
            prefix: idx === batch.length - 1 ? "└─" : "├─",
            ts: it.ts,
            layer: it.layer,
            ok: it.ok,
            live: Boolean(it.live),
            glyph: traceToolGlyph(it.layer, it.title),
            title: it.title,
            durationMs: it.durationMs,
            costUsd: it.costUsd,
            estimated: it.estimated,
            item: it,
          });
        });
        i = end;
        continue;
      }
    }

    // 3) Top-level span (LEAD model turn, JEV switch, ADVISOR counsel, single SWARM)
    rows.push({
      kind: "item",
      prefix: "",
      ts: cur.ts,
      layer: cur.layer,
      ok: cur.ok,
      live: Boolean(cur.live),
      glyph: traceToolGlyph(cur.layer, cur.title),
      title: cur.title,
      durationMs: cur.durationMs,
      costUsd: cur.costUsd,
      estimated: cur.estimated,
      item: cur,
    });
    i += 1;
  }

  return rows;
};

const traceBarWidth = (rect: Rect, inks: SurfaceInks): number => {
  if (inks.noColor || rect.columns < 72) return 0;
  return rect.columns >= 87 ? 8 : 6;
};

const drawWaterfallPixels = (
  surface: PixelSurface,
  rect: Rect,
  shown: ReadonlyArray<TraceDisplayRow>,
  inks: SurfaceInks,
): void => {
  const barW = traceBarWidth(rect, inks);
  if (!barW) return;
  const barLeft = rect.x + rect.columns - 2 - TRACE_RIGHT_RESERVED - barW;
  const maxDur = shown.reduce((max, row) => Math.max(max, row.durationMs ?? 0), 1_000);
  for (const [idx, row] of shown.entries()) {
    const py = (rect.y + idx) * 2 + 1;
    const ratio = row.durationMs !== null ? Math.max(0.08, row.durationMs / maxDur) : 0.12;
    const hue = row.ok ? layerColor(row.layer, true) : PALETTE.err;
    surface.pixelBar(barLeft, py, barW, ratio, hue);
  }
};

const renderWaterfallText = (
  frame: Frame,
  rect: Rect,
  shown: ReadonlyArray<TraceDisplayRow>,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onInspect: (payload: DetailPayload) => void,
  spin: string,
): void => {
  const pad = rect.columns < 52 ? 1 : 2;
  const left = rect.x + pad;
  const right = rect.x + rect.columns - pad;
  if (shown.length === 0) {
    text(frame, left, rect.y, "Waiting for live model and tool activity...", inks.panelFaint, rect);
    return;
  }
  const barW = traceBarWidth(rect, inks);
  const titleEnd = right - TRACE_RIGHT_RESERVED - (barW ? barW + 1 : 0);
  const durRightEdge = right - TRACE_COST_COL_W - 1;
  for (const [idx, row] of shown.entries()) {
    const y = rect.y + idx;
    const costStr = formatUsd(row.costUsd, row.estimated);
    const durStr = formatDurationMs(row.durationMs);
    const costW = widthOf(costStr);
    const durW = widthOf(durStr);

    let x = left + 2;
    if (row.prefix.length > 0) {
      x = text(frame, x, y, row.prefix, inks.panelFaint, rect);
    } else {
      const timeLabel = row.live ? "now  " : formatClock(row.ts).slice(3);
      x = text(frame, left, y, timeLabel, row.live ? inks.panelNeon : inks.panelFaint, rect);
    }
    const gap = row.prefix && rect.columns < 52 ? 0 : 1;
    x = text(frame, x + gap, y, row.glyph, panelLayerInk(inks, row.layer, true), rect);

    if (row.kind === "item") {
      x = text(
        frame,
        x + 1,
        y,
        row.live ? spin : row.ok ? "✓" : "✕",
        row.live ? panelLayerInk(inks, row.layer, true) : row.ok ? inks.panelOk : inks.panelErr,
        rect,
      );
    }

    const titleRoom = Math.max(6, titleEnd - (x + 1));
    const titleInk =
      row.kind === "group"
        ? panelLayerInk(inks, row.layer, true)
        : row.live
          ? inks.panelBold
          : inks.panelSecondary;
    text(frame, x + 1, y, truncate(row.title, titleRoom), titleInk, rect);

    text(frame, durRightEdge - durW, y, durStr, row.live ? inks.panelSecondary : inks.panelMuted, rect);
    text(frame, right - costW, y, costStr, inks.panelSecondary, rect);

    if (row.item) {
      const clicked = row.item;
      hits.push({
        x: rect.x,
        y,
        width: rect.columns,
        height: 1,
        onClick: () => onInspect(buildTraceItemDetail(clicked)),
      });
    }
  }
};

// ---------------------------------------------------------------------------
// Telemetry Spectrum + Proportional 4-Layer Context Share Ribbon + Hover
// ---------------------------------------------------------------------------

interface CurveHoverState {
  readonly left: number;
  readonly topRow: number;
  readonly width: number;
  readonly curveRows: number;
  readonly hoverCol: number;
  readonly hoverBucketIdx: number;
  readonly hoverCurvePy: number;
  readonly tipX: number;
  readonly tipY: number;
}

const contextLayers = (hud: ComputedHud): ReadonlyArray<{
  layer: TraceItem["layer"];
  weight: number;
  color: number;
  cost: string;
}> => [
  { layer: "lead", weight: hud.neonCtxTokens || hud.neonUsage.input_tokens || 0, color: PALETTE.neon, cost: formatUsd(hud.neonCost) },
  { layer: "jev", weight: hud.mcp.jevInTokens, color: PALETTE.jev, cost: formatUsd(hud.jevCost) },
  { layer: "astra", weight: hud.mcp.astraInTokens, color: PALETTE.astra, cost: formatUsd(hud.astraCost, hud.astraCostEstimated) },
  { layer: "fable", weight: hud.mcp.fableInTokens, color: PALETTE.fable, cost: formatUsd(hud.fableCost) },
];

const drawTelemetrySpectrumPixels = (
  frame: Frame,
  surface: PixelSurface,
  rect: Rect,
  hud: ComputedHud,
  reducedMotion: boolean,
  layers: ReturnType<typeof contextLayers>,
): CurveHoverState | null => {
  const left = rect.x + 2;
  const width = Math.min(surface.heights.length, rect.columns - 4);
  if (width < 10 || rect.rows < 5) return null;
  surface.segmentedBar(left, (rect.y + 1) * 2 + 1, width, layers);

  const hasLanes = rect.rows >= 7;
  const laneRows = hasLanes ? 2 : 0;
  const curveTopRow = rect.y + 2;
  const curveRows = Math.max(2, rect.rows - 2 - laneRows);
  const pyTop = curveTopRow * 2;
  const pyHeight = curveRows * 2;
  const buckets = hud.mcp.buckets;

  let maxVal = 0.05;
  const rawSeries: Array<number> = buckets.map((b) => {
    const hitScore = (b.leadHits + b.jevHits * 0.8 + b.astraHits * 1.4 + b.fableHits * 1.8) * 0.25;
    const val = b.costDelta * 2.5 + hitScore;
    if (val > maxVal) {
      maxVal = val;
    }
    return val;
  });

  const sampleBucket = (x: number): number => {
    if (rawSeries.length === 0) {
      return 0;
    }
    const pos = (x / Math.max(1, width - 1)) * (rawSeries.length - 1);
    const i0 = Math.floor(pos);
    const i1 = Math.min(rawSeries.length - 1, i0 + 1);
    const frac = pos - i0;
    const v0 = rawSeries[i0] ?? 0;
    const v1 = rawSeries[i1] ?? v0;
    return v0 + (v1 - v0) * frac;
  };

  for (let x = 0; x < width; x += 1) {
    const val = sampleBucket(x);
    const norm = Math.max(0, Math.min(1, val / maxVal));
    surface.heights[x] = pyTop + pyHeight - 0.5 - norm * (pyHeight - 1.5);
  }

  surface.areaCurve(left, pyTop, width, pyHeight, 0x5ab8db, 0.36, Math.min(8, width >> 2));

  if (hasLanes) {
    const laneTopPy = (curveTopRow + curveRows) * 2;
    const laneColors = [PALETTE.neon, PALETTE.jev, PALETTE.astra, PALETTE.fable];
    for (let lane = 0; lane < 4; lane += 1) {
      const py = laneTopPy + lane;
      surface.block(left, py, left + width, py + 1, mixRgb(PALETTE.panel, PALETTE.hairline, 0.45));
      for (let x = 0; x < width; x += 1) {
        const bIdx = Math.min(
          buckets.length - 1,
          Math.floor((x / Math.max(1, width)) * buckets.length),
        );
        const b = buckets[bIdx];
        if (!b) {
          continue;
        }
        const hitsCount =
          lane === 0
            ? b.leadHits
            : lane === 1
              ? b.jevHits
              : lane === 2
                ? b.astraHits
                : b.fableHits;
        if (hitsCount > 0) {
          surface.dot(left + x, py, laneColors[lane] ?? PALETTE.neon, Math.min(1, 0.5 + hitsCount * 0.25));
        }
      }
    }
  }

  if (hud.anyActive && !reducedMotion) {
    const edgePy = surface.heights[width - 1] ?? pyTop + pyHeight - 1;
    surface.glow(left + width - 1, edgePy, 3.2, PALETTE.neon, 0.55, {
      left,
      top: pyTop,
      right: left + width,
      bottom: pyTop + pyHeight,
    });
  }

  const px = frame.pointer.x;
  const pyCell = frame.pointer.y;
  const localCol = px - left;
  if (
    localCol >= 0 &&
    localCol < width &&
    pyCell >= curveTopRow &&
    pyCell < curveTopRow + curveRows + laneRows
  ) {
    const bIdx = Math.min(
      buckets.length - 1,
      Math.max(0, Math.floor((localCol / Math.max(1, width)) * buckets.length)),
    );
    const curvePy = surface.heights[localCol] ?? pyTop + pyHeight - 1;
    surface.glow(left + localCol, curvePy, 3, 0xffffff, 0.4, {
      left,
      top: pyTop,
      right: left + width,
      bottom: pyTop + pyHeight,
    });
    const tipW = Math.min(26, Math.max(18, width - 2));
    const tipX =
      localCol + tipW + 3 <= width
        ? left + localCol + 2
        : Math.max(left, left + localCol - tipW - 1);
    const tipY = curveTopRow;
    surface.block(tipX, tipY * 2, tipX + tipW, (tipY + 3) * 2, PALETTE.raised);
    return {
      left,
      topRow: curveTopRow,
      width,
      curveRows,
      hoverCol: localCol,
      hoverBucketIdx: bIdx,
      hoverCurvePy: curvePy,
      tipX,
      tipY,
    };
  }

  return null;
};

const renderTelemetrySpectrumText = (
  frame: Frame,
  surface: PixelSurface,
  rect: Rect,
  hud: ComputedHud,
  hover: CurveHoverState | null,
  total: number,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onJumpTrace: () => void,
): void => {
  const left = rect.x + 2;
  const right = rect.x + rect.columns - 2;
  const topY = rect.y;
  const hx = text(frame, left, topY, "CONTEXT FLOW", inks.panelBold, rect);
  const summary = [
    `${formatTokens(total)} tok`,
    hud.burnRatePerMin === null ? "" : `$${hud.burnRatePerMin.toFixed(2)}/m`,
    hud.tokensPerSec === null ? "" : `${hud.tokensPerSec} tok/s`,
  ].filter(Boolean).reduce((line, stat) => {
    const next = line ? `${line} · ${stat}` : stat;
    return widthOf(next) < right - hx ? next : line;
  }, "");
  text(frame, right - widthOf(summary), topY, summary, inks.panelSecondary, rect);

  if (inks.noColor && rect.rows >= 2) {
    const vals = hud.mcp.buckets.map(
      (b) => b.costDelta * 10 + b.leadHits + b.jevHits + b.astraHits + b.fableHits,
    );
    drawSparkline(
      frame,
      { x: left, y: topY + 1, columns: Math.max(6, right - left), rows: 1 },
      vals,
      { style: inks.panelBold },
    );
  }

  // Timeline event markers directly on the spectrum curve: coral `✕` on errors, bright `◆` on >= $1 spikes
  if (!inks.noColor && rect.rows >= 5) {
    const curveW = Math.min(surface.heights.length, rect.columns - 4);
    const buckets = hud.mcp.buckets;
    if (curveW >= 10 && buckets.length > 0) {
      let lastMarkedX = -4;
      for (let bIdx = 0; bIdx < buckets.length; bIdx += 1) {
        const b = buckets[bIdx];
        if (!b || (b.errHits === 0 && b.costDelta < 1.0)) {
          continue;
        }
        const col = Math.min(
          curveW - 1,
          Math.floor(((bIdx + 0.5) / buckets.length) * curveW),
        );
        if (col - lastMarkedX < 3) {
          continue;
        }
        const curvePy = surface.heights[col] ?? (rect.y + 2) * 2;
        const markRow = Math.max(rect.y + 2, Math.min(rect.y + rect.rows - 2, curvePy >> 1));
        if (b.errHits > 0) {
          surface.mark(frame, left + col, markRow, 0x2715, PALETTE.err);
          lastMarkedX = col;
        } else if (b.costDelta >= 1.0) {
          surface.mark(frame, left + col, markRow, 0x25c6, PALETTE.astra);
          lastMarkedX = col;
        }
      }
    }
  }

  if (hover && !inks.noColor) {
    for (let r = hover.topRow; r < hover.topRow + hover.curveRows; r += 1) {
      surface.mark(frame, hover.left + hover.hoverCol, r, 0x2502, 0x6f7f99);
    }
    surface.mark(frame, hover.left + hover.hoverCol, hover.hoverCurvePy >> 1, 0x25cf, 0xffffff);

    const b = hud.mcp.buckets[hover.hoverBucketIdx];
    if (b) {
      const tipW = Math.min(26, Math.max(18, hover.width - 2));
      for (let r = hover.tipY; r < hover.tipY + 3; r += 1) {
        for (let c = hover.tipX; c < hover.tipX + tipW; c += 1) {
          setCell(frame.cells, c, r, 0x20, inks.raised);
        }
      }
      const activeLayers: Array<string> = [];
      if (b.leadHits > 0) {
        activeLayers.push("◆");
      }
      if (b.jevHits > 0) {
        activeLayers.push("⟐");
      }
      if (b.astraHits > 0) {
        activeLayers.push("⊞");
      }
      if (b.fableHits > 0) {
        activeLayers.push("◉");
      }
      const tipClip: Rect = { x: hover.tipX, y: hover.tipY, columns: tipW, rows: 3 };
      text(frame, hover.tipX + 1, hover.tipY, formatClock(b.startMs), inks.raisedMuted, tipClip);
      text(
        frame,
        hover.tipX + 1,
        hover.tipY + 1,
        `delta ${formatUsd(b.costDelta)}`,
        inks.raisedBold,
        tipClip,
      );
      text(
        frame,
        hover.tipX + 1,
        hover.tipY + 2,
        activeLayers.length > 0 ? `layers ${activeLayers.join(" ")}` : "quiet bucket",
        inks.raisedSecondary,
        tipClip,
      );
    }
  }

  hits.push({
    x: rect.x,
    y: rect.y,
    width: rect.columns,
    height: rect.rows,
    onClick: onJumpTrace,
  });
};

const renderWorkerChips = (
  frame: Frame,
  rect: Rect,
  workers: ReadonlyArray<WorkerState>,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  onInspect: (payload: DetailPayload) => void,
): void => {
  let x = rect.x + 2;
  const right = rect.x + rect.columns - 2;
  const chipWidth = workers.reduce((sum, wk) => sum + widthOf(wk.id) + 2, 0);
  const gap = chipWidth + (workers.length - 1) * 2 <= right - x ? 2 : 1;
  for (const [index, wk] of workers.entries()) {
    const remaining = workers.length - index - 1;
    const reserve = remaining ? gap + widthOf(`+${remaining}`) : 0;
    const { glyph, ink } = workerStatus(wk, inks, "●");
    const label = `${glyph} ${wk.id}`;
    const width = widthOf(label);
    if (x + width + reserve > right) {
      text(frame, x, rect.y, `+${remaining + 1}`, inks.panelMuted, rect);
      break;
    }
    text(frame, x, rect.y, label, ink, rect);
    hits.push({ x, y: rect.y, width, height: 1, onClick: () => onInspect(buildWorkerDetail(wk)) });
    x += width + gap;
  }
};

const renderUnifiedLivePanel = (
  frame: Frame,
  surface: PixelSurface,
  rect: Rect,
  hud: ComputedHud,
  store: HudStore,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  reducedMotion: boolean,
  onInspect: (payload: DetailPayload) => void,
  spin: string,
): void => {
  drawSlabFrame(frame, surface, rect, PALETTE.border, false, inks);
  const border = inks.noColor ? 1 : 0;
  const topY = rect.y + border;
  const right = rect.x + rect.columns - 2;
  const mode = store.panelMode;
  const hasChips = mode === "traces" && (hud.astraActive || hud.workers.length > 0) && rect.rows >= 8;
  const body: Rect = {
    ...rect, y: topY + 1, rows: rect.rows - 2 * border - 1,
  };
  const traceRect = hasChips ? { ...body, y: body.y + 1, rows: body.rows - 1 } : body;
  const layers = mode === "flow" ? contextLayers(hud) : [];
  const breakdown = rect.rows >= 10;
  const spectrum = { ...body, rows: body.rows - (breakdown ? 4 : 0) };
  let hover: CurveHoverState | null = null;
  let shown: ReadonlyArray<TraceDisplayRow> = [];
  let status = `${hud.mcp.bucketWindowLabel} spectrum`;
  let statusInk = inks.panelSecondary;
  if (mode === "traces") {
    const rows = buildHierarchicalTraceRows([...hud.unifiedTraces].reverse());
    const maxOffset = Math.max(0, rows.length - traceRect.rows);
    const offset = Math.max(0, Math.min(store.traceScrollOffset, maxOffset));
    store.traceScrollOffset = offset;
    shown = rows.slice(offset, offset + traceRect.rows);
    const count = hud.unifiedTraces.length;
    status = String(count);
    if (offset > 0) {
      status = `↑ +${offset} · ${count}`;
      statusInk = inks.panelAstra;
    } else if (rows.some((row) => row.live)) {
      status = `● live · ${count}`;
      statusInk = inks.panelNeon;
    }
    drawWaterfallPixels(surface, traceRect, shown, inks);
  } else if (mode === "swarm") {
    status = formatUsd(hud.astraCost, hud.astraCostEstimated);
  } else if (!inks.noColor) {
    hover = drawTelemetrySpectrumPixels(frame, surface, spectrum, hud, reducedMotion, layers);
  }
  if (!inks.noColor) {
    surface.flush(frame, rect);
    surface.flushEdges(frame);
  }

  const running = hud.astraThinkingCount + hud.astraToolCount;
  const swarmLabel = hud.workers.length ? `SWARM ${running}/${hud.workers.length}` : "SWARM";
  const tabs: ReadonlyArray<readonly [HudStore["panelMode"], string, number]> = [
    ["traces", "TRACES", inks.raisedBold],
    ["swarm", swarmLabel, inks.panelAstra],
    ["flow", "FLOW", inks.panelNeon],
  ];
  let x = rect.x + 1;
  for (const [id, label, activeInk] of tabs) {
    const pill = ` ${label} `;
    const width = widthOf(pill);
    text(frame, x, topY, pill, mode === id ? activeInk : inks.panelMuted, rect);
    hits.push({ x, y: topY, width, height: 1, onClick: () => { store.panelMode = id; } });
    x += width;
  }
  const statusWidth = widthOf(status);
  if (right - statusWidth >= x) {
    text(frame, right - statusWidth, topY, status, statusInk, rect);
    if (mode === "traces") {
      hits.push({ x: right - statusWidth, y: topY, width: statusWidth, height: 1,
        onClick: () => { store.traceScrollOffset = 0; } });
    }
  }
  if (mode === "traces") {
    if (hasChips) renderWorkerChips(frame, body, hud.workers, inks, hits, onInspect);
    renderWaterfallText(frame, traceRect, shown, inks, hits, onInspect, spin);
  } else if (mode === "swarm") {
    renderSwarmUnits(frame, rect, hud, inks, hits, onInspect, spin, true);
  } else {
    const total = layers.reduce((sum, layer) => sum + layer.weight, 0);
    renderTelemetrySpectrumText(frame, surface, spectrum, hud, hover, total, inks, hits, () => {
      store.panelMode = "traces";
      store.traceScrollOffset = 0;
    });
    if (breakdown) {
      for (const [idx, { layer, weight, cost }] of layers.entries()) {
        const y = spectrum.y + spectrum.rows + idx;
        const pct = Math.round(weight * 100 / Math.max(1, total));
        const label = `${layerGlyph(layer)} ${layerTitle(layer)}`;
        text(frame, rect.x + 2, y, label, panelLayerInk(inks, layer, true), body);
        const tokens = `${formatTokens(weight)} tok`;
        text(frame, right - 16 - widthOf(tokens), y, tokens, inks.panelSecondary, body);
        text(frame, right - 14, y, `${pct}%`.padStart(4), inks.panelMuted, body);
        text(frame, right - widthOf(cost), y, cost, inks.panelPrimary, body);
      }
    }
  }
};

// ---------------------------------------------------------------------------
// 4 Responsive Layout Compositors
// ---------------------------------------------------------------------------

export const renderMonitorView = (
  frame: Frame,
  rect: Rect,
  layout: LayoutMode,
  hud: ComputedHud,
  store: HudStore,
  motion: MonitorMotion,
  inks: SurfaceInks,
  hits: Array<HitRegion>,
  reducedMotion: boolean,
  onInspect: (payload: DetailPayload) => void,
  onStageRect?: (stage: Rect | null) => void,
  onTraceRect?: (trace: Rect | null) => void,
  showcase = false,
): void => {
  const surface = motion.surface;
  if (!inks.noColor) {
    surface.reset(frame.rect.columns, frame.rect.rows, PALETTE.ground);
  } else {
    paint(frame, rect, inks.ground);
  }

  const spin = reducedMotion ? "●" : SPINNER[Math.floor(motion.stageTime / 90) % SPINNER.length] ?? "⠋";
  const stageLayout = resolveStageLayout(hud);
  const { target } = stageLayout;
  const advance = (spring: Spring, value: number) =>
    store.frozen ? spring.value : stepSpring(spring, value, frame, reducedMotion);
  const ctxVal = advance(motion.ctxRatio, hud.neonCtxRatio);
  const advisorApproach = advance(motion.advisorApproach, Number(target.engaged));
  const advisorPos: readonly [number, number, number] = [
    advance(motion.advisorX, target.wx),
    advance(motion.advisorY, target.wy),
    advance(motion.advisorZ, target.wz) + advisorLift(advisorApproach),
  ];
  const jevVals = [0, 1, 2, 3].map((i) =>
    stepSpring(motion.jevBars[i]!, hud.mcp.jevLastBars[i]?.prob ?? 0, frame, reducedMotion),
  );
  onStageRect?.(null);
  onTraceRect?.(null);
  if (showcase || layout === "wide" || (layout === "sidebar" && rect.rows >= 20)) {
    const inner = showcase ? rect : { ...rect, x: rect.x + 1, columns: rect.columns - 2 };
    const tracesVisible = !showcase && (store.showTraces ?? layout !== "wide");
    let stageRect = inner;
    let panelRect: Rect | null = null;
    if (tracesVisible && layout === "wide") {
      const panelW = Math.max(48, Math.round(inner.columns * 0.44));
      stageRect = { ...inner, columns: inner.columns - panelW - 1 };
      panelRect = { ...inner, x: inner.x + inner.columns - panelW, columns: panelW };
    } else if (tracesVisible) {
      const stageH = Math.max(17, Math.min(34, Math.floor(inner.rows * 0.58)));
      stageRect = { ...inner, rows: Math.min(stageH, inner.rows - 10) };
      const y = stageRect.y + stageRect.rows + 1;
      panelRect = { ...inner, y, rows: inner.y + inner.rows - y };
    }
    let anchors = null;
    if (!inks.noColor) {
      onStageRect?.(stageRect);
      anchors = drawIsoHierarchyPixels(
        surface, motion.overlay, stageRect, hud, ctxVal, jevVals, motion.stageTime,
        store.isoYawDeg, reducedMotion, frame.pointer, motion.isoParticles, showcase, advisorApproach,
        advisorPos, stageLayout,
      );
      surface.flush(frame, stageRect);
      motion.overlay.flush(frame, surface);
    } else {
      drawSlabFrame(frame, surface, stageRect, PALETTE.neon, hud.anyActive, inks);
    }
    if (anchors) {
      renderIsoHierarchyOverlay(
        frame,
        stageRect,
        hud,
        anchors,
        inks,
        hits,
        spin,
        (layer) => {
          if (layer === "lead") {
            onInspect(buildLeadDetail(hud));
          } else if (layer === "jev") {
            onInspect(buildRouteDetail(hud));
          } else if (layer === "fable") {
            onInspect(buildAdvisorDetail(hud));
          } else if (hud.workers[0]) {
            onInspect(buildWorkerDetail(hud.workers[0]));
          } else {
            onInspect({
              title: "SWARM idle",
              subtitle: "Astra 6.3 Worktree Swarm",
              layer: "astra",
              summaryRows: [
                ["Status", "idle"],
                ["Workers", "0"],
                ["Cost", "$0.00"],
              ],
              jsonBody: JSON.stringify({ status: "idle", workers: [] }, null, 2),
            });
          }
        },
        (wk) => onInspect(buildWorkerDetail(wk)),
        showcase,
        surface,
        (path, touchedBy) => onInspect({
          title: basename(path),
          subtitle: "System Output Artifact",
          layer: "lead",
          summaryRows: [
            ["Path", path],
            ["Source", touchedBy],
            ["Total Changes", `${hud.modifiedFiles.length} files`],
          ],
          jsonBody: JSON.stringify({
            path,
            openPrs: openPrsForHierarchy(hud.activeSessionPrs ?? hud.prs).map(pr => pr.key),
            contributors: touchedBy.split(" · "),
            relatedTraces: artifactTraces(hud, path),
          }, null, 2),
        }),
        (pr) => onInspect(buildPrDetail(pr)),
      );
    } else {
      renderLeadCore(frame, stageRect, hud, ctxVal, inks, hits, onInspect, spin);
    }

    if (panelRect) {
      if (store.panelMode === "traces") onTraceRect?.(panelRect);
      renderUnifiedLivePanel(frame, surface, panelRect, hud, store, inks, hits, reducedMotion, onInspect, spin);
    }
    return;
  }

  // -------------------- LAYOUT 3: STRIP (Bottom Dock Bar) --------------------
  if (layout === "strip") {
    const inner: Rect = { x: rect.x + 1, y: rect.y, columns: rect.columns - 2, rows: rect.rows };
    const [leadRect, routeRect, swarmRect, advisorRect] = split(inner, "columns", [-3, -2, -3, -2], 1);
    if (!leadRect || !routeRect || !swarmRect || !advisorRect) {
      return;
    }

    if (!inks.noColor) {
      drawSlabFrame(frame, surface, leadRect, PALETTE.neon, hud.neonPhase !== "idle", inks);
      drawSlabFrame(frame, surface, routeRect, PALETTE.jev, hud.jevActive, inks);
      drawSlabFrame(frame, surface, swarmRect, PALETTE.astra, hud.astraActive, inks);
      drawSlabFrame(frame, surface, advisorRect, PALETTE.fable, hud.fableActive, inks);

      const barW = Math.max(8, leadRect.columns - 4);
      const ctxRow = Math.min(leadRect.y + leadRect.rows - 1, leadRect.y + 3);
      surface.pixelBar(leadRect.x + 2, ctxRow * 2 + 1, barW, ctxVal, PALETTE.neon, {
        innerRatio: hud.neonCachePct / 100,
        innerColor: PALETTE.ok,
      });

      surface.flush(frame, rect);
    } else {
      drawSlabFrame(frame, surface, leadRect, PALETTE.neon, hud.neonPhase !== "idle", inks);
      drawSlabFrame(frame, surface, routeRect, PALETTE.jev, hud.jevActive, inks);
      drawSlabFrame(frame, surface, swarmRect, PALETTE.astra, hud.astraActive, inks);
      drawSlabFrame(frame, surface, advisorRect, PALETTE.fable, hud.fableActive, inks);
    }

    renderLeadCore(frame, leadRect, hud, ctxVal, inks, hits, onInspect, spin);
    renderMagiRoute(frame, routeRect, hud, jevVals, inks, hits, onInspect, spin);
    renderSwarmUnits(frame, swarmRect, hud, inks, hits, onInspect, spin);
    renderAdvisorCore(frame, advisorRect, hud, inks, hits, onInspect, spin, false);
    return;
  }

  // -------------------- LAYOUT 4: COMPACT (Narrow / Tiny Pane) --------------------
  const inner: Rect = { x: rect.x + 1, y: rect.y, columns: Math.max(24, rect.columns - 2), rows: rect.rows };
  const ledgerRows = Math.min(4, inner.rows);
  const ledgerRect: Rect = { x: inner.x, y: inner.y, columns: inner.columns, rows: ledgerRows };
  const extraRows = inner.rows - ledgerRows - 1;
  const focusRect: Rect | null =
    extraRows >= 3
      ? { x: inner.x, y: inner.y + ledgerRows + 1, columns: inner.columns, rows: extraRows }
      : null;

  const focusedLayer =
    store.compactFocus ??
    (hud.astraActive
      ? "astra"
      : hud.fableActive
        ? "fable"
        : hud.jevActive
          ? "jev"
          : "lead");

  if (!inks.noColor) {
    surface.chamferPanel(ledgerRect, PALETTE.panel, { groundColor: PALETTE.ground });
    if (focusRect) {
      drawSlabFrame(frame, surface, focusRect, layerColor(focusedLayer, true), true, inks);
      if (focusedLayer === "lead" && focusRect.rows >= 4) {
        surface.pixelBar(
          focusRect.x + 2,
          (focusRect.y + 3) * 2 + 1,
          Math.max(6, focusRect.columns - 4),
          ctxVal,
          PALETTE.neon,
          { innerRatio: hud.neonCachePct / 100, innerColor: PALETTE.ok },
        );
      }
    }
    surface.flush(frame, rect);
  } else {
    paint(frame, ledgerRect, inks.panel);
    if (focusRect) {
      drawSlabFrame(frame, surface, focusRect, layerColor(focusedLayer, true), true, inks);
    }
  }

  const ledgerEntries: ReadonlyArray<{
    readonly id: "lead" | "jev" | "astra" | "fable";
    readonly active: boolean;
    readonly metric: string;
    readonly cost: string;
  }> = [
    {
      id: "lead",
      active: hud.neonPhase !== "idle",
      metric: hud.neonPhase !== "idle" ? hud.neonPhase : `ctx ${formatTokens(hud.neonCtxTokens)}`,
      cost: formatUsd(hud.neonCost),
    },
    {
      id: "jev",
      active: hud.jevActive,
      metric: hud.jevActive ? `${spin} route` : hud.mcp.jevCalls > 0 ? `${formatDurationMs(hud.mcp.jevLastMs)} ×${hud.mcp.jevCalls}` : "standby",
      cost: formatUsd(hud.jevCost),
    },
    {
      id: "astra",
      active: hud.astraActive,
      metric: hud.workers.length > 0 ? `${hud.astraDoneCount}/${hud.workers.length} ${hud.astraWallSec}` : "standby",
      cost: formatUsd(hud.astraCost, hud.astraCostEstimated),
    },
    {
      id: "fable",
      active: hud.fableActive,
      metric: hud.fableActive ? `${spin} ${hud.fableElapsedSec}s` : hud.mcp.fableCalls > 0 ? `×${hud.mcp.fableCalls}` : "standby",
      cost: formatUsd(hud.fableCost),
    },
  ];

  ledgerEntries.slice(0, ledgerRows).forEach((entry, idx) => {
    const y = ledgerRect.y + idx;
    const isFocus = focusedLayer === entry.id;
    const right = ledgerRect.x + ledgerRect.columns - 2;
    const costW = widthOf(entry.cost);
    let x = text(
      frame,
      ledgerRect.x + 1,
      y,
      isFocus ? "›" : " ",
      isFocus ? inks.panelNeon : inks.panelFaint,
      ledgerRect,
    );
    x = text(
      frame,
      x,
      y,
      layerGlyph(entry.id),
      panelLayerInk(inks, entry.id, entry.active || isFocus),
      ledgerRect,
    );
    x = text(
      frame,
      x + 1,
      y,
      layerTitle(entry.id).padEnd(7),
      entry.active ? inks.panelBold : inks.panelSecondary,
      ledgerRect,
    );
    const metricRoom = Math.max(0, right - costW - x - 2);
    if (metricRoom >= 4) {
      text(frame, x + 1, y, truncate(entry.metric, metricRoom), inks.panelMuted, ledgerRect);
    }
    text(
      frame,
      right - costW,
      y,
      entry.cost,
      entry.active ? inks.panelBold : inks.panelSecondary,
      ledgerRect,
    );

    const entryId = entry.id;
    hits.push({
      x: ledgerRect.x,
      y,
      width: ledgerRect.columns,
      height: 1,
      onClick: () => {
        store.compactFocus = entryId;
      },
    });
  });

  if (focusRect) {
    if (focusedLayer === "lead") {
      renderLeadCore(frame, focusRect, hud, ctxVal, inks, hits, onInspect, spin);
    } else if (focusedLayer === "jev") {
      renderMagiRoute(frame, focusRect, hud, jevVals, inks, hits, onInspect, spin);
    } else if (focusedLayer === "astra") {
      renderSwarmUnits(frame, focusRect, hud, inks, hits, onInspect, spin);
    } else {
      renderAdvisorCore(frame, focusRect, hud, inks, hits, onInspect, spin, false);
    }
  }
};
