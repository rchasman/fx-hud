import type {
  HudEvent,
  HudLayer,
  JevBar,
  JevLaneCounts,
  TokenUsage,
  WorkerTier,
} from "./hud-events.ts";

export type DockMode = "right" | "bottom" | "float-right" | "float-bottom";

export type ViewTab = "monitor" | "sessions";

export type LayoutMode = "wide" | "sidebar" | "strip" | "compact";

export type MonitorPanelMode = "traces" | "swarm" | "flow";

export type PrOriginKind = "output" | "reference";

export type PrEnrichStatus = "idle" | "loading" | "ready" | "unavailable";

export type PrCiSummary = "pass" | "fail" | "pending" | "none" | "unknown";

export interface PrCandidate {
  readonly key: string;
  readonly owner: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
  readonly kind: PrOriginKind;
  readonly source: string;
  readonly firstSeenTs: number;
  readonly lastSeenTs: number;
}

export interface PrGhMetadata {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly mergedAt?: string | null;
  readonly url: string;
  readonly headRefName: string;
  readonly baseRefName: string;
  readonly reviewDecision: string;
  readonly ciStatus: PrCiSummary;
  readonly ciPassed: number;
  readonly ciFailed: number;
  readonly ciPending: number;
  readonly ciTotal: number;
}

export interface PrCacheEntry {
  readonly status: PrEnrichStatus;
  readonly metadata: PrGhMetadata | null;
  readonly error: string | null;
  readonly updatedAtMs: number;
  readonly nextFetchAfterMs: number;
}

export interface PrItem extends PrCandidate {
  readonly enrichStatus: PrEnrichStatus;
  readonly metadata: PrGhMetadata | null;
  readonly enrichError: string | null;
}

export interface ActiveToolInfo {
  readonly id: string;
  readonly name: string;
  readonly target: string;
  readonly ts: number;
}

export type NeonPhase = "idle" | "thinking" | "tool" | "writing";

export interface CliOptions {
  readonly follow: boolean;
  readonly dock: DockMode;
  readonly snapshot: boolean;
  readonly json: boolean;
  readonly demo: boolean;
  readonly showcase: boolean;
  readonly reducedMotion: boolean;
  readonly noColor: boolean;
  readonly cols?: number;
  readonly rows?: number;
  readonly fps?: number;
}

export interface ChildSessionLink {
  readonly childId: string;
  readonly name: string;
  readonly profile?: string;
  readonly workId?: string;
  readonly spawnedAt: number;
  readonly finishedAt?: number;
  readonly outcome?: string;
}

export interface LiveSubagent {
  readonly address?: string;
  readonly agents?: ReadonlyArray<LiveSubagent>;
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly state: string;
  readonly tool?: string;
}

export interface LiveFxSession {
  readonly id: string;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly model: string;
  readonly state: string;
  readonly pid: number | null;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly agents: ReadonlyArray<LiveSubagent>;
}

export interface LeadSpanRecord {
  readonly turn?: number;
  readonly toolName?: string;
  readonly id: string;
  readonly ts: number;
  readonly kind: "model" | "tool";
  readonly ok: boolean;
  readonly title: string;
  readonly target: string;
  readonly durationMs: number | null;
  readonly tokensIn?: number;
  readonly tokensOut?: number;
  readonly costUsd: number;
}

export interface SessionLogSnapshot {
  readonly childSessions?: ReadonlyArray<ChildSessionLink>;
  readonly mtimeMs: number;
  readonly size: number;
  readonly model: string;
  readonly fastMode: boolean;
  readonly effort: string;
  readonly usage: TokenUsage;
  readonly costUsd: number;
  readonly phase: NeonPhase;
  readonly phaseSinceMs: number;
  readonly activeTool: string | null;
  readonly activeToolTarget: string | null;
  readonly activeTools: ReadonlyArray<ActiveToolInfo>;
  readonly turnNumber: number;
  readonly lastContextTokens: number;
  readonly recentTools: ReadonlyArray<string>;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly modifiedFileTimes?: Readonly<Record<string, number>>;
  readonly prCandidates?: ReadonlyArray<PrCandidate>;
  readonly leadSpans: ReadonlyArray<LeadSpanRecord>;
  readonly tokensPerSec: number | null;
  readonly burnRatePerMin: number | null;
  readonly turnsTo80Pct: number | null;
}

