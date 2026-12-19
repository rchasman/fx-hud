import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HudStore, PrCandidate, PrCiSummary, PrGhMetadata, PrItem, PrOriginKind } from "./types.ts";

export const prLifecycleState = (pr: PrItem): "OPEN" | "MERGED" | "CLOSED" | "UNKNOWN" => {
  const state = pr.metadata?.state.toUpperCase();
  return state === "OPEN" || state === "MERGED" || state === "CLOSED" ? state : "UNKNOWN";
};

export const prDisplayState = (pr: PrItem): string | undefined => {
  const state = pr.metadata?.state.toUpperCase();
  return state === "OPEN" && pr.metadata?.isDraft ? "DRAFT" : state;
};

export const areChangesRelevant = (prs: ReadonlyArray<PrItem>, latestFileModifiedTs = 0): boolean => {
  const outputs = prs.filter(pr => pr.kind === "output");
  if (!outputs.length || !outputs.every(pr => prLifecycleState(pr) === "MERGED")) return true;
  if (latestFileModifiedTs <= 0) return false;
  const latestMergeTs = Math.max(...outputs.map(pr => {
    const mergedAt = Date.parse(pr.metadata?.mergedAt ?? "");
    return Number.isFinite(mergedAt) ? mergedAt : pr.lastSeenTs;
  }));
  return latestFileModifiedTs > latestMergeTs;
};

export const openPrsForHierarchy = (prs: ReadonlyArray<PrItem>): ReadonlyArray<PrItem> =>
  prs.filter(pr => pr.kind === "output" && prLifecycleState(pr) === "OPEN");

type PrUrl = Pick<PrCandidate, "owner" | "repo" | "number" | "key" | "url">;

export const extractPrUrlsFromText = (text: string): ReadonlyArray<PrUrl> => {
  const urls = new Map<string, PrUrl>();
  for (const match of text.matchAll(/\bhttps:\/\/github\.com\/([\w-]+)\/([\w.-]+)\/pull\/(\d+)\b/gi)) {
    const [, owner, repo, digits] = match;
    const number = Number(digits);
    if (!owner || !repo || !Number.isSafeInteger(number) || number < 1) continue;
    const key = `${owner}/${repo}#${number}`;
    if (!urls.has(key.toLowerCase())) {
      urls.set(key.toLowerCase(), { owner, repo, number, key, url: `https://github.com/${owner}/${repo}/pull/${number}` });
    }
  }
  return [...urls.values()];
};

export const classifyShellPrCommand = (cmd: string): PrOriginKind | "ignore" => {
  if (/\b(?:git\s+log|gh\s+pr\s+list|gh\s+search|grep|rg)\b/i.test(cmd)) return "ignore";
  if (/\bgh\s+(?:pr\s+(?:create|edit|merge|ready|reopen|comment|review)|stack\s+(?:submit|merge|sync))\b/i.test(cmd)) return "output";
  return "reference";
};

export const classifyMcpPrText = (text: string): PrOriginKind =>
  /\b(?:(?:opened|created|updated|merged|submitted)\s+(?:pr|pull request)|gh\s+pr\s+(?:create|edit|merge))\b/i.test(text)
    ? "output" : "reference";

export const mergePrCandidates = (
  lists: ReadonlyArray<ReadonlyArray<PrCandidate>>,
  limit = 8,
): ReadonlyArray<PrCandidate> => {
  const merged = new Map<string, PrCandidate>();
  for (const list of lists) {
    for (const candidate of list) {
      const key = candidate.key.toLowerCase();
      const prev = merged.get(key);
      if (!prev) {
        merged.set(key, candidate);
        continue;
      }
      const preferPrev = prev.kind === candidate.kind ? prev.lastSeenTs >= candidate.lastSeenTs : prev.kind === "output";
      merged.set(key, {
        ...(preferPrev ? prev : candidate),
        firstSeenTs: Math.min(prev.firstSeenTs, candidate.firstSeenTs),
        lastSeenTs: Math.max(prev.lastSeenTs, candidate.lastSeenTs),
      });
    }
  }
  return [...merged.values()]
    .sort((a, b) => b.lastSeenTs - a.lastSeenTs || Number(b.kind === "output") - Number(a.kind === "output"))
    .slice(0, Math.max(0, limit));
};

const failed = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "ERROR"]);
const pending = new Set(["IN_PROGRESS", "QUEUED", "WAITING", "PENDING", "REQUESTED", "EXPECTED"]);
const passed = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => typeof value === "string" ? value : "";

const summarizeStatusChecks = (rollup: unknown) => {
  const checks: readonly unknown[] = Array.isArray(rollup) ? rollup : [];
  let ciPassed = 0;
  let ciFailed = 0;
  let ciPending = 0;
  for (const check of checks) {
    if (!record(check)) continue;
    const result = (text(check.conclusion) || text(check.state) || text(check.status)).toUpperCase();
    if (failed.has(result)) ciFailed++;
    else if (pending.has(result)) ciPending++;
    else if (passed.has(result)) ciPassed++;
  }
  let ciStatus: PrCiSummary = "unknown";
  if (ciFailed) ciStatus = "fail";
  else if (ciPending) ciStatus = "pending";
  else if (ciPassed) ciStatus = "pass";
  else if (Array.isArray(rollup) && !checks.length) ciStatus = "none";
  return { ciStatus, ciPassed, ciFailed, ciPending, ciTotal: checks.length };
};

