import { existsSync, openSync, readFileSync, readSync, closeSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
  computeUsageCost,
  HUD_EVENTS_PATH,
  type HudEvent,
  type HudLayer,
  type JevBar,
  type JevLaneCounts,
  type TokenUsage,
  type WorkerTier,
} from "./hud-events.ts";
import { areChangesRelevant, classifyMcpPrText, classifyShellPrCommand, extractPrUrlsFromText, mergePrCandidates } from "./pr-enrichment.ts";
import type {
  PrCandidate,
  PrItem,
  ActiveToolInfo,
  BusParticle,
  ChildSessionLink,
  CliOptions,
  ComputedHud,
  HudStore,
  LeadSpanRecord,
  LiveFxSession,
  LiveSubagent,
  NeonPhase,
  ScopedMcpState,
  SessionLogSnapshot,
  TelemetryBucket,
  TraceItem,
  WorkerState,
} from "./types.ts";

const SESSIONS_V2_DIR = join(homedir(), ".fx", "sessions", "v2");
export const sessionDirectory = (id: string): string | null => {
  if (!id || id === "." || id === ".." || basename(id) !== id) return null;
  return join(SESSIONS_V2_DIR, id);
};

const MAX_AGENT_DEPTH = 8;
const NEON_CONTEXT_WINDOW = 1_000_000;
const DEFAULT_LEAD_MODEL = "anthropic/claude-sonnet-5.6";
export const DEFAULT_ADVISOR_MODEL = "claude-opus-5-6";
const HYDRATE_MAX_BYTES = 262_144;
const MAX_STORED_EVENTS = 5_000;
const TRIMMED_EVENTS_SIZE = Math.floor(MAX_STORED_EVENTS * 0.8);
const BUCKET_COUNT = 48;
const RETURN_WINDOW_MS = 3_200;
export const inReturnWindow = (doneAt: number, now: number) => doneAt > 0 && now - doneAt < RETURN_WINDOW_MS;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const isString = (v: unknown): v is string => typeof v === "string";
export const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export const createInitialStore = (opts: CliOptions): HudStore => ({
  scope: "active",
  followTabs: opts.follow,
  pinnedSessionId: null,
  dockSide: opts.dock,
  activeTab: "monitor",
  isoYawDeg: 0,
  isoAutoOrbit: false,
  showTraces: null,
  panelMode: "traces",
  compactFocus: null,
  collapsedTraceUids: new Set(),
  traceScrollOffset: 0,
  frozen: false,
  helpOpen: false,
  detail: null,
  copyFeedbackUntilMs: 0,

  lastFollowMoveAt: 0,
  lastWindowId: null,
  clearedAtMs: 0,
  eventsOffset: 0,
  eventsMtimeMs: 0,
  eventsIno: 0,
  eventsRemainder: "",
  malformedLines: 0,

  focusedBlockId: null,
  focusedPid: null,
  focusedName: null,
  focusedCwd: null,
  rexSessionLabel: null,
  lastPollOkMs: 0,
  lastSwappedAt: 0,

  liveSessions: [],
  activeSessionId: null,
  sessionCache: new Map(),
  prCache: new Map(),
  allEvents: [],
  particles: [],
  nextParticleId: 1,
  seenParticleEventKeys: new Set(),
});

const parseJevBars = (raw: unknown): ReadonlyArray<JevBar> => {
  if (!Array.isArray(raw)) {
    return [];
  }
  const bars: Array<JevBar> = [];
  for (const item of raw) {
    if (!isRecord(item) || !isString(item.label) || !isNumber(item.prob)) {
      continue;
    }
    const kind = item.kind;
    if (kind !== "choice" && kind !== "noul" && kind !== "score") {
      continue;
    }
    bars.push({
      label: item.label,
      prob: item.prob,
      kind,
      winner: typeof item.winner === "boolean" ? item.winner : undefined,
    });
  }
  return bars;
};

const parseUsage = (raw: unknown): TokenUsage | undefined => {
  if (!isRecord(raw)) {
    return undefined;
  }
  return {
    input_tokens: isNumber(raw.input_tokens) ? raw.input_tokens : undefined,
    output_tokens: isNumber(raw.output_tokens) ? raw.output_tokens : undefined,
    cache_read_tokens: isNumber(raw.cache_read_tokens) ? raw.cache_read_tokens : undefined,
    cache_write_tokens: isNumber(raw.cache_write_tokens) ? raw.cache_write_tokens : undefined,
    reasoning_tokens: isNumber(raw.reasoning_tokens) ? raw.reasoning_tokens : undefined,
  };
};

const parseTier = (raw: unknown, ultrafast?: boolean): WorkerTier => {
  if (raw === "standard" || raw === "fast" || raw === "ultrafast") {
    return raw;
  }
  return ultrafast === false ? "fast" : "ultrafast";
};

export const cleanJevName = (raw: string): string => {
  const choiceMatch = raw.match(/^\[choice\]\s*[^=]+=(.+)$/);
  if (choiceMatch && choiceMatch[1]) {
    return choiceMatch[1].trim();
  }
  const noulMatch = raw.match(/^\[noul\]\s*(.+)$/);
  if (noulMatch && noulMatch[1]) {
    return noulMatch[1].trim();
  }
  const scoreMatch = raw.match(/^\[score\]\s*(.+)$/);
  if (scoreMatch && scoreMatch[1]) {
    return scoreMatch[1].trim();
  }
  return raw;
};

export const parseHudEvent = (parsed: unknown): HudEvent | null => {
  if (!isRecord(parsed) || !isNumber(parsed.ts) || !isString(parsed.id)) {
    return null;
  }
  const layer = parsed.layer;
  if (layer !== "jev" && layer !== "fable" && layer !== "astra") {
    return null;
  }
  const event = parsed.event;
  if (
    event !== "start" &&
    event !== "progress" &&
    event !== "tool_start" &&
    event !== "tool_end" &&
    event !== "done" &&
    event !== "error"
  ) {
    return null;
  }
  const bars = parseJevBars(parsed.bars);
  const lanes = parsed.jev_lanes;
  const mode = parsed.jev_mode;
  const ultrafast = typeof parsed.ultrafast === "boolean" ? parsed.ultrafast : undefined;
  return {
    ts: parsed.ts,
    fx_pid: isNumber(parsed.fx_pid) ? parsed.fx_pid : undefined,
    layer,
    event,
    id: parsed.id,
    call_id: isString(parsed.call_id) ? parsed.call_id : undefined,
    session_id: isString(parsed.session_id) ? parsed.session_id : undefined,
    jev_mode: mode === "route" || mode === "batch" || mode === "evaluate" ? mode : undefined,
    jev_high_risk: typeof parsed.jev_high_risk === "boolean" ? parsed.jev_high_risk : undefined,
    jev_risk_prob: isNumber(parsed.jev_risk_prob) ? parsed.jev_risk_prob : undefined,
    jev_batch_total: isNumber(parsed.jev_batch_total) ? parsed.jev_batch_total : undefined,
    jev_batch_ok: isNumber(parsed.jev_batch_ok) ? parsed.jev_batch_ok : undefined,
    jev_lanes: isRecord(lanes) && isNumber(lanes.inline) && isNumber(lanes.swarm) && isNumber(lanes.advisor)
      ? { inline: lanes.inline, swarm: lanes.swarm, advisor: lanes.advisor }
      : undefined,
    cwd: isString(parsed.cwd) ? parsed.cwd : undefined,
    model: isString(parsed.model) ? parsed.model : undefined,
    duration_ms: isNumber(parsed.duration_ms) ? parsed.duration_ms : undefined,
    cost_usd: isNumber(parsed.cost_usd) ? parsed.cost_usd : undefined,
    cost_estimated: typeof parsed.cost_estimated === "boolean" ? parsed.cost_estimated : undefined,
    usage: parseUsage(parsed.usage),
    summary: isString(parsed.summary) ? parsed.summary : undefined,
    detail: isString(parsed.detail) ? parsed.detail : undefined,
    prob: isNumber(parsed.prob) ? parsed.prob : undefined,
    bars: bars.length > 0 ? bars : undefined,
    effort: isString(parsed.effort) ? parsed.effort : undefined,
    worker_id: isString(parsed.worker_id) ? parsed.worker_id : undefined,
    worker_count: isNumber(parsed.worker_count) ? parsed.worker_count : undefined,
    tool: isString(parsed.tool) ? parsed.tool : undefined,
    target: isString(parsed.target) ? parsed.target : undefined,
    ok: typeof parsed.ok === "boolean" ? parsed.ok : undefined,
    ultrafast,
    tier: parsed.tier === "standard" || parsed.tier === "fast" || parsed.tier === "ultrafast"
      ? parsed.tier
      : undefined,
  };
};

const parseLiveAgents = (raw: unknown, depth = 0): LiveSubagent[] => {
  if (!Array.isArray(raw) || depth >= MAX_AGENT_DEPTH) return [];
  return raw.filter(isRecord).map((ag) => ({
    id: isString(ag.id) ? ag.id : "",
    name: isString(ag.name) ? ag.name : "agent",
    model: [ag.saved_model, ag.model].find(isString) ?? "",
    state: isString(ag.state) ? ag.state : "idle",
    tool: isString(ag.tool) ? ag.tool : undefined,
    address: isString(ag.address) ? ag.address : undefined,
    agents: parseLiveAgents(ag.agents, depth + 1),
  }));
};

