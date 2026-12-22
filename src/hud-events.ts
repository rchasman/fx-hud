import { homedir } from "node:os";
import { join } from "node:path";

export type HudLayer = "jev" | "fable" | "astra";

export type HudEventKind =
  | "start"
  | "progress"
  | "tool_start"
  | "tool_end"
  | "done"
  | "error";

export type WorkerTier = "standard" | "fast" | "ultrafast";

export interface TokenUsage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_read_tokens?: number;
  readonly cache_write_tokens?: number;
  readonly reasoning_tokens?: number;
}

export interface JevBar {
  readonly label: string;
  readonly prob: number;
  readonly kind: "choice" | "noul" | "score";
  readonly winner?: boolean;
}

export interface JevLaneCounts {
  readonly inline: number;
  readonly swarm: number;
  readonly advisor: number;
}

export interface HudEvent {
  readonly ts: number;
  readonly fx_pid?: number;
  readonly call_id?: string;
  readonly session_id?: string;
  readonly layer: HudLayer;
  readonly event: HudEventKind;
  readonly id: string;
  readonly cwd?: string;
  readonly model?: string;
  readonly duration_ms?: number;
  readonly cost_usd?: number;
  readonly cost_estimated?: boolean;
  readonly usage?: TokenUsage;
  readonly summary?: string;
  readonly detail?: string;
  readonly prob?: number;
  readonly bars?: ReadonlyArray<JevBar>;
  readonly jev_mode?: "route" | "batch" | "evaluate";
  readonly jev_high_risk?: boolean;
  readonly jev_risk_prob?: number;
  readonly jev_batch_total?: number;
  readonly jev_batch_ok?: number;
  readonly jev_lanes?: JevLaneCounts;
  readonly effort?: string;
  readonly worker_id?: string;
  readonly worker_count?: number;
  readonly tool?: string;
  readonly target?: string;
  readonly ok?: boolean;
  readonly ultrafast?: boolean;
  readonly tier?: WorkerTier;
}

export interface ModelRates {
  readonly inputPerM: number;
  readonly outputPerM: number;
  readonly cacheReadPerM: number;
  readonly cacheWritePerM: number;
  readonly estimated?: boolean;
}

const RATES: Readonly<Record<string, ModelRates>> = {
  "google/gemini-4-neon": {
    inputPerM: 3.0,
    outputPerM: 15.0,
    cacheReadPerM: 0.15,
    cacheWritePerM: 0,
  },
  "google/gemini-4-neon-fast": {
    inputPerM: 5.4,
    outputPerM: 27.0,
    cacheReadPerM: 0.27,
    cacheWritePerM: 0,
  },
  "openai/gpt-6.3-astra": {
    inputPerM: 8.0,
    outputPerM: 40.0,
    cacheReadPerM: 0.4,
    cacheWritePerM: 10.0,
  },
  "openai/gpt-6.3-astra-fast": {
    inputPerM: 16.0,
    outputPerM: 80.0,
    cacheReadPerM: 0.8,
    cacheWritePerM: 20.0,
  },
  "openai/gpt-6.2-astra": {
    inputPerM: 8.0,
    outputPerM: 40.0,
    cacheReadPerM: 0.4,
    cacheWritePerM: 10.0,
  },
  "openai/gpt-6.2-astra-fast": {
    inputPerM: 16.0,
    outputPerM: 80.0,
    cacheReadPerM: 0.8,
    cacheWritePerM: 20.0,
  },
  "openai/gpt-6.2-astra-ultrafast": {
    inputPerM: 24.0,
    outputPerM: 120.0,
    cacheReadPerM: 1.2,
    cacheWritePerM: 30.0,
    estimated: true,
  },
  "claude-fable-5-2": {
    inputPerM: 8.0,
    outputPerM: 40.0,
    cacheReadPerM: 0.2,
    cacheWritePerM: 10.0,
  },
  "anthropic/claude-fable-5.2": {
    inputPerM: 8.0,
    outputPerM: 40.0,
    cacheReadPerM: 0.2,
    cacheWritePerM: 10.0,
  },
  "anthropic/claude-sonnet-5.6": {
    inputPerM: 2.0,
    outputPerM: 10.0,
    cacheReadPerM: 0.1,
    cacheWritePerM: 2.5,
  },
  "anthropic/claude-opus-5.6": {
    inputPerM: 4.0,
    outputPerM: 20.0,
    cacheReadPerM: 0.2,
    cacheWritePerM: 5.0,
  },
  "claude-opus-5-6": {
    inputPerM: 4.0,
    outputPerM: 20.0,
    cacheReadPerM: 0.2,
    cacheWritePerM: 5.0,
  },
  "anthropic/claude-opus-5.5": {
    inputPerM: 4.0,
    outputPerM: 20.0,
    cacheReadPerM: 0.2,
    cacheWritePerM: 5.0,
  },
  "anthropic/claude-opus-5.5-fast": {
    inputPerM: 8.0,
    outputPerM: 40.0,
    cacheReadPerM: 0.4,
    cacheWritePerM: 10.0,
  },
  "typesafe-ai/jev": {
    inputPerM: 0.042,
    outputPerM: 0,
    cacheReadPerM: 0,
    cacheWritePerM: 0,
  },
  "jev-latest": {
    inputPerM: 0.042,
    outputPerM: 0,
    cacheReadPerM: 0,
    cacheWritePerM: 0,
  },
};

