import type { HudEvent } from "./hud-events.ts";
import { pushEventToStore } from "./data.ts";
import type { HudStore, LiveFxSession, PrCandidate, SessionLogSnapshot } from "./types.ts";

const DEMO_SESSION_ID = "demo-mission-01";
const DEMO_PID = 42042;

export const seedDemoStore = (store: HudStore, nowMs: number): void => {
  const session: LiveFxSession = {
    id: DEMO_SESSION_ID,
    title: "fx-hud v2 Mission Telemetry",
    workspaceRoot: "/workspace/fx-hud",
    model: "anthropic/claude-sonnet-5.6",
    state: "working",
    pid: DEMO_PID,
    createdAtMs: nowMs - 240_000,
    updatedAtMs: nowMs,
    agents: [
      {
        id: "demo-ag-scout",
        name: "scout",
        model: "openai/gpt-6.3-astra-fast",
        state: "working",
        tool: "grep_files",
      },
    ],
  };

  const secondarySession: LiveFxSession = {
    id: "demo-monitor-02",
    title: "CPU monitor tests",
    workspaceRoot: "/workspace/tuitop",
    model: "anthropic/claude-sonnet-5.6",
    state: "idle",
    pid: 42099,
    createdAtMs: nowMs - 900_000,
    updatedAtMs: nowMs - 65_000,
    agents: [],
  };

  store.liveSessions = [session, secondarySession];
  store.activeSessionId = DEMO_SESSION_ID;
  store.rexSessionLabel = "fx-hud-v2";
  store.lastPollOkMs = nowMs;

  const prCandidates = [
    {
      number: 42, kind: "output", source: "LEAD gh pr create", state: "OPEN",
      title: "Coherent 2-pane HUD and rigid 3D stage", headRefName: "rdc/hud-coherence",
      ciPassed: 4, seen: nowMs - 15_000,
    },
    {
      number: 37, kind: "reference", source: "subagent:scout gh pr view", state: "MERGED",
      title: "Braille overlay sub-pixel renderer", headRefName: "rdc/braille-overlay",
      ciPassed: 3, seen: nowMs - 78_000,
    },
  ].map((pr): PrCandidate => {
    const owner = "rchasman";
    const repo = "fx-hud";
    const url = `https://github.com/${owner}/${repo}/pull/${pr.number}`;
    store.prCache.set(url, {
      status: "ready", error: null, updatedAtMs: nowMs, nextFetchAfterMs: Infinity,
      metadata: {
        url, number: pr.number, title: pr.title, state: pr.state, isDraft: false,
        headRefName: pr.headRefName, baseRefName: "main", reviewDecision: "APPROVED",
        ciStatus: "pass", ciPassed: pr.ciPassed, ciTotal: pr.ciPassed, ciFailed: 0, ciPending: 0,
      },
    });
    return {
      owner, repo, url, key: `${owner}/${repo}#${pr.number}`, number: pr.number,
      kind: pr.kind === "output" ? "output" : "reference", source: pr.source,
      firstSeenTs: pr.seen, lastSeenTs: pr.seen,
    };
  });

  const leadSnap: SessionLogSnapshot = {
    prCandidates,
    mtimeMs: nowMs,
    size: 48_000,
    model: "anthropic/claude-sonnet-5.6",
    fastMode: true,
    effort: "high",
    usage: {
      input_tokens: 18_420_000,
      output_tokens: 142_600,
      cache_read_tokens: 16_940_000,
      cache_write_tokens: 0,
      reasoning_tokens: 48_200,
    },
    costUsd: 12.64,
    phase: "tool",
    phaseSinceMs: nowMs - 14_000,
    activeTool: "edit_file",
    activeToolTarget: "iso-stage.ts",
    activeTools: [
      { id: "demo-t1", name: "edit_file", target: "iso-stage.ts", ts: nowMs - 2_200 },
      { id: "demo-t2", name: "grep_files", target: "BrailleOverlay", ts: nowMs - 1_400 },
      { id: "demo-t3", name: "shell", target: "npm test", ts: nowMs - 900 },
    ],
    turnNumber: 14,
    lastContextTokens: 486_000,
    recentTools: [
      "glob_files",
      "read_file",
      "grep_files",
      "web_fetch",
      "toolbox",
      "write_file",
      "shell",
      "edit_file",
    ],
    modifiedFiles: [
      "/workspace/fx-hud/src/iso-stage.ts",
      "/workspace/fx-hud/src/views/monitor-view.ts",
      "/workspace/fx-hud/src/views/detail-dialog.ts",
    ],
    leadSpans: [
      {
        id: "demo-lead-tool-1",
        ts: nowMs - 19_000,
        kind: "tool",
        ok: true,
        title: "shell npm test",
        target: "npm test",
        durationMs: 1_420,
        costUsd: 0,
      },
      {
        id: "demo-lead-mc-1",
        ts: nowMs - 14_500,
        kind: "model",
        ok: true,
        title: "model tool_calls",
        target: "ctx 486k",
        durationMs: 6_840,
        tokensIn: 486_000,
        tokensOut: 1_240,
        costUsd: 0.142,
      },
    ],
    tokensPerSec: 181,
    burnRatePerMin: 0.62,
    turnsTo80Pct: 18,
  };

  const secondarySnap: SessionLogSnapshot = {
    mtimeMs: nowMs - 65_000,
    size: 12_000,
    model: "anthropic/claude-sonnet-5.6",
    fastMode: true,
    effort: "auto",
    usage: {
      input_tokens: 4_120_000,
      output_tokens: 34_100,
      cache_read_tokens: 3_620_000,
      cache_write_tokens: 0,
      reasoning_tokens: 12_400,
    },
    costUsd: 3.18,
    phase: "idle",
    phaseSinceMs: nowMs - 65_000,
    activeTool: null,
    activeToolTarget: null,
    activeTools: [],
    turnNumber: 6,
    lastContextTokens: 194_000,
    recentTools: ["read_file", "grep_files", "shell"],
    modifiedFiles: [],
    prCandidates: [],
    leadSpans: [],
    tokensPerSec: null,
    burnRatePerMin: null,
    turnsTo80Pct: null,
  };

  store.sessionCache.set(DEMO_SESSION_ID, leadSnap);
  store.sessionCache.set(secondarySession.id, secondarySnap);

  store.sessionCache.set("demo-ag-scout", {
    mtimeMs: nowMs, size: 8_400, model: "openai/gpt-6.3-astra-fast", fastMode: true, effort: "medium",
    phase: "tool", phaseSinceMs: nowMs - 1_100, activeTool: "grep_files", activeToolTarget: "BrailleOverlay",
    activeTools: [{ id: "demo-scout-t1", name: "grep_files", target: "BrailleOverlay", ts: nowMs - 1_100 }],
    recentTools: ["read_file", "grep_files"], modifiedFiles: [], turnNumber: 1, lastContextTokens: 42_000,
    costUsd: 0.18, usage: { input_tokens: 42_000, output_tokens: 1_150, cache_read_tokens: 28_000 },
    leadSpans: [
      { id: "demo-scout-model", kind: "model", turn: 1, ts: nowMs - 3_000, ok: true,
        title: "model tool_calls", target: "ctx 42k", durationMs: 1_700, costUsd: 0.18 },
      { id: "demo-scout-read", kind: "tool", turn: 1, toolName: "read_file", ts: nowMs - 1_800, ok: true,
        title: "read_file src/iso-stage.ts", target: "src/iso-stage.ts", durationMs: 430, costUsd: 0 },
    ],
    tokensPerSec: null, burnRatePerMin: null, turnsTo80Pct: null,
  });

  const toolPair = (worker_id: string, tool: string, target: string, agoMs: number, duration_ms: number): HudEvent[] => {
    const ts = nowMs - agoMs;
    const start: HudEvent = {
      ts, fx_pid: DEMO_PID, cwd: session.workspaceRoot, layer: "astra", id: "demo-swarm-1",
      worker_id, tool, target, call_id: `demo-${worker_id}-${tool}`, event: "tool_start",
    };
    return [start, { ...start, event: "tool_end", ts: ts + duration_ms, duration_ms, ok: true }];
  };

  const historyEvents: ReadonlyArray<HudEvent> = [
    {
      ts: nowMs - 185_000,
      fx_pid: DEMO_PID,
      layer: "jev",
      event: "done",
      id: "demo-jev-1",
      cwd: session.workspaceRoot,
      model: "typesafe-ai/jev",
      duration_ms: 268,
      usage: { input_tokens: 842, output_tokens: 118 },
      cost_usd: 0.000031,
      summary: "[choice] lane=advisor_first",
      prob: 0.78,
      bars: [
        { label: "advisor_first", prob: 0.78, kind: "choice", winner: true },
        { label: "swarm", prob: 0.22, kind: "choice", winner: false },
        { label: "high_risk_ui", prob: 0.84, kind: "noul", winner: true },
      ],
      ok: true,
    },
    {
      ts: nowMs - 155_000,
      fx_pid: DEMO_PID,
      layer: "fable",
      event: "done",
      id: "demo-fable-1",
      cwd: session.workspaceRoot,
      model: "claude-opus-5-6",
      effort: "high",
      duration_ms: 48_200,
      usage: { input_tokens: 24_800, cache_write_tokens: 4_200, output_tokens: 11_642, reasoning_tokens: 7_805 },
      cost_usd: 0.486,
      summary: "11642 out · 7805 thk",
      ok: true,
    },
    {
      ts: nowMs - 95_000,
      fx_pid: DEMO_PID,
      layer: "jev",
      event: "done",
      id: "demo-jev-2",
      cwd: session.workspaceRoot,
      model: "typesafe-ai/jev",
      duration_ms: 241,
      usage: { input_tokens: 724, output_tokens: 109 },
      cost_usd: 0.000029,
      summary: "[noul] needs_worktree_isolation",
      prob: 0.91,
      bars: [
        { label: "worktree_isolation", prob: 0.91, kind: "noul", winner: true },
        { label: "deterministic_gates", prob: 0.88, kind: "noul", winner: true },
        { label: "swarm", prob: 0.83, kind: "choice", winner: true },
        { label: "inline", prob: 0.17, kind: "choice", winner: false },
      ],
      ok: true,
    },
    {
      ts: nowMs - 44_000,
      fx_pid: DEMO_PID,
      layer: "astra",
      event: "start",
      id: "demo-swarm-1",
      cwd: session.workspaceRoot,
      model: "openai/gpt-6.3-astra",
      tier: "fast",
      ultrafast: false,
      worker_count: 5,
      summary: "pixel,layout,trace,rex,tests",
    },
    ...toolPair("pixel", "read_file", "src/pixel-engine.ts", 43_000, 260),
    ...toolPair("pixel", "edit_file", "src/pixel-engine.ts", 40_000, 570),
    ...toolPair("pixel", "verify", "node --test", 37_000, 2_740),
    {
      ts: nowMs - 34_000,
      fx_pid: DEMO_PID,
      layer: "astra",
      event: "done",
      id: "demo-swarm-1",
      worker_id: "pixel",
      cwd: session.workspaceRoot,
      model: "openai/gpt-6.3-astra",
      tier: "fast",
      ultrafast: false,
      duration_ms: 9_820,
      usage: { input_tokens: 112_400, output_tokens: 3_240, cache_read_tokens: 82_000 },
      cost_usd: 1.124,
      cost_estimated: true,
      summary: "verified",
      ok: true,
    },
    {
      ts: nowMs - 28_000,
      fx_pid: DEMO_PID,
      layer: "astra",
      event: "done",
      id: "demo-swarm-1",
      worker_id: "layout",
      cwd: session.workspaceRoot,
      model: "openai/gpt-6.3-astra",
      tier: "fast",
      ultrafast: false,
      duration_ms: 15_410,
      usage: { input_tokens: 162_800, output_tokens: 4_810, cache_read_tokens: 121_000 },
      cost_usd: 1.385,
      cost_estimated: true,
      summary: "verified",
      ok: true,
    },
    ...toolPair("trace", "grep_files", "TraceItem", 15_000, 310),
    {
      ts: nowMs - 12_000,
      fx_pid: DEMO_PID,
      layer: "astra",
      event: "tool_start",
      id: "demo-swarm-1",
      worker_id: "trace",
      cwd: session.workspaceRoot,
      model: "openai/gpt-6.3-astra",
      tier: "fast",
      tool: "edit_file",
      target: "src/views/trace-view.ts",
    },
    {
      ts: nowMs - 8_000,
      fx_pid: DEMO_PID,
      layer: "astra",
      event: "tool_start",
      id: "demo-swarm-1",
      worker_id: "tests",
      cwd: session.workspaceRoot,
      model: "openai/gpt-6.3-astra",
      tier: "fast",
      tool: "verify",
      target: "node --test test/fx-hud.test.ts",
    },
    {
      ts: nowMs - 5_000,
      fx_pid: DEMO_PID,
      layer: "astra",
      event: "progress",
      id: "demo-swarm-1",
      worker_id: "rex",
      cwd: session.workspaceRoot,
      model: "openai/gpt-6.3-astra",
      tier: "fast",
      summary: "thinking",
    },
    {
      ts: nowMs - 4_000,
      fx_pid: DEMO_PID,
      layer: "fable",
      event: "start",
      id: "demo-fable-live",
      cwd: session.workspaceRoot,
      model: "claude-opus-5-6",
      effort: "high",
      summary: "Reviewing pixel curve anti-aliasing",
    },
  ];

  for (const ev of historyEvents) {
    pushEventToStore(store, ev, nowMs, false);
  }
};