export const parseLiveSessions = (raw: unknown): ReadonlyArray<LiveFxSession> => {
  if (!isRecord(raw) || !Array.isArray(raw.sessions)) {
    return [];
  }
  const sessions: Array<LiveFxSession> = [];
  for (const item of raw.sessions) {
    if (!isRecord(item) || !isString(item.id)) {
      continue;
    }
    sessions.push({
      id: item.id,
      title: isString(item.title) && item.title.trim().length > 0 ? item.title.trim() : item.id,
      workspaceRoot: isString(item.workspace_root) ? item.workspace_root : "",
      model: isString(item.saved_model) ? item.saved_model : DEFAULT_LEAD_MODEL,
      state: isString(item.state) ? item.state : "idle",
      pid: isNumber(item.pid) ? item.pid : null,
      createdAtMs: isNumber(item.created_at_ms) ? item.created_at_ms : 0,
      updatedAtMs: isNumber(item.updated_at_ms) ? item.updated_at_ms : 0,
      agents: parseLiveAgents(item.agents),
    });
  }
  return sessions.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
};

export const spawnParticleForEvent = (
  store: HudStore,
  ev: HudEvent,
  nowMs: number,
  animateAllowed: boolean,
): void => {
  if (!animateAllowed) {
    return;
  }
  // Only animate fresh events (within 4 seconds of now) so startup hydration does not flood particles.
  if (Math.abs(nowMs - ev.ts) > 4_000) {
    return;
  }
  const key = `${ev.id}:${ev.event}:${ev.worker_id ?? ""}:${ev.ts}`;
  if (store.seenParticleEventKeys.has(key)) {
    return;
  }
  store.seenParticleEventKeys.add(key);
  if (store.seenParticleEventKeys.size > 400) {
    const trimmed = Array.from(store.seenParticleEventKeys).slice(-200);
    store.seenParticleEventKeys = new Set(trimmed);
  }

  let direction: "out" | "return" | null = null;
  let durationMs = 750;
  let intensity = 1.0;

  if (ev.event === "start" || ev.event === "tool_start") {
    direction = "out";
    durationMs = ev.layer === "jev" ? 460 : 720;
    intensity = ev.event === "start" ? 1.0 : 0.72;
  } else if (ev.event === "done" || ev.event === "error") {
    direction = "return";
    durationMs = 820;
    intensity = 1.0;
  }

  if (!direction) {
    return;
  }

  // Coalesce rapid bursts on the same layer and direction into one brighter particle.
  const existingIdx = store.particles.findIndex(
    (p) => p.layer === ev.layer && p.direction === direction && nowMs - p.bornMs < 130,
  );
  if (existingIdx >= 0) {
    const existing = store.particles[existingIdx];
    if (existing) {
      store.particles[existingIdx] = {
        ...existing,
        intensity: Math.min(1.5, existing.intensity + 0.25),
      };
    }
    return;
  }

  store.particles.push({
    id: store.nextParticleId,
    layer: ev.layer,
    direction,
    bornMs: nowMs,
    durationMs,
    intensity,
  });
  store.nextParticleId += 1;
  if (store.particles.length > 24) {
    store.particles = store.particles.slice(-24);
  }
};

export const pruneParticles = (store: HudStore, nowMs: number): void => {
  if (store.particles.length === 0) {
    return;
  }
  store.particles = store.particles.filter((p) => nowMs - p.bornMs <= p.durationMs);
};

export const pushEventToStore = (
  store: HudStore,
  ev: HudEvent,
  nowMs: number,
  animateAllowed: boolean,
): void => {
  store.allEvents.push(ev);
  if (store.allEvents.length > MAX_STORED_EVENTS) {
    let excess = store.allEvents.length - TRIMMED_EVENTS_SIZE;
    store.allEvents = store.allEvents.filter(({ event }) => {
      if (excess === 0 || event === "start" || event === "done" || event === "error") return true;
      excess -= 1;
      return false;
    }).slice(-TRIMMED_EVENTS_SIZE);
  }
  spawnParticleForEvent(store, ev, nowMs, animateAllowed);
};

/**
 * Incremental offset + inode tailer for `events.jsonl`.
 * Hydrates at most the last 256 KB on startup, carries incomplete trailing lines across reads,
 * resets cleanly on truncation or log rotation, and counts malformed lines without throwing.
 */
export const ingestNewEvents = (
  store: HudStore,
  nowMs: number,
  options?: { readonly eventsPath?: string; readonly animateAllowed?: boolean },
): boolean => {
  const filePath = options?.eventsPath ?? HUD_EVENTS_PATH;
  const animateAllowed = options?.animateAllowed ?? true;
  if (!existsSync(filePath)) {
    return false;
  }
  try {
    const info = statSync(filePath);
    const rotated = store.eventsIno !== 0 && info.ino !== store.eventsIno;
    const truncated = info.size < store.eventsOffset;
    if (rotated || truncated) {
      store.eventsOffset = 0;
      store.eventsRemainder = "";
      store.allEvents = [];
    }

    // Initial hydration: clamp very large files to tail window so startup stays sub-millisecond.
    if (store.eventsIno === 0 && info.size > HYDRATE_MAX_BYTES) {
      store.eventsOffset = info.size - HYDRATE_MAX_BYTES;
    }

    store.eventsIno = info.ino;
    if (info.size === store.eventsOffset && info.mtimeMs === store.eventsMtimeMs) {
      return false;
    }

    const bytesToRead = Math.max(0, info.size - store.eventsOffset);
    if (bytesToRead === 0) {
      store.eventsMtimeMs = info.mtimeMs;
      return false;
    }

    const fd = openSync(filePath, "r");
    const buffer = Buffer.allocUnsafe(bytesToRead);
    let readBytes = 0;
    try {
      readBytes = readSync(fd, buffer, 0, bytesToRead, store.eventsOffset);
    } finally {
      closeSync(fd);
    }

    const hadInitialSkip = store.eventsOffset > 0 && store.allEvents.length === 0 && store.eventsRemainder.length === 0;
    store.eventsOffset += readBytes;
    store.eventsMtimeMs = info.mtimeMs;

    let chunk = store.eventsRemainder + buffer.subarray(0, readBytes).toString("utf8");
    if (hadInitialSkip) {
      const firstNewline = chunk.indexOf("\n");
      if (firstNewline >= 0) {
        chunk = chunk.slice(firstNewline + 1);
      }
    }

    const lastNewline = chunk.lastIndexOf("\n");
    if (lastNewline < 0) {
      store.eventsRemainder = chunk;
      return false;
    }

    const completeText = chunk.slice(0, lastNewline);
    store.eventsRemainder = chunk.slice(lastNewline + 1);

    let added = false;
    for (const rawLine of completeText.split("\n")) {
      const trimmed = rawLine.trim();
      if (trimmed.length === 0) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const ev = parseHudEvent(parsed);
        if (ev) {
          pushEventToStore(store, ev, nowMs, animateAllowed);
          added = true;
        } else {
          store.malformedLines += 1;
        }
      } catch {
        store.malformedLines += 1;
      }
    }
    return added;
  } catch {
    return false;
  }
};

const toolArguments = (data: Record<string, unknown>): Record<string, unknown> => {
  if (isString(data.arguments_json)) {
    try {
      const parsed: unknown = JSON.parse(data.arguments_json);
      if (isRecord(parsed)) return parsed;
    } catch {
      // A running tool can have partial arguments.
    }
  }
  return {};
};