export const parseGhPrJson = (rawJson: string, fallbackUrl: string): PrGhMetadata | null => {
  try {
    const data: unknown = JSON.parse(rawJson);
    if (!record(data) || typeof data.number !== "number" || !Number.isSafeInteger(data.number) || data.number < 1 ||
      typeof data.title !== "string" || typeof data.state !== "string") return null;
    return {
      number: data.number,
      title: data.title,
      state: data.state,
      isDraft: data.isDraft === true,
      mergedAt: text(data.mergedAt) || null,
      url: text(data.url) || fallbackUrl,
      headRefName: text(data.headRefName),
      baseRefName: text(data.baseRefName),
      reviewDecision: text(data.reviewDecision),
      ...summarizeStatusChecks(data.statusCheckRollup),
    };
  } catch {
    return null;
  }
};

const classifyGhError = (err: unknown): {
  readonly message: string; readonly retryAfterMs: number;
} => {
  const detail = record(err) ? [err.stderr, err.message, err.code].map(text).join("\n").trim() : text(err).trim();
  if (/\bENOENT\b/i.test(detail)) return { message: "gh not installed", retryAfterMs: 120_000 };
  if (/not logged in|auth login/i.test(detail)) return { message: "gh not logged in", retryAfterMs: 120_000 };
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|could not resolve host|timed out|network/i.test(detail) || (record(err) && err.killed === true)) {
    return { message: "network offline", retryAfterMs: 30_000 };
  }
  if (/could not resolve to a PullRequest|404|not found/i.test(detail)) return { message: "PR not accessible", retryAfterMs: 120_000 };
  return { message: detail.split(/\r?\n/)[0]?.slice(0, 32) || "gh unavailable", retryAfterMs: 45_000 };
};

const exec = promisify(execFile);
const fetchPrViaGh = async (url: string, timeoutMs = 4_500): Promise<PrGhMetadata> => {
  const { stdout } = await exec("gh", [
    "pr", "view", url, "--json", "number,title,state,isDraft,mergedAt,url,headRefName,baseRefName,reviewDecision,statusCheckRollup",
  ], { timeout: timeoutMs });
  const metadata = parseGhPrJson(stdout, url);
  if (!metadata) throw new Error("Invalid gh PR response");
  return metadata;
};

interface FetchPool {
  running: number;
  readonly waiting: Array<() => void>;
}

const pools = new WeakMap<HudStore, FetchPool>();

export const enrichPrCandidates = async (
  store: HudStore,
  candidates: ReadonlyArray<PrCandidate>,
  nowMs: number,
  options?: {
    readonly fetcher?: (url: string) => Promise<PrGhMetadata>;
    readonly onUpdate?: () => void;
    readonly maxConcurrent?: number;
  },
): Promise<void> => {
  const scheduled = candidates.filter(({ url }) => {
    const prev = store.prCache.get(url);
    if (prev && (prev.status === "loading" || prev.nextFetchAfterMs > nowMs)) return false;
    store.prCache.set(url, {
      status: "loading", metadata: prev?.metadata ?? null, error: null,
      updatedAtMs: nowMs, nextFetchAfterMs: nowMs + 15_000,
    });
    return true;
  });
  if (!scheduled.length) return;
  const pool: FetchPool = pools.get(store) ?? { running: 0, waiting: [] };
  pools.set(store, pool);
  const limit = Math.max(1, Math.floor(options?.maxConcurrent ?? 3));
  const fetcher = options?.fetcher ?? fetchPrViaGh;
  const refresh = async (url: string): Promise<void> => {
    try {
      const metadata = await fetcher(url);
      const final = metadata.state === "MERGED" || metadata.state === "CLOSED";
      store.prCache.set(url, {
        status: "ready", metadata, error: null, updatedAtMs: nowMs,
        nextFetchAfterMs: nowMs + (final ? 300_000 : 30_000),
      });
    } catch (err) {
      const { message, retryAfterMs } = classifyGhError(err);
      store.prCache.set(url, {
        status: "unavailable", metadata: store.prCache.get(url)?.metadata ?? null, error: message,
        updatedAtMs: nowMs, nextFetchAfterMs: nowMs + retryAfterMs,
      });
    }
    options?.onUpdate?.();
  };
  await Promise.all(scheduled.map(async ({ url }) => {
    if (pool.running >= limit) {
      await new Promise<void>((resolve) => { pool.waiting.push(resolve); });
    } else {
      pool.running++;
    }
    try {
      await refresh(url);
    } finally {
      const next = pool.waiting.shift();
      if (next) next();
      else pool.running--;
    }
  }));
};