export interface WorkerState {
  readonly activeTools?: ReadonlyArray<ActiveToolInfo>;
  readonly recentTools?: ReadonlyArray<string>;
  readonly sessionId?: string;
  readonly id: string;
  readonly swarmId: string;
  readonly source: "mcp" | "subagent";
  readonly status: "thinking" | "tool" | "done" | "error";
  readonly model?: string;
  readonly tier: WorkerTier;
  readonly tool?: string;
  readonly target?: string;
  readonly summary?: string;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly durationMs: number | null;
  readonly costUsd: number;
  readonly costEstimated: boolean;
  readonly usage?: TokenUsage;
}

export type TraceKind = "model" | "tool" | "swarm" | "worker" | "subagent" | "phase" | "route" | "advisor";

export interface TraceItem {
  readonly kind?: TraceKind;
  readonly swarmId?: string;
  readonly children?: ReadonlyArray<TraceItem>;
  readonly uid: string;
  readonly ts: number;
  readonly layer: "lead" | HudLayer;
  readonly ok: boolean;
  readonly live?: boolean;
  readonly title: string;
  readonly detail: string;
  readonly durationMs: number | null;
  readonly costUsd: number;
  readonly estimated: boolean;
  readonly raw: HudEvent | LeadSpanRecord | Record<string, unknown>;
}

export interface DetailPayload {
  readonly title: string;
  readonly subtitle: string;
  readonly layer: "lead" | HudLayer;
  readonly summaryRows: ReadonlyArray<readonly [string, string]>;
  readonly jsonBody: string;
}

export interface BusParticle {
  readonly id: number;
  readonly layer: HudLayer;
  readonly direction: "out" | "return";
  readonly bornMs: number;
  readonly durationMs: number;
  readonly intensity: number;
}

export interface TelemetryBucket {
  readonly startMs: number;
  readonly costDelta: number;
  readonly leadHits: number;
  readonly jevHits: number;
  readonly astraHits: number;
  readonly fableHits: number;
  readonly errHits: number;
}

export interface ScopedMcpState {
  readonly jevActiveSince: number | null;
  readonly jevCalls: number;
  readonly jevCostUsd: number;
  readonly jevInTokens: number;
  readonly jevLastSummary: string;
  readonly jevLastProb: number | null;
  readonly jevLastBars: ReadonlyArray<JevBar>;
  readonly jevLastMs: number | null;
  readonly jevDoneAt: number;
  readonly jevMode: "route" | "batch" | "evaluate";
  readonly jevHighRisk: boolean;
  readonly jevRiskProb: number;
  readonly jevBatchTotal: number;
  readonly jevBatchOk: number;
  readonly jevLanes: JevLaneCounts | null;

  readonly astraActiveSwarmId: string | null;
  readonly astraSwarmStartedAt: number | null;
  readonly astraLastWallMs: number | null;
  readonly astraWorkers: ReadonlyArray<WorkerState>;
  readonly liveWorkers: ReadonlyArray<WorkerState>;
  readonly astraRuns: number;
  readonly astraCostUsd: number;
  readonly astraCostEstimated: boolean;
  readonly astraInTokens: number;
  readonly astraOutTokens: number;
  readonly astraTier: WorkerTier;
  readonly astraDoneAt: number;

  readonly fableActiveWorkerId: string | null;
  readonly fableLastWorkerId: string | null;
  readonly fableActiveSince: number | null;
  readonly fableActiveEffort: string;
  readonly fableCalls: number;
  readonly fableCostUsd: number;
  readonly fableInTokens: number;
  readonly fableOutTokens: number;
  readonly fableLastSummary: string;
  readonly fableLastEffort: string;
  readonly fableLastMs: number | null;
  readonly fableDoneAt: number;