const extractToolTarget = (toolName: string, parsed: Record<string, unknown>): string => {
  if ((toolName === "grep_files" || toolName === "glob_files") && isString(parsed.pattern) && parsed.pattern.trim().length > 0) {
    return parsed.pattern.trim();
  }
  if (isString(parsed.path) && parsed.path.trim().length > 0) {
    return basename(parsed.path.trim()) || parsed.path.trim();
  }
  if (isString(parsed.command) && parsed.command.trim().length > 0) {
    const firstLine = parsed.command.trim().split("\n")[0] ?? "";
    return firstLine.length > 36 ? `${firstLine.slice(0, 35)}…` : firstLine;
  }
  if (isString(parsed.pattern) && parsed.pattern.trim().length > 0) {
    return parsed.pattern.trim();
  }
  if (isString(parsed.url) && parsed.url.trim().length > 0) {
    return parsed.url.replace(/^https?:\/\//, "");
  }
  if (isString(parsed.run) && parsed.run.trim().length > 0) {
    return parsed.run.trim();
  }
  if (isString(parsed.open) && parsed.open.trim().length > 0) {
    return parsed.open.trim();
  }
  if (isString(parsed.search) && parsed.search.trim().length > 0) {
    return parsed.search.trim();
  }
  if (isString(parsed.query) && parsed.query.trim().length > 0) {
    return parsed.query.trim();
  }
  if (toolName === "subagent" && isString(parsed.agent)) {
    return parsed.agent;
  }
  return "";
};

const prMentions = (text: string, ts: number, source: string, kind: PrCandidate["kind"]): ReadonlyArray<PrCandidate> =>
  extractPrUrlsFromText(text).map((pr) => ({ ...pr, source, kind, firstSeenTs: ts, lastSeenTs: ts }));

export const readSessionLog = (
  sessionId: string,
  fallbackModel: string,
  liveState: string,
  cache: Map<string, SessionLogSnapshot>,
  logPathOverride?: string,
): SessionLogSnapshot | null => {
  const directory = sessionDirectory(sessionId);
  if (!directory) return null;
  const logPath = logPathOverride ?? join(directory, "log.jsonl");
  if (!existsSync(logPath)) {
    return cache.get(sessionId) ?? null;
  }
  try {
    const info = statSync(logPath);
    const cached = cache.get(sessionId);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      if (liveState !== "working" && cached.phase !== "idle") {
        const idleSnap: SessionLogSnapshot = {
          ...cached,
          phase: "idle",
          activeTool: null,
          activeToolTarget: null,
          activeTools: [],
        };
        cache.set(sessionId, idleSnap);
        return idleSnap;
      }
      return cached;
    }

    const content = readFileSync(logPath, "utf8");
    const lines = content.split("\n");
    let model = fallbackModel;
    let fastMode = fallbackModel === "google/gemini-4-neon";
    let effort = "auto";
    let usage: TokenUsage = {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      reasoning_tokens: 0,
    };

    const runningTools = new Map<string, { readonly name: string; readonly target: string; readonly ts: number }>();
    const callCommands = new Map<string, { toolName: string; command: string }>();
    const mentions: PrCandidate[] = [];
    const recentTools: Array<string> = [];
    const modifiedFilesMap = new Map<string, number>();
    const childSessionsMap = new Map<string, ChildSessionLink>();
    const leadSpans: Array<LeadSpanRecord> = [];
    const modelCalls: Array<{
      readonly ts: number;
      readonly elapsedMs: number;
      readonly ctxTokens: number;
      readonly outTokens: number;
    }> = [];
    const usageSamples: Array<{ readonly ts: number; readonly costUsd: number }> = [];

    let lastItemType = "";
    let lastItemTs = info.mtimeMs;
    let turnNumber = 0;
    let lastContextTokens = 0;

    for (const line of lines) {
      if (line.length === 0) {
        continue;
      }
      const relevant =
        line.includes('"child_spawned"') ||
        line.includes('"child_finished"') ||
        line.includes('"snapshot"') ||
        line.includes('"usage"') ||
        line.includes('"prefs"') ||
        line.includes('"tool_running"') ||
        line.includes('"tool_call"') ||
        line.includes("github.com/") ||
        line.includes('"tool_result"') ||
        line.includes('"assistant_running"') ||
        line.includes('"turn_end"') ||
        line.includes('"type":"user"') ||
        line.includes('"type":"steering"') ||
        line.includes('"type":"model_call"');
      if (!relevant) {
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isRecord(parsed)) {
          continue;
        }
        const ts = isNumber(parsed.ts) ? parsed.ts : info.mtimeMs;
        if (isNumber(parsed.turn) && parsed.turn > turnNumber) {
          turnNumber = parsed.turn;
        }
        const turn = isNumber(parsed.turn) ? parsed.turn : undefined;
        if (parsed.kind === "snapshot" && isRecord(parsed.state) && Array.isArray(parsed.state.children)) {
          for (const child of parsed.state.children.filter(isRecord)) {
            if (!isString(child.id)) continue;
            const previous = childSessionsMap.get(child.id);
            const spawn = isRecord(child.spawn_data) ? child.spawn_data : {};
            childSessionsMap.set(child.id, {
              childId: child.id,
              name: previous?.name ?? (isString(spawn.agent) ? spawn.agent : child.id),
              profile: previous?.profile ?? (isString(spawn.profile) ? spawn.profile : undefined),
              workId: previous?.workId ?? (isString(child.work_id) ? child.work_id : undefined),
              spawnedAt: previous?.spawnedAt ?? (isNumber(child.spawned_at) ? child.spawned_at : 0),
              finishedAt: previous?.finishedAt ?? (isNumber(child.finished_at) ? child.finished_at : undefined),
              outcome: previous?.outcome ?? (isString(child.outcome) ? child.outcome : undefined),
            });
          }
        } else if (parsed.kind === "child_spawned" && isString(parsed.child)) {
          const data = isRecord(parsed.data) ? parsed.data : {};
          childSessionsMap.set(parsed.child, {
            childId: parsed.child,
            name: isString(data.agent) ? data.agent : parsed.child,
            profile: isString(data.profile) ? data.profile : undefined,
            workId: isString(parsed.work_id) ? parsed.work_id : undefined,
            spawnedAt: ts,
          });
        } else if (parsed.kind === "child_finished" && isString(parsed.child)) {
          const previous = childSessionsMap.get(parsed.child);
          childSessionsMap.set(parsed.child, {
            childId: parsed.child,
            name: previous?.name ?? parsed.child,
            profile: previous?.profile,
            workId: previous?.workId,
            spawnedAt: previous?.spawnedAt ?? 0,
            finishedAt: ts,
            outcome: isString(parsed.outcome) ? parsed.outcome : previous?.outcome,
          });
        } else if (parsed.kind === "set" && isString(parsed.key)) {
          if (parsed.key === "usage" && isRecord(parsed.value)) {
            usage = {
              input_tokens: isNumber(parsed.value.input_tokens) ? parsed.value.input_tokens : 0,
              output_tokens: isNumber(parsed.value.output_tokens) ? parsed.value.output_tokens : 0,
              cache_read_tokens: isNumber(parsed.value.cache_read_tokens) ? parsed.value.cache_read_tokens : 0,
              cache_write_tokens: isNumber(parsed.value.cache_write_tokens) ? parsed.value.cache_write_tokens : 0,
              reasoning_tokens: isNumber(parsed.value.reasoning_tokens) ? parsed.value.reasoning_tokens : 0,
            };
            const snapCost = computeUsageCost(model, usage, { fast: fastMode }).costUsd;
            usageSamples.push({ ts, costUsd: snapCost });
          } else if (parsed.key === "prefs" && isRecord(parsed.value)) {
            if (isString(parsed.value.model)) {
              model = parsed.value.model;
            }
            if (typeof parsed.value.fast_mode === "boolean") {
              fastMode = parsed.value.fast_mode;
            }
            if (isString(parsed.value.effort) && parsed.value.effort.trim().length > 0) {
              effort = parsed.value.effort.trim();
            }
          }
        } else if (parsed.kind === "item" && isString(parsed.type)) {
          lastItemType = parsed.type;
          lastItemTs = ts;
          const data = isRecord(parsed.data) ? parsed.data : undefined;
          if (parsed.type === "model_call" && data) {
            const inTok = isNumber(data.input_tokens) ? data.input_tokens : 0;
            const outTok = isNumber(data.output_tokens) ? data.output_tokens : 0;
            const cacheRead = isNumber(data.cache_read_tokens) ? data.cache_read_tokens : 0;
            const elapsed = isNumber(data.elapsed_ms) ? data.elapsed_ms : null;
            if (inTok > 0) {
              lastContextTokens = inTok;
            }
            if (elapsed !== null && elapsed > 0) {
              modelCalls.push({
                ts,
                elapsedMs: elapsed,
                ctxTokens: inTok,
                outTokens: outTok,
              });
            }
            const callModel = isString(data.model) ? data.model : model;
            const callCost = computeUsageCost(
              callModel,
              { input_tokens: inTok, output_tokens: outTok, cache_read_tokens: cacheRead },
              { fast: fastMode },
            ).costUsd;
            const finish = isString(data.finish) ? data.finish : "turn";
            const outcomeOk = data.outcome !== "error" && data.failure === null;
            leadSpans.push({
              id: isString(data.generation_id) ? data.generation_id : `mc-${ts}`,
              ts,
              kind: "model",
              turn,
              ok: outcomeOk,
              title: `model ${finish}`,
              target: inTok > 0 ? `ctx ${formatTokens(inTok)}` : "",
              durationMs: elapsed,
              tokensIn: inTok,
              tokensOut: outTok,
              costUsd: callCost,
            });
          } else if ((parsed.type === "tool_running" || parsed.type === "tool_call") && data) {
            const callId = [data.call_id, data.id].find(isString) ?? "tool";
            const previous = callCommands.get(callId);
            const toolName = [data.tool_name, data.name].find(isString) ?? previous?.toolName ?? "tool";
            const args = toolArguments(data);
            const command = [isRecord(data.args) && data.args.command, isRecord(data.input) && data.input.command,
              data.command, args.command].find(isString) || previous?.command || "";
            callCommands.set(callId, { toolName, command });
            if (parsed.type === "tool_running") {
              const target = extractToolTarget(toolName, args);
              runningTools.set(callId, { name: toolName, target, ts });
              recentTools.push(toolName);
            }
          } else if ((parsed.type === "assistant" || parsed.type === "child_report") && data) {
            const text = [data.text, data.output].filter(isString).join("\n");
            const kind = parsed.type === "assistant" ? "reference" : classifyMcpPrText(text);
            mentions.push(...prMentions(text, ts, parsed.type, kind));
          } else if (parsed.type === "tool_result" && data) {
            const callId = [data.call_id, data.id].find(isString) ?? "tool";
            const started = runningTools.get(callId);
            runningTools.delete(callId);
            const call = callCommands.get(callId);
            callCommands.delete(callId);
            const toolName = [data.tool_name, data.name].find(isString) ?? call?.toolName ?? started?.name ?? "tool";
            if (toolName === "shell" || toolName === "bash" || toolName === "subagent") {
              const preview = [data.preview, data.output, data.text].find((v): v is string => isString(v) && !!v) ?? "";
              if (preview.includes("github.com/")) {
                const cmd = call?.command ?? "";
                const kind = toolName === "subagent" ? classifyMcpPrText(preview) : classifyShellPrCommand(cmd);
                if (kind !== "ignore") {
                  const operation = cmd.match(/\bgh\s+(?:pr|stack)\s+\w+/i)?.[0]?.replace(/\s+/g, " ");
                  const source = toolName === "subagent" ? toolName : operation ?? toolName;
                  mentions.push(...prMentions(preview, ts, source, kind));
                }
              }
            }
            const target = started?.target ?? "";
            const ok = data.status !== "error" && data.status !== "failure";
            const durMs = started ? Math.max(1, ts - started.ts) : null;
            leadSpans.push({
              id: callId,
              ts,
              kind: "tool",
              turn,
              toolName,
              ok,
              title: target.length > 0 ? `${toolName} ${target}` : toolName,
              target,
              durationMs: durMs,
              costUsd: 0,
            });
          } else if (parsed.type === "turn_end") {
            runningTools.clear();
            if (data && Array.isArray(data.files)) {
              for (const f of data.files) {
                if (!isRecord(f) || !isString(f.path)) {
                  continue;
                }
                const act = isString(f.action) ? f.action : "";
                if (act === "edit" || act === "write" || act === "create" || act === "delete") {
                  modifiedFilesMap.set(f.path, Math.max(ts, modifiedFilesMap.get(f.path) ?? 0));
                }
              }
            }
          } else if (parsed.type === "user") {
            runningTools.clear();
          }
        }
      } catch {
        // Ignore incomplete line while log is actively written.
      }
    }

    let phase: NeonPhase = "idle";
    let activeTool: string | null = null;
    let activeToolTarget: string | null = null;
    const activeTools: Array<ActiveToolInfo> = [];
    if (liveState === "working") {
      if (runningTools.size > 0) {
        phase = "tool";
        for (const [id, infoEntry] of runningTools.entries()) {
          activeTools.push({
            id,
            name: infoEntry.name,
            target: infoEntry.target,
            ts: infoEntry.ts,
          });
        }
        const latest = activeTools[activeTools.length - 1];
        activeTool = latest?.name ?? "tool";
        activeToolTarget = latest?.target && latest.target.length > 0 ? latest.target : null;
      } else if (lastItemType === "assistant_running") {
        phase = "writing";
      } else {
        phase = "thinking";
      }
    }

    // Compute live throughput (tok/s), burn rate ($/min), and estimated turns to 80% context limit.
    let tokensPerSec: number | null = null;
    const recentCalls = modelCalls.slice(-5).filter((c) => c.outTokens > 0 && c.elapsedMs > 0);
    if (recentCalls.length > 0) {
      const totalOut = recentCalls.reduce((s, c) => s + c.outTokens, 0);
      const totalSec = recentCalls.reduce((s, c) => s + c.elapsedMs / 1000, 0);
      if (totalSec > 0.1) {
        tokensPerSec = Math.round(totalOut / totalSec);
      }
    }

    let burnRatePerMin: number | null = null;
    if (usageSamples.length >= 2) {
      const latestSample = usageSamples[usageSamples.length - 1]!;
      const windowStartTs = latestSample.ts - 5 * 60_000;
      let baseSample = usageSamples[0]!;
      for (const sample of usageSamples) {
        if (sample.ts >= windowStartTs) {
          baseSample = sample;
          break;
        }
      }
      const dtMin = (latestSample.ts - baseSample.ts) / 60_000;
      const dCost = Math.max(0, latestSample.costUsd - baseSample.costUsd);
      if (dtMin >= 0.08 && dCost > 0) {
        burnRatePerMin = dCost / dtMin;
      }
    }

    let turnsTo80Pct: number | null = null;
    const ctxCalls = modelCalls.filter((c) => c.ctxTokens > 0);
    if (ctxCalls.length >= 2) {
      const recentCtx = ctxCalls.slice(-6);
      const first = recentCtx[0]!;
      const last = recentCtx[recentCtx.length - 1]!;
      const stepDelta = (last.ctxTokens - first.ctxTokens) / Math.max(1, recentCtx.length - 1);
      const target80 = NEON_CONTEXT_WINDOW * 0.8;
      if (last.ctxTokens >= target80) {
        turnsTo80Pct = 0;
      } else if (stepDelta > 500) {
        turnsTo80Pct = Math.max(1, Math.round((target80 - last.ctxTokens) / stepDelta));
      }
    }

    const { costUsd } = computeUsageCost(model, usage, { fast: fastMode });
    const recentFiles = [...modifiedFilesMap].sort((a, b) => a[1] - b[1]).slice(-12);
    const snapshot: SessionLogSnapshot = {
      mtimeMs: info.mtimeMs,
      size: info.size,
      model,
      fastMode,
      effort,
      usage,
      costUsd,
      phase,
      phaseSinceMs: lastItemTs,
      activeTool,
      activeToolTarget,
      activeTools,
      turnNumber,
      lastContextTokens,
      recentTools: recentTools.slice(-12),
      modifiedFiles: recentFiles.map(([path]) => path),
      modifiedFileTimes: Object.fromEntries(recentFiles),
      prCandidates: mergePrCandidates([mentions]),
      childSessions: Array.from(childSessionsMap.values()),
      leadSpans: leadSpans.slice(-120),
      tokensPerSec,
      burnRatePerMin,
      turnsTo80Pct,
    };
    cache.set(sessionId, snapshot);
    return snapshot;
  } catch {
    return null;
  }
};