export const stepDemoStore = (store: HudStore, stepIndex: number, nowMs: number): void => {
  store.lastPollOkMs = nowMs;
  const phaseMod = stepIndex % 6;
  const cached = store.sessionCache.get(DEMO_SESSION_ID);
  if (cached) {
    const nextPhase = phaseMod < 2 ? "thinking" : phaseMod < 4 ? "tool" : "writing";
    const tools = ["read_file", "edit_file", "shell", "grep_files", "toolbox"];
    const nextTool = nextPhase === "tool" ? tools[stepIndex % tools.length] ?? "shell" : null;
    const demoParallelTools =
      nextPhase === "tool"
        ? [
            { id: `demo-live-a-${stepIndex}`, name: nextTool ?? "shell", target: "iso-stage.ts", ts: nowMs - 1_200 },
            { id: `demo-live-b-${stepIndex}`, name: "read_file", target: "monitor-view.ts", ts: nowMs - 700 },
            ...(stepIndex % 2 === 0
              ? [{ id: `demo-live-c-${stepIndex}`, name: "grep_files", target: "TraceItem", ts: nowMs - 400 }]
              : []),
          ]
        : [];
    store.sessionCache.set(DEMO_SESSION_ID, {
      ...cached,
      mtimeMs: nowMs,
      phase: nextPhase,
      phaseSinceMs: nowMs - (stepIndex % 9) * 1_000,
      activeTool: nextTool,
      activeTools: demoParallelTools,
      costUsd: cached.costUsd + 0.04,
      lastContextTokens: Math.min(920_000, cached.lastContextTokens + 1_800),
      recentTools: nextTool ? [...cached.recentTools.slice(-7), nextTool] : cached.recentTools,
    });
  }

  if (phaseMod === 0) {
    pushEventToStore(
      store,
      {
        ts: nowMs,
        fx_pid: DEMO_PID,
        layer: "jev",
        event: "start",
        id: `demo-jev-live-${stepIndex}`,
        cwd: "/workspace/fx-hud",
        model: "typesafe-ai/jev",
        summary: "route (3 tasks)",
      },
      nowMs,
      true,
    );
  } else if (phaseMod === 1) {
    const p1 = 0.68 + ((stepIndex * 7) % 28) / 100;
    const p2 = 0.22 + ((stepIndex * 11) % 30) / 100;
    pushEventToStore(
      store,
      {
        ts: nowMs,
        fx_pid: DEMO_PID,
        layer: "jev",
        event: "done",
        id: `demo-jev-live-${stepIndex - 1}`,
        cwd: "/workspace/fx-hud",
        model: "typesafe-ai/jev",
        duration_ms: 215 + (stepIndex * 37) % 140,
        cost_usd: 0.000034,
        summary: "[choice] lane=swarm",
        prob: p1,
        bars: [
          { label: "worktree_safe", prob: Math.min(0.97, p1 + 0.08), kind: "noul", winner: true },
          { label: "needs_advisor", prob: p2, kind: "noul", winner: false },
          { label: "swarm", prob: p1, kind: "choice", winner: true },
          { label: "inline", prob: Math.max(0.03, 1 - p1), kind: "choice", winner: false },
        ],
        ok: true,
      },
      nowMs,
      true,
    );
  } else if (phaseMod === 2 || phaseMod === 3) {
    pushEventToStore(
      store,
      {
        ts: nowMs,
        fx_pid: DEMO_PID,
        layer: "astra",
        event: phaseMod === 2 ? "tool_start" : "tool_end",
        call_id: `demo-verify-${stepIndex - phaseMod}`,
        ok: phaseMod === 3 ? true : undefined,
        id: "demo-swarm-1",
        worker_id: "rex",
        cwd: "/workspace/fx-hud",
        model: "openai/gpt-6.3-astra",
        tier: "fast",
        tool: "verify",
        target: "node --test test/fx-hud.test.ts",
      },
      nowMs,
      true,
    );
  } else if (phaseMod === 4) {
    pushEventToStore(
      store,
      {
        ts: nowMs,
        fx_pid: DEMO_PID,
        layer: "fable",
        event: "done",
        id: `demo-fable-${stepIndex}`,
        cwd: "/workspace/fx-hud",
        model: "claude-opus-5-6",
        effort: "high",
        duration_ms: 21_400,
        cost_usd: 0.214,
        summary: "4120 out · 2890 thk · cache",
        ok: true,
      },
      nowMs,
      true,
    );
  } else if (phaseMod === 5) {
    pushEventToStore(
      store,
      {
        ts: nowMs,
        fx_pid: DEMO_PID,
        layer: "fable",
        event: "start",
        id: `demo-fable-next-${stepIndex}`,
        cwd: "/workspace/fx-hud",
        model: "claude-opus-5-6",
        effort: "xhigh",
        summary: "Validating responsive breakpoints",
      },
      nowMs,
      true,
    );
  }
};