export const HUD_DIR = join(homedir(), ".fx", "hud");
export const HUD_EVENTS_PATH = join(HUD_DIR, "events.jsonl");

export const resolveRates = (
  model: string,
  options?: { readonly fast?: boolean; readonly ultrafast?: boolean; readonly tier?: WorkerTier },
): ModelRates | undefined => {
  if (model === "openai/gpt-6.3-astra") {
    if (options?.tier === "fast" || options?.fast) {
      return RATES["openai/gpt-6.3-astra-fast"];
    }
    return RATES["openai/gpt-6.3-astra"];
  }
  if (model === "openai/gpt-6.2-astra") {
    if (options?.tier === "ultrafast" || options?.ultrafast) {
      return RATES["openai/gpt-6.2-astra-ultrafast"];
    }
    if (options?.tier === "fast" || options?.fast) {
      return RATES["openai/gpt-6.2-astra-fast"];
    }
    return RATES["openai/gpt-6.2-astra"];
  }
  if (model === "anthropic/claude-opus-5.5" && (options?.fast || options?.tier === "fast")) {
    return RATES["anthropic/claude-opus-5.5-fast"];
  }
  if (model === "google/gemini-4-neon" && (options?.fast || options?.tier === "fast")) {
    return RATES["google/gemini-4-neon-fast"];
  }
  if (model.startsWith("jev-") || model.endsWith("/jev")) {
    return RATES["typesafe-ai/jev"];
  }
  return RATES[model];
};

export const computeUsageCost = (
  model: string,
  usage: TokenUsage | undefined,
  options?: { readonly fast?: boolean; readonly ultrafast?: boolean; readonly tier?: WorkerTier },
): { readonly costUsd: number; readonly estimated: boolean } => {
  if (!usage) {
    return { costUsd: 0, estimated: false };
  }
  const rates = resolveRates(model, options);
  if (!rates) {
    return { costUsd: 0, estimated: true };
  }
  const inputTokens = Math.max(0, usage.input_tokens ?? 0);
  const outputTokens = Math.max(0, usage.output_tokens ?? 0);
  const cacheReadTokens = Math.max(0, usage.cache_read_tokens ?? 0);
  const cacheWriteTokens = Math.max(0, usage.cache_write_tokens ?? 0);
  const nonCachedInput = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
  const effectiveCacheWritePerM = rates.cacheWritePerM > 0 ? rates.cacheWritePerM : rates.inputPerM;

  const costUsd =
    (nonCachedInput / 1_000_000) * rates.inputPerM +
    (outputTokens / 1_000_000) * rates.outputPerM +
    (cacheReadTokens / 1_000_000) * rates.cacheReadPerM +
    (cacheWriteTokens / 1_000_000) * effectiveCacheWritePerM;

  return { costUsd, estimated: Boolean(rates.estimated) };
};