export const eventMatchesSession = (ev: HudEvent, sess: LiveFxSession | undefined): boolean => {
  if (!sess) {
    return true;
  }
  if (ev.fx_pid !== undefined && sess.pid !== null) {
    return ev.fx_pid === sess.pid;
  }
  if (ev.cwd && sess.workspaceRoot && ev.cwd !== sess.workspaceRoot) {
    return false;
  }
  if (sess.createdAtMs > 0 && ev.ts < sess.createdAtMs) {
    return false;
  }
  return true;
};

export const parseFableSegments = (raw: string): ReadonlyArray<string> => {
  const segments: Array<string> = [];
  const outMatch = raw.match(/(\d+)\s*out/);
  if (outMatch && outMatch[1]) {
    segments.push(`↑${formatTokens(Number.parseInt(outMatch[1], 10))}`);
  }
  const thkMatch = raw.match(/(\d+)\s*thk/);
  if (thkMatch && thkMatch[1]) {
    segments.push(`◈${formatTokens(Number.parseInt(thkMatch[1], 10))}`);
  }
  if (/\bcache\b/.test(raw)) {
    segments.push("↻");
  }
  if (segments.length === 0 && raw !== "·" && raw.length > 0) {
    segments.push(raw);
  }
  return segments;
};

const workerKey = (swarmId: string, workerId: string): string => `${swarmId}::${workerId}`;
const byTime = (a: TraceItem, b: TraceItem): number => a.ts - b.ts;
const toolTitle = (name: string, target: string): string => target ? `${name} ${target}` : name;

const foldWorkerTools = (
  ev: HudEvent, wid: string, active: readonly ActiveToolInfo[], completed: TraceItem[],
): readonly ActiveToolInfo[] => {
  const close = (matched: ActiveToolInfo | undefined, ok: boolean): void => {
    const end = ev.event === "tool_end";
    const name = (end ? ev.tool : undefined) || matched?.name || "tool";
    const target = (end ? ev.target : undefined) ?? matched?.target ?? "";
    const elapsed = matched ? Math.max(1, ev.ts - matched.ts) : null;
    completed.push({
      uid: `${workerKey(ev.id, wid)}:tool:${matched?.id ?? ev.call_id ?? ev.ts}:${completed.length}`,
      ts: ev.ts, kind: "tool", layer: "astra", swarmId: ev.id, ok,
      title: toolTitle(name, target), detail: target,
      durationMs: end && isNumber(ev.duration_ms) ? ev.duration_ms : elapsed,
      costUsd: 0, estimated: false, raw: ev,
    });
  };
  if (ev.event === "tool_start") {
    return [...active, {
      id: ev.call_id ?? `${ev.id}:${wid}:${ev.tool}:${ev.ts}`,
      name: ev.tool ?? "tool", target: ev.target ?? "", ts: ev.ts,
    }];
  }
  if (ev.event === "tool_end") {
    const matched = active.find(tool => tool.id === ev.call_id)
      ?? active.findLast(tool => tool.name === ev.tool);
    close(matched, ev.ok !== false);
    return matched ? active.filter(tool => tool !== matched) : active;
  }
  if (ev.event === "done" || ev.event === "error") {
    for (const tool of active) close(tool, ev.event === "done" && ev.ok !== false);
    return [];
  }
  return active;
};