  readonly workerToolSpans: Readonly<Record<string, ReadonlyArray<TraceItem>>>;
  readonly traceItems: ReadonlyArray<TraceItem>;
  readonly buckets: ReadonlyArray<TelemetryBucket>;
  readonly bucketWindowLabel: string;
}

export interface HudStore {
  scope: "active" | "all";
  followTabs: boolean;
  pinnedSessionId: string | null;
  dockSide: DockMode;
  activeTab: ViewTab;
  isoYawDeg: number;
  isoAutoOrbit: boolean;
  showTraces: boolean | null;
  panelMode: MonitorPanelMode;
  compactFocus: "lead" | HudLayer | null;
  collapsedTraceUids: Set<string>;
  traceScrollOffset: number;
  frozen: boolean;
  helpOpen: boolean;
  detail: DetailPayload | null;
  copyFeedbackUntilMs: number;

  lastFollowMoveAt: number;
  lastWindowId: string | null;
  clearedAtMs: number;
  eventsOffset: number;
  eventsMtimeMs: number;
  eventsIno: number;
  eventsRemainder: string;
  malformedLines: number;

  focusedBlockId: string | null;
  focusedPid: number | null;
  focusedName: string | null;
  focusedCwd: string | null;
  rexSessionLabel: string | null;
  lastPollOkMs: number;
  lastSwappedAt: number;

  liveSessions: ReadonlyArray<LiveFxSession>;
  activeSessionId: string | null;
  sessionCache: Map<string, SessionLogSnapshot>;
  prCache: Map<string, PrCacheEntry>;
  allEvents: Array<HudEvent>;
  particles: Array<BusParticle>;
  nextParticleId: number;
  seenParticleEventKeys: Set<string>;
}

export interface ComputedHud {
  readonly now: number;
  readonly scope: "active" | "all";
  readonly followTabs: boolean;
  readonly pinned: boolean;
  readonly stale: boolean;
  readonly frozen: boolean;

  readonly activeSession: LiveFxSession | undefined;
  readonly sessionTitle: string;
  readonly sessionCount: number;
  readonly workspaceShort: string;

  readonly neonModel: string;
  readonly neonFastMode: boolean;
  readonly neonEffort: string;
  readonly neonCost: number;
  readonly neonUsage: TokenUsage;
  readonly neonPhase: NeonPhase;
  readonly neonElapsedSec: number;
  readonly neonTool: string | null;
  readonly neonToolTarget: string | null;
  readonly neonActiveTools: ReadonlyArray<ActiveToolInfo>;
  readonly neonTurn: number;
  readonly neonCtxTokens: number;
  readonly neonCtxRatio: number;
  readonly neonCachePct: number;
  readonly neonRecentTools: ReadonlyArray<string>;
  readonly modifiedFiles: ReadonlyArray<string>;
  readonly prs: ReadonlyArray<PrItem>;
  readonly activeSessionPrs?: ReadonlyArray<PrItem>;
  readonly latestFileModifiedTs?: number;
  readonly tokensPerSec: number | null;
  readonly burnRatePerMin: number | null;
  readonly turnsTo80Pct: number | null;
  readonly unifiedTraces: ReadonlyArray<TraceItem>;

  readonly jevActive: boolean;
  readonly jevCost: number;
  readonly jevElapsedMs: number;

  readonly astraActive: boolean;
  readonly astraCost: number;
  readonly astraCostEstimated: boolean;
  readonly astraThinkingCount: number;
  readonly astraToolCount: number;
  readonly astraDoneCount: number;
  readonly astraErrCount: number;
  readonly astraWallSec: string;
  readonly workers: ReadonlyArray<WorkerState>;

  readonly fableActive: boolean;
  readonly fableTargetWorkerId: string | null;
  readonly fableCost: number;
  readonly fableElapsedSec: number;

  readonly totalCost: number;
  readonly anyActive: boolean;
  readonly returnBusActive: boolean;
  readonly mcp: ScopedMcpState;
  readonly particles: ReadonlyArray<BusParticle>;
}

export interface HitRegion {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly onClick: () => void;
}