export const foldScopedEvents = (
  events: ReadonlyArray<HudEvent>,
  clearedAtMs: number,
  scope: "active" | "all",
  activeSession: LiveFxSession | undefined,
  nowMs: number,
): ScopedMcpState => {
  let jevActiveSince: number | null = null;
  let jevCalls = 0;
  let jevCostUsd = 0;
  let jevInTokens = 0;
  let jevLastSummary = "standby";
  let jevLastProb: number | null = null;
  let jevLastBars: ReadonlyArray<JevBar> = [];
  let jevLastMs: number | null = null;
  let jevDoneAt = 0;
  let jevMode: "route" | "batch" | "evaluate" = "route";
  let jevHighRisk = false;
  let jevRiskProb = 0;
  let jevBatchTotal = 0;
  let jevBatchOk = 0;
  let jevLanes: JevLaneCounts | null = null;

  let astraActiveSwarmId: string | null = null;
  let astraSwarmStartedAt: number | null = null;
  let astraLastWallMs: number | null = null;
  const workerMap = new Map<string, WorkerState>();
  const seenSwarms = new Set<string>();
  const workerToolSpans = new Map<string, TraceItem[]>();
  let astraRuns = 0;
  let astraCostUsd = 0;
  let astraCostEstimated = false;
  let astraInTokens = 0;
  let astraOutTokens = 0;
  let astraTier: WorkerTier = "fast";
  let astraDoneAt = 0;

  let fableActiveWorkerId: string | null = null;
  let fableLastWorkerId: string | null = null;
  let fableActiveSince: number | null = null;
  let fableActiveEffort = "high";
  let fableCalls = 0;
  let fableCostUsd = 0;
  let fableInTokens = 0;
  let fableOutTokens = 0;
  let fableLastSummary = "standby";
  let fableLastEffort = "high";
  let fableLastMs: number | null = null;
  let fableDoneAt = 0;

  const traceItems: Array<TraceItem> = [];
  const countedCostKeys = new Set<string>();
  const scopedTimeline: Array<{
    readonly ts: number;
    readonly layer: HudLayer;
    readonly costDelta: number;
    readonly isError: boolean;
  }> = [];

  for (const ev of events) {
    if (ev.ts < clearedAtMs) {
      continue;
    }
    if (scope === "active" && activeSession && !eventMatchesSession(ev, activeSession)) {
      continue;
    }

    const dedupeKey = `${ev.layer}:${ev.id}:${ev.worker_id ?? ""}:${ev.event}`;
    const eventCost = ev.cost_usd ?? 0;

    if (ev.layer === "jev") {
      if (ev.jev_mode) {
        jevMode = ev.jev_mode;
      } else if (ev.summary?.toLowerCase().includes("batch")) {
        jevMode = "batch";
      } else if (ev.summary?.toLowerCase().includes("route")) {
        jevMode = "route";
      }
      if (typeof ev.jev_batch_total === "number") {
        jevBatchTotal = ev.jev_batch_total;
      }
      if (typeof ev.jev_batch_ok === "number") {
        jevBatchOk = ev.jev_batch_ok;
      }
      if (ev.event === "start") {
        jevActiveSince = ev.ts;
        jevLastSummary = ev.summary || "routing";
        scopedTimeline.push({ ts: ev.ts, layer: "jev", costDelta: 0, isError: false });
      } else if (ev.event === "done" || ev.event === "error") {
        jevActiveSince = null;
        jevDoneAt = ev.ts;
        jevCalls += 1;
        const evOk = ev.event === "done" && ev.ok !== false;
        if (!countedCostKeys.has(dedupeKey)) {
          countedCostKeys.add(dedupeKey);
          jevCostUsd += eventCost;
          jevInTokens += ev.usage?.input_tokens ?? 0;
          scopedTimeline.push({ ts: ev.ts, layer: "jev", costDelta: eventCost, isError: !evOk });
        }
        jevLastSummary = ev.summary || ev.event;
        jevLastProb = isNumber(ev.prob) ? ev.prob : null;
        jevLastMs = isNumber(ev.duration_ms) ? ev.duration_ms : null;
        jevLanes = ev.jev_lanes ?? null;
        jevHighRisk = typeof ev.jev_high_risk === "boolean" ? ev.jev_high_risk : false;
        jevRiskProb = typeof ev.jev_risk_prob === "number" ? ev.jev_risk_prob : 0;
        if (ev.bars && ev.bars.length > 0) {
          jevLastBars = ev.bars;
          const barRisk = ev.bars.find(
            (b) => b.kind === "noul" && b.label.toLowerCase().includes("risk"),
          );
          if (barRisk && typeof ev.jev_risk_prob !== "number") {
            jevRiskProb = barRisk.prob;
            jevHighRisk = barRisk.prob >= 0.65;
          }
        } else if (isNumber(ev.prob)) {
          jevLastBars = [
            {
              label: cleanJevName(ev.summary || "score"),
              prob: ev.prob,
              kind: "choice",
              winner: true,
            },
          ];
        }
        const probSuffix = isNumber(ev.prob) ? ` ${formatProbShort(ev.prob)}` : "";
        traceItems.push({
          uid: `${ev.id}-${ev.ts}-${traceItems.length}`,
          ts: ev.ts,
          layer: "jev",
          kind: "route",
          ok: ev.event === "done" && ev.ok !== false,
          title: `${cleanJevName(ev.summary || "eval")}${probSuffix}`,
          detail: ev.detail || ev.summary || "",
          durationMs: isNumber(ev.duration_ms) ? ev.duration_ms : null,
          costUsd: eventCost,
          estimated: Boolean(ev.cost_estimated),
          raw: ev,
        });
      }
      continue;
    }

    if (ev.layer === "fable") {
      const workerId = isString(ev.worker_id) ? ev.worker_id.trim() || null : null;
      if (ev.event === "start") {
        fableActiveWorkerId = workerId;
        fableLastWorkerId = workerId;
        fableActiveSince = ev.ts;
        fableActiveEffort = ev.effort || "high";
        scopedTimeline.push({ ts: ev.ts, layer: "fable", costDelta: 0, isError: false });
      } else if (ev.event === "done" || ev.event === "error") {
        if (workerId) fableLastWorkerId = workerId;
        fableActiveWorkerId = null;
        fableActiveSince = null;
        fableDoneAt = ev.ts;
        fableCalls += 1;
        const evOk = ev.event === "done" && ev.ok !== false;
        if (!countedCostKeys.has(dedupeKey)) {
          countedCostKeys.add(dedupeKey);
          fableCostUsd += eventCost;
          fableInTokens +=
            (ev.usage?.input_tokens ?? 0) +
            (ev.usage?.cache_read_tokens ?? 0) +
            (ev.usage?.cache_write_tokens ?? 0);
          fableOutTokens += ev.usage?.output_tokens ?? 0;
          scopedTimeline.push({ ts: ev.ts, layer: "fable", costDelta: eventCost, isError: !evOk });
        }
        fableLastSummary = ev.summary || ev.event;
        fableLastEffort = ev.effort || fableActiveEffort;
        fableLastMs = isNumber(ev.duration_ms) ? ev.duration_ms : null;
        const segs = parseFableSegments(ev.summary || "");
        traceItems.push({
          uid: `${ev.id}-${ev.ts}-${traceItems.length}`,
          ts: ev.ts,
          layer: "fable",
          kind: "advisor",
          ok: ev.event === "done" && ev.ok !== false,
          title: `${fableLastEffort} ${segs.join(" ")}`.trim(),
          detail: ev.detail || ev.summary || "",
          durationMs: isNumber(ev.duration_ms) ? ev.duration_ms : null,
          costUsd: eventCost,
          estimated: Boolean(ev.cost_estimated),
          raw: ev,
        });
      }
      continue;
    }

    if (ev.layer === "astra") {
      const tier = parseTier(ev.tier, ev.ultrafast);
      if (!seenSwarms.has(ev.id) || ev.event === "start") {
        seenSwarms.add(ev.id);
        astraActiveSwarmId = ev.id;
        astraDoneAt = 0;
        astraSwarmStartedAt = null;
      }
      if (ev.event === "start") {
        astraSwarmStartedAt = ev.ts;
        astraRuns += 1;
        astraTier = tier;
        scopedTimeline.push({ ts: ev.ts, layer: "astra", costDelta: 0, isError: false });
        const ids = (ev.summary || "")
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        for (const wid of ids) {
          workerMap.set(workerKey(ev.id, wid), {
            sessionId: ev.session_id,
            id: wid,
            swarmId: ev.id,
            source: "mcp",
            status: "thinking",
            model: ev.model,
            tier,
            startedAt: ev.ts,
            updatedAt: ev.ts,
            durationMs: null,
            costUsd: 0,
            costEstimated: false,
          });
        }
        continue;
      }

      const wid = ev.worker_id || "w1";
      const key = workerKey(ev.id, wid);
      const existing = workerMap.get(key);
      const startedAt = existing?.startedAt ?? ev.ts;
      const completed = workerToolSpans.get(key) ?? [];
      const activeTools = foldWorkerTools(ev, wid, existing?.activeTools ?? [], completed);
      workerToolSpans.set(key, completed);
      const latest = activeTools.at(-1);
      const recentTools = existing?.recentTools ?? [];
      const worker: WorkerState = {
        id: wid, swarmId: ev.id, source: "mcp", startedAt, updatedAt: ev.ts,
        sessionId: ev.session_id ?? existing?.sessionId,
        model: ev.model ?? existing?.model, tier: existing?.tier ?? tier,
        status: latest ? "tool" : "thinking", tool: latest?.name, target: latest?.target,
        activeTools, recentTools: ev.event === "tool_start" ? [...recentTools.slice(-11), ev.tool ?? "tool"] : recentTools,
        summary: ev.summary, durationMs: null, costUsd: existing?.costUsd ?? 0,
        costEstimated: existing?.costEstimated ?? false,
      };
      if (ev.event === "done" || ev.event === "error") {
        const ok = ev.event === "done" && ev.ok !== false;
        const durMs = isNumber(ev.duration_ms) ? ev.duration_ms : Math.max(0, ev.ts - startedAt);
        const swarmSummary = !ev.worker_id && !existing && Array.from(workerMap.values()).some(w => w.swarmId === ev.id);
        if (!swarmSummary) {
          workerMap.set(key, {
            ...worker, status: ok ? "done" : "error",
            summary: ev.summary || (ok ? "verified" : "failed"),
            durationMs: durMs, costUsd: eventCost, costEstimated: Boolean(ev.cost_estimated), usage: ev.usage,
          });
        }
        if (!countedCostKeys.has(dedupeKey)) {
          countedCostKeys.add(dedupeKey);
          astraCostUsd += eventCost;
          astraInTokens += ev.usage?.input_tokens ?? 0;
          astraOutTokens += ev.usage?.output_tokens ?? 0;
          scopedTimeline.push({ ts: ev.ts, layer: "astra", costDelta: eventCost, isError: !ok });
        }
        if (astraActiveSwarmId === null || astraActiveSwarmId === ev.id) {
          astraDoneAt = ev.ts;
          astraLastWallMs = astraSwarmStartedAt === null ? durMs : Math.max(0, ev.ts - astraSwarmStartedAt);
        }
        if (ev.cost_estimated) {
          astraCostEstimated = true;
        }
        traceItems.push({
          uid: swarmSummary ? `swarm:${ev.id}` : `wk:${ev.id}:${wid}`,
          kind: swarmSummary ? "swarm" : "worker", swarmId: ev.id, children: [...completed].sort(byTime),
          ts: ev.ts,
          layer: "astra",
          ok,
          title: `${swarmSummary ? "swarm" : wid} ${ev.summary || (ok ? "verified" : "error")}`,
          detail: ev.detail || ev.target || "",
          durationMs: durMs,
          costUsd: eventCost,
          estimated: Boolean(ev.cost_estimated),
          raw: ev,
        });
      } else {
        workerMap.set(key, worker);
        if (ev.event !== "tool_end") {
          scopedTimeline.push({ ts: ev.ts, layer: "astra", costDelta: 0, isError: false });
        }
      }
    }
  }

  // Choose the tightest standard window that captures recent telemetry (5m -> 30m -> 2h -> 6h -> 24h).
  const windowChoices: ReadonlyArray<{ readonly ms: number; readonly label: string }> = [
    { ms: 5 * 60_000, label: "5m" },
    { ms: 30 * 60_000, label: "30m" },
    { ms: 2 * 60 * 60_000, label: "2h" },
    { ms: 6 * 60 * 60_000, label: "6h" },
    { ms: 24 * 60 * 60_000, label: "24h" },
  ];
  let chosenWindow = windowChoices[0]!;
  if (scopedTimeline.length > 0) {
    const newestTs = scopedTimeline[scopedTimeline.length - 1]?.ts ?? nowMs;
    const newestAge = Math.max(0, nowMs - newestTs);
    for (const candidate of windowChoices) {
      chosenWindow = candidate;
      if (newestAge <= candidate.ms * 0.85) {
        break;
      }
    }
  }

  const bucketMs = chosenWindow.ms / BUCKET_COUNT;
  const bucketStartOrigin = nowMs - chosenWindow.ms;
  const bucketCost = new Float64Array(BUCKET_COUNT);
  const bucketJev = new Uint16Array(BUCKET_COUNT);
  const bucketAstra = new Uint16Array(BUCKET_COUNT);
  const bucketFable = new Uint16Array(BUCKET_COUNT);
  const bucketErr = new Uint16Array(BUCKET_COUNT);

  for (const item of scopedTimeline) {
    const offset = item.ts - bucketStartOrigin;
    if (offset < 0 || offset > chosenWindow.ms) {
      continue;
    }
    const idx = Math.min(BUCKET_COUNT - 1, Math.max(0, Math.floor(offset / bucketMs)));
    bucketCost[idx] = (bucketCost[idx] ?? 0) + item.costDelta;
    if (item.isError) {
      bucketErr[idx] = (bucketErr[idx] ?? 0) + 1;
    }
    if (item.layer === "jev") {
      bucketJev[idx] = (bucketJev[idx] ?? 0) + 1;
    } else if (item.layer === "astra") {
      bucketAstra[idx] = (bucketAstra[idx] ?? 0) + 1;
    } else {
      bucketFable[idx] = (bucketFable[idx] ?? 0) + 1;
    }
  }

  const buckets: Array<TelemetryBucket> = [];
  for (let i = 0; i < BUCKET_COUNT; i += 1) {
    buckets.push({
      startMs: bucketStartOrigin + i * bucketMs,
      costDelta: bucketCost[i] ?? 0,
      leadHits: 0,
      jevHits: bucketJev[i] ?? 0,
      astraHits: bucketAstra[i] ?? 0,
      fableHits: bucketFable[i] ?? 0,
      errHits: bucketErr[i] ?? 0,
    });
  }

  const allWorkers = Array.from(workerMap.values());
  return {
    jevActiveSince,
    jevCalls,
    jevCostUsd,
    jevInTokens,
    jevLastSummary,
    jevLastProb,
    jevLastBars,
    jevLastMs,
    jevDoneAt,
    jevMode,
    jevHighRisk,
    jevRiskProb,
    jevBatchTotal,
    jevBatchOk,
    jevLanes,

    astraActiveSwarmId,
    astraSwarmStartedAt,
    astraLastWallMs,
    astraWorkers: allWorkers.filter(w => w.swarmId === astraActiveSwarmId),
    liveWorkers: allWorkers.filter(w => w.status === "thinking" || w.status === "tool"),
    workerToolSpans: Object.fromEntries(workerToolSpans),
    astraRuns,
    astraCostUsd,
    astraCostEstimated,
    astraInTokens,
    astraOutTokens,
    astraTier,
    astraDoneAt,

    fableActiveWorkerId,
    fableLastWorkerId,
    fableActiveSince,
    fableActiveEffort,
    fableCalls,
    fableCostUsd,
    fableInTokens,
    fableOutTokens,
    fableLastSummary,
    fableLastEffort,
    fableLastMs,
    fableDoneAt,

    traceItems,
    buckets,
    bucketWindowLabel: chosenWindow.label,
  };
};

const sessionSpans = (
  spans: readonly LeadSpanRecord[], clearedAt: number, layer: TraceItem["layer"],
  sessionId?: string, agent?: string,
): TraceItem[] => spans.filter(sp => sp.ts >= clearedAt).map(sp => ({
  uid: `${sessionId ?? "lead"}-${sp.id}-${sp.ts}`,
  ts: sp.ts, kind: sp.kind, layer, ok: sp.ok, title: sp.title, detail: sp.target,
  durationMs: sp.durationMs, costUsd: sp.costUsd, estimated: false,
  raw: sessionId ? { ...sp, session_id: sessionId, agent } : sp,
}));

const liveToolItems = (
  tools: readonly ActiveToolInfo[], nowMs: number, layer: TraceItem["layer"],
  owner: string, metadata: Record<string, unknown>,
): TraceItem[] => tools.map(tool => ({
  uid: `live-${owner}-${tool.id}`, ts: layer === "lead" ? nowMs + 3 : nowMs,
  kind: "tool", layer, ok: true, live: true,
  title: toolTitle(tool.name, tool.target), detail: tool.target || tool.name,
  durationMs: Math.max(100, nowMs - tool.ts), costUsd: 0, estimated: false,
  raw: { ...metadata, layer, live: true, phase: "tool", tool: tool.name, target: tool.target, call_id: tool.id },
}));

const liveAgentTools = (
  ag: LiveSubagent | undefined, snap: SessionLogSnapshot | null, nowMs: number,
): readonly ActiveToolInfo[] => {
  if (ag?.state !== "working") return [];
  if (snap?.activeTools.length) return snap.activeTools;
  const name = ag.tool || snap?.activeTool;
  return name ? [{ id: `${ag.id}-${name}`, name, target: snap?.activeToolTarget ?? "", ts: snap?.phaseSinceMs ?? nowMs }] : [];
};

export const selectedSession = (store: HudStore): LiveFxSession | undefined => {
  const chosenId = store.pinnedSessionId ?? store.activeSessionId;
  return store.liveSessions.find(s => s.id === chosenId) ?? store.liveSessions[0];
};

export const computeHud = (store: HudStore, nowMs: number): ComputedHud => {
  const activeSession = selectedSession(store);
  const targetSessions = store.scope === "all" ? store.liveSessions : [activeSession].filter(s => s !== undefined);

  const mcp = foldScopedEvents(store.allEvents, store.clearedAtMs, store.scope, activeSession, nowMs);

  let neonCost = 0;
  let neonIn = 0;
  let neonOut = 0;
  let neonCacheRead = 0;
  let neonThink = 0;
  let nativeAstraCost = 0;
  let nativeAdvisorCost = 0;
  let neonModel = activeSession?.model || DEFAULT_LEAD_MODEL;
  let neonFastMode = neonModel === "google/gemini-4-neon";
  let neonEffort = "auto";
  let neonPhase: NeonPhase = "idle";
  let neonPhaseSinceMs = nowMs;
  let neonTool: string | null = null;
  let neonToolTarget: string | null = null;
  let neonActiveTools: ReadonlyArray<ActiveToolInfo> = [];
  let neonTurn = 0;
  let neonCtxTokens = 0;
  let neonRecentTools: ReadonlyArray<string> = [];
  let modifiedFiles: ReadonlyArray<string> = [];
  let modifiedFileTimes: SessionLogSnapshot["modifiedFileTimes"];
  let leadSpans: ReadonlyArray<LeadSpanRecord> = [];
  let tokensPerSec: number | null = null;
  let burnRatePerMin: number | null = null;
  let turnsTo80Pct: number | null = null;
  const nativeSubagentWorkers: Array<WorkerState> = [];
  let nativeAdvisorActive = false;
  let nativeAdvisorCalls = 0;
  let nativeAdvisorInTokens = 0;
  let nativeAdvisorOutTokens = 0;

  const activeCandidates: PrCandidate[] = [];
  const otherCandidates: PrCandidate[] = [];
  for (const ev of store.allEvents) {
    if (ev.ts < store.clearedAtMs || (!ev.summary?.includes("github.com/") && !ev.detail?.includes("github.com/"))) continue;
    if (!targetSessions.some((sess) => eventMatchesSession(ev, sess))) continue;
    const text = `${ev.summary ?? ""}\n${ev.detail ?? ""}`;
    const candidates = eventMatchesSession(ev, activeSession) ? activeCandidates : otherCandidates;
    candidates.push(...prMentions(text, ev.ts, `${ev.layer}:${ev.worker_id ?? ev.id}`, classifyMcpPrText(text)));
  }
  const nativeTraces: TraceItem[] = [];
  const visited = new Set(targetSessions.map(sess => sess.id));
  const walkAgents = (
    parentId: string, agents: readonly LiveSubagent[], links: readonly ChildSessionLink[],
    candidates: PrCandidate[], depth = 0,
  ): TraceItem[] => {
    if (depth >= MAX_AGENT_DEPTH) return [];
    const live = new Map(agents.map(ag => [ag.id, ag]));
    const history = new Map(links.map(link => [link.childId, link]));
    const traces: TraceItem[] = [];
    for (const childId of new Set([...live.keys(), ...history.keys()])) {
      if (!childId || visited.has(childId)) continue;
      visited.add(childId);
      const ag = live.get(childId);
      const link = history.get(childId);
      const name = ag?.name || link?.name || childId.slice(0, 8);
      const profile = link?.profile;
      const isWorking = ag?.state === "working";
      const finished = !ag && link?.finishedAt !== undefined ? store.sessionCache.get(childId) : undefined;
      const snap = finished ?? readSessionLog(childId, ag?.model || "openai/gpt-6.3-astra-fast", ag?.state ?? "idle", store.sessionCache);
      const model = snap?.model || ag?.model || "";
      const advisor = /opus|fable|reviewer|advisor/i.test(`${model} ${name} ${profile ?? ""}`);
      const layer = advisor ? "fable" : "astra";
      const swarmId = `subagent:${parentId}`;
      const activeTools = liveAgentTools(ag, snap, nowMs);
      const latest = activeTools.at(-1);
      const ok = !/error|fail|cancel|abort/i.test(link?.outcome ?? ag?.state ?? "");
      const phase = snap?.phase === "writing" ? "writing" : "thinking";
      const activeStatus = latest ? "tool" : phase;
      const status = isWorking ? activeStatus : link?.outcome ?? "done";
      const startedAt = link?.spawnedAt || snap?.phaseSinceMs || nowMs;
      const costUsd = snap?.costUsd ?? 0;
      for (const pr of snap?.prCandidates ?? []) {
        candidates.push({ ...pr, source: `subagent:${name} ${pr.source}` });
      }
      if (advisor) {
        nativeAdvisorCalls += 1;
        nativeAdvisorActive ||= isWorking;
        nativeAdvisorCost += costUsd;
        nativeAdvisorInTokens += snap?.usage.input_tokens ?? 0;
        nativeAdvisorOutTokens += snap?.usage.output_tokens ?? 0;
      } else {
        nativeAstraCost += costUsd;
        if (ag) {
          const workingStatus = latest ? "tool" : "thinking";
          const finishedStatus = ok ? "done" : "error";
          nativeSubagentWorkers.push({
            id: name, sessionId: childId, swarmId, source: "subagent",
            status: isWorking ? workingStatus : finishedStatus,
            model: model || "openai/gpt-6.3-astra-fast", tier: model.includes("fast") ? "fast" : "standard",
            activeTools, recentTools: snap?.recentTools, tool: latest?.name, target: latest?.target,
            summary: isWorking ? latest?.name ?? "working" : "subagent",
            startedAt, updatedAt: snap?.mtimeMs ?? nowMs, durationMs: null,
            costUsd, costEstimated: false, usage: snap?.usage,
          });
        }
      }
      const raw = { id: swarmId, session_id: childId, agent: name, profile, status, model,
        work_id: link?.workId, outcome: link?.outcome, address: ag?.address };
      const children = sessionSpans(snap?.leadSpans ?? [], store.clearedAtMs, layer, childId, name);
      children.push(...walkAgents(childId, ag?.agents ?? [], snap?.childSessions ?? [], candidates, depth + 1));
      if (latest) {
        children.push(...liveToolItems(activeTools, nowMs, layer, childId, raw));
      } else if (isWorking) {
        children.push({
          uid: `live-phase-${childId}`, ts: nowMs, layer, kind: "phase", live: true, ok: true,
          title: phase, detail: phase, durationMs: Math.max(100, nowMs - (snap?.phaseSinceMs ?? startedAt)),
          costUsd: 0, estimated: false, raw: { ...raw, phase, live: true },
        });
      }
      children.sort(byTime);
      const ts = isWorking ? nowMs : link?.finishedAt ?? children.at(-1)?.ts ?? snap?.mtimeMs;
      if (ts === undefined || ts < store.clearedAtMs || (!children.length && link?.finishedAt === undefined)) continue;
      traces.push({
        uid: `subagent-${childId}`, ts, kind: advisor ? "advisor" : "subagent", layer, swarmId,
        live: isWorking, ok, title: isWorking && !latest ? `${name}: ${phase}` : name,
        detail: status, durationMs: Math.max(0, ts - startedAt), costUsd, estimated: false, raw, children,
      });
    }
    return traces;
  };

  for (const sess of targetSessions) {
    const candidates = sess.id === activeSession?.id ? activeCandidates : otherCandidates;
    const snap = readSessionLog(sess.id, sess.model, sess.state, store.sessionCache);
    if (snap) {
      for (const pr of snap.prCandidates ?? []) {
        candidates.push(/^(?:LEAD\b|subagent:)/.test(pr.source) ? pr : { ...pr, source: `LEAD ${pr.source}` });
      }
      neonCost += snap.costUsd;
      neonIn += snap.usage.input_tokens ?? 0;
      neonOut += snap.usage.output_tokens ?? 0;
      neonCacheRead += snap.usage.cache_read_tokens ?? 0;
      neonThink += snap.usage.reasoning_tokens ?? 0;
      if (sess.id === activeSession?.id) {
        neonModel = snap.model;
        neonFastMode = snap.fastMode;
        neonEffort = snap.effort;
        neonPhase = snap.phase;
        neonPhaseSinceMs = snap.phaseSinceMs;
        neonTool = snap.activeTool;
        neonToolTarget = snap.activeToolTarget;
        neonActiveTools = snap.activeTools;
        neonTurn = snap.turnNumber;
        neonCtxTokens = snap.lastContextTokens;
        neonRecentTools = snap.recentTools;
        modifiedFiles = snap.modifiedFiles;
        modifiedFileTimes = snap.modifiedFileTimes;
        leadSpans = snap.leadSpans;
        tokensPerSec = snap.tokensPerSec;
        burnRatePerMin = snap.burnRatePerMin;
        turnsTo80Pct = snap.turnsTo80Pct;
      }
    }
    nativeTraces.push(...walkAgents(sess.id, sess.agents, snap?.childSessions ?? [], candidates));
  }

  const neonCachePct = neonIn > 0 ? Math.min(100, Math.round((neonCacheRead / neonIn) * 100)) : 0;
  const neonCtxRatio = Math.max(0, Math.min(1, neonCtxTokens / NEON_CONTEXT_WINDOW));
  const neonElapsedSec =
    neonPhase !== "idle" ? Math.max(0, Math.floor((nowMs - neonPhaseSinceMs) / 1000)) : 0;

  // Merge LEAD model/tool spans with MCP spans + live in-flight spans into one streaming feed.
  const leadTraceItems = sessionSpans(leadSpans, store.clearedAtMs, "lead");
  const liveTraceItems: Array<TraceItem> = [];
  if (neonPhase === "tool" && neonActiveTools.length > 0) {
    liveTraceItems.push(...liveToolItems(neonActiveTools, nowMs, "lead", "lead", {}));
  } else if (neonPhase !== "idle") {
    liveTraceItems.push({
      uid: `live-lead-${neonPhaseSinceMs}`,
      ts: nowMs + 3,
      layer: "lead",
      kind: "phase",
      ok: true,
      live: true,
      title: `lead ${neonPhase}`,
      detail: neonPhase,
      durationMs: Math.max(100, nowMs - neonPhaseSinceMs),
      costUsd: 0,
      estimated: false,
      raw: { layer: "lead", live: true, phase: neonPhase },
    });
  }
  if (mcp.jevActiveSince !== null) {
    liveTraceItems.push({
      uid: `live-jev-${mcp.jevActiveSince}`,
      ts: nowMs + 2,
      layer: "jev",
      kind: "route",
      ok: true,
      live: true,
      title: cleanJevName(mcp.jevLastSummary || "routing"),
      detail: "routing",
      durationMs: Math.max(50, nowMs - mcp.jevActiveSince),
      costUsd: 0,
      estimated: false,
      raw: { layer: "jev", live: true, summary: mcp.jevLastSummary },
    });
  }
  if (mcp.fableActiveSince !== null) {
    liveTraceItems.push({
      uid: `live-fable-${mcp.fableActiveSince}`,
      ts: nowMs + 1,
      layer: "fable",
      kind: "advisor",
      ok: true,
      live: true,
      title: `advisor${mcp.fableActiveWorkerId ? ` → ${mcp.fableActiveWorkerId}` : ""} (${mcp.fableActiveEffort})`,
      detail: "reasoning",
      durationMs: Math.max(100, nowMs - mcp.fableActiveSince),
      costUsd: 0,
      estimated: false,
      raw: { layer: "fable", live: true, effort: mcp.fableActiveEffort },
    });
  }
  for (const w of mcp.liveWorkers) {
    const key = workerKey(w.swarmId, w.id);
    const raw = { id: w.swarmId, layer: "astra", live: true, worker: w.id, status: w.status, tool: w.tool, target: w.target };
    liveTraceItems.push({
      kind: "worker", swarmId: w.swarmId,
      children: [
        ...(mcp.workerToolSpans[key] ?? []),
        ...liveToolItems(w.activeTools ?? [], nowMs, "astra", key, raw),
      ].sort(byTime),
      uid: `wk:${w.swarmId}:${w.id}`,
      ts: nowMs,
      layer: "astra",
      ok: true,
      live: true,
      title: w.tool ? `${w.id}: ${w.tool}${w.target ? ` ${w.target}` : ""}` : `${w.id}: ${w.status}`,
      detail: w.summary || w.status,
      durationMs: Math.max(100, nowMs - w.startedAt),
      costUsd: w.costUsd,
      estimated: w.costEstimated,
      raw,
    });
  }

  const unifiedTraces = [...mcp.traceItems, ...leadTraceItems, ...nativeTraces, ...liveTraceItems].sort(byTime);

  // Fold LEAD model/tool spans directly into the spectrum buckets so CONTEXT FLOW pulses even during LEAD-only work.
  const firstBucketStart = mcp.buckets[0]?.startMs ?? nowMs - 300_000;
  const bucketSpan =
    mcp.buckets.length >= 2
      ? Math.max(1_000, (mcp.buckets[1]?.startMs ?? nowMs) - firstBucketStart)
      : 5_000;
  const leadBucketCost = new Float64Array(mcp.buckets.length);
  const leadBucketHits = new Uint16Array(mcp.buckets.length);
  const leadBucketErrs = new Uint16Array(mcp.buckets.length);
  for (const sp of leadSpans) {
    if (sp.ts < firstBucketStart || sp.ts > nowMs) {
      continue;
    }
    const idx = Math.min(
      mcp.buckets.length - 1,
      Math.max(0, Math.floor((sp.ts - firstBucketStart) / bucketSpan)),
    );
    leadBucketHits[idx] = (leadBucketHits[idx] ?? 0) + 1;
    leadBucketCost[idx] = (leadBucketCost[idx] ?? 0) + sp.costUsd;
    if (!sp.ok) {
      leadBucketErrs[idx] = (leadBucketErrs[idx] ?? 0) + 1;
    }
  }

  const buckets = mcp.buckets.map((b, idx) => {
    const extraHits = (leadBucketHits[idx] ?? 0) + (idx === mcp.buckets.length - 1 && neonPhase !== "idle" ? 1 : 0);
    const extraCost = leadBucketCost[idx] ?? 0;
    const extraErrs = leadBucketErrs[idx] ?? 0;
    if (extraHits === 0 && extraCost === 0 && extraErrs === 0) {
      return b;
    }
    return {
      ...b,
      costDelta: b.costDelta + extraCost,
      leadHits: b.leadHits + extraHits,
      errHits: b.errHits + extraErrs,
    };
  });

  // Disposable MCP worktree swarm workers linger briefly after completion so you see results & return dots,
  // then retract off the 3D stage (errors linger longer). Open native fx subagents remain until closed.
  const SWARM_DONE_LINGER_MS = 12_000;
  const SWARM_ERROR_LINGER_MS = 60_000;
  const mcpSwarmActive = mcp.astraWorkers.some(
    (w) => w.status === "thinking" || w.status === "tool",
  );
  const visibleMcpWorkers = mcpSwarmActive
    ? mcp.astraWorkers
    : mcp.astraWorkers.filter((w) => {
        const finishedAt = Math.max(w.updatedAt, mcp.astraDoneAt);
        const lingerMs = w.status === "error" ? SWARM_ERROR_LINGER_MS : SWARM_DONE_LINGER_MS;
        return nowMs - finishedAt < lingerMs;
      });

  const workers = [...visibleMcpWorkers, ...nativeSubagentWorkers];
  const astraThinkingCount = workers.filter((w) => w.status === "thinking").length;
  const astraToolCount = workers.filter((w) => w.status === "tool").length;
  const astraDoneCount = workers.filter((w) => w.status === "done").length;
  const astraErrCount = workers.filter((w) => w.status === "error").length;
  const astraActive = astraThinkingCount > 0 || astraToolCount > 0;

  let astraWallSec = "";
  if (astraActive && mcp.astraSwarmStartedAt !== null) {
    astraWallSec = `${((nowMs - mcp.astraSwarmStartedAt) / 1000).toFixed(1)}s`;
  } else if (mcp.astraLastWallMs !== null) {
    astraWallSec = `${(mcp.astraLastWallMs / 1000).toFixed(1)}s`;
  }

  const jevActive = mcp.jevActiveSince !== null;
  const jevElapsedMs = jevActive ? Math.max(0, nowMs - (mcp.jevActiveSince ?? nowMs)) : 0;
  const fableActive = mcp.fableActiveSince !== null || nativeAdvisorActive;
  const fableReturnActive = inReturnWindow(mcp.fableDoneAt, nowMs);
  const returningWorkerId = fableReturnActive ? mcp.fableLastWorkerId : null;
  const fableTargetWorkerId = fableActive ? mcp.fableActiveWorkerId : returningWorkerId;
  const fableElapsedSec =
    mcp.fableActiveSince !== null
      ? Math.max(0, Math.floor((nowMs - mcp.fableActiveSince) / 1000))
      : 0;

  const jevCost = mcp.jevCostUsd;
  const astraCost = mcp.astraCostUsd + nativeAstraCost;
  const fableCost = mcp.fableCostUsd + nativeAdvisorCost;
  const totalCost = neonCost + jevCost + astraCost + fableCost;

  const anyActive = neonPhase !== "idle" || jevActive || astraActive || fableActive;
  const returnBusActive =
    inReturnWindow(mcp.astraDoneAt, nowMs) ||
    fableReturnActive ||
    inReturnWindow(mcp.jevDoneAt, nowMs);

  const stale = store.lastPollOkMs > 0 && nowMs - store.lastPollOkMs > 8_000;
  const sessionTitle = activeSession?.title || store.rexSessionLabel || "standby";
  const workspaceShort = activeSession?.workspaceRoot
    ? basename(activeSession.workspaceRoot) || activeSession.workspaceRoot
    : "";

  const withMetadata = (candidate: PrCandidate): PrItem => {
    const cached = store.prCache.get(candidate.url);
    return {
      ...candidate,
      enrichStatus: cached?.status ?? "idle",
      metadata: cached?.metadata ?? null,
      enrichError: cached?.error ?? null,
    };
  };
  const prs = mergePrCandidates([activeCandidates, otherCandidates]).map(withMetadata);
  const activeSessionPrs = otherCandidates.length ? mergePrCandidates([activeCandidates]).map(withMetadata) : undefined;
  const visibleFiles = modifiedFiles.filter(path => areChangesRelevant(activeSessionPrs ?? prs, modifiedFileTimes?.[path]));
  const latestFileModifiedTs = Math.max(0, ...visibleFiles.map(path => modifiedFileTimes?.[path] ?? 0));

  return {
    now: nowMs,
    scope: store.scope,
    followTabs: store.followTabs,
    pinned: store.pinnedSessionId !== null,
    stale,
    frozen: store.frozen,

    activeSession,
    sessionTitle,
    sessionCount: store.liveSessions.length,
    workspaceShort,

    neonModel,
    neonFastMode,
    neonEffort,
    neonCost,
    neonUsage: {
      input_tokens: neonIn,
      output_tokens: neonOut,
      cache_read_tokens: neonCacheRead,
      reasoning_tokens: neonThink,
    },
    neonPhase,
    neonElapsedSec,
    neonTool,
    neonToolTarget,
    neonActiveTools,
    neonTurn,
    neonCtxTokens,
    neonCtxRatio,
    neonCachePct,
    neonRecentTools,
    modifiedFiles: visibleFiles,
    latestFileModifiedTs,
    activeSessionPrs,
    prs,
    tokensPerSec,
    burnRatePerMin,
    turnsTo80Pct,
    unifiedTraces,

    jevActive,
    jevCost,
    jevElapsedMs,

    astraActive,
    astraCost,
    astraCostEstimated: mcp.astraCostEstimated,
    astraThinkingCount,
    astraToolCount,
    astraDoneCount,
    astraErrCount,
    astraWallSec,
    workers,

    fableActive,
    fableTargetWorkerId,
    fableCost,
    fableElapsedSec,

    totalCost,
    anyActive,
    returnBusActive,
    mcp: {
      ...mcp,
      buckets,
      fableCalls: mcp.fableCalls + nativeAdvisorCalls,
      fableInTokens: mcp.fableInTokens + nativeAdvisorInTokens,
      fableOutTokens: mcp.fableOutTokens + nativeAdvisorOutTokens,
    },
    particles: store.particles,
  };
};

// Pure deterministic formatting helpers

export const formatUsd = (amount: number, estimated = false): string => {
  const prefix = estimated && amount > 0 ? "~$" : "$";
  if (amount <= 0) {
    return "$0.00";
  }
  if (amount < 0.01) {
    return `${prefix}${amount.toFixed(4)}`;
  }
  if (amount < 10) {
    return `${prefix}${amount.toFixed(3)}`;
  }
  return `${prefix}${amount.toFixed(2)}`;
};

export const formatTokens = (n: number): string => {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(1)}M`;
  }
  if (n >= 10_000) {
    return `${Math.round(n / 1_000)}k`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1)}k`;
  }
  return String(Math.round(n));
};

export const formatProbShort = (p: number): string => {
  if (p >= 0.995) {
    return "1.00";
  }
  const pct = Math.round(Math.max(0, Math.min(0.99, p)) * 100);
  return `.${String(pct).padStart(2, "0")}`;
};

export const formatDurationMs = (ms: number | null): string => {
  if (ms === null) {
    return "·";
  }
  if (ms < 1_000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 60_000) {
    return `${(ms / 1_000).toFixed(1)}s`;
  }
  const mins = Math.floor(ms / 60_000);
  const secs = Math.round((ms % 60_000) / 1_000);
  return `${mins}m${String(secs).padStart(2, "0")}s`;
};

export const formatClock = (ts: number): string => {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
};

export const shortModelName = (model: string): string => {
  if (model.includes("gemini-4-neon")) {
    return "neon-4";
  }
  if (model.includes("gpt-6.3-astra")) {
    return "astra-6.3";
  }
  if (model.includes("gpt-6.2-astra")) {
    return "astra-6.2";
  }
  if (model.includes("claude-fable")) {
    return "fable-5.2";
  }
  if (model.includes("claude-sonnet-5.6")) {
    return "sonnet-5.6";
  }
  if (model.includes("claude-opus-5.6") || model.includes("claude-opus-5-6")) {
    return "opus-5.6";
  }
  if (model.includes("claude-opus-5.5")) {
    return "opus-5.5";
  }
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
};

export const toolGlyph = (name: string): string => {
  if (name === "shell") {
    return "❯";
  }
  if (name === "read_file" || name === "read_tool_result") {
    return "▤";
  }
  if (name === "edit_file" || name === "write_file") {
    return "✎";
  }
  if (name === "grep_files" || name === "glob_files") {
    return "⌕";
  }
  if (name === "toolbox") {
    return "❖";
  }
  if (name === "subagent") {
    return "⑂";
  }
  if (name === "web_fetch" || name === "exa_search") {
    return "◎";
  }
  if (name === "verify") {
    return "✓";
  }
  return "▫";
};

export const effortCount = (effort: string): number => {
  if (effort === "low") {
    return 1;
  }
  if (effort === "medium") {
    return 2;
  }
  if (effort === "high") {
    return 3;
  }
  if (effort === "xhigh") {
    return 4;
  }
  if (effort === "max") {
    return 5;
  }
  return 3;
};

export const tierBadge = (tier: WorkerTier): string => {
  if (tier === "ultrafast") {
    return "UF";
  }
  if (tier === "fast") {
    return "FAST";
  }
  return "STD";
};
