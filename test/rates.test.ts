import assert from "node:assert/strict";
import test from "node:test";
import { parseLiveSessions, shortModelName } from "../src/data.ts";
import { computeUsageCost } from "../src/hud-events.ts";

const usage = { input_tokens: 10_000, output_tokens: 1_000, cache_read_tokens: 5_000, cache_write_tokens: 4_000 };

test("bills Sonnet 5.6 and Opus 5.6 at Gateway rates", () => {
  assert.equal(computeUsageCost("anthropic/claude-sonnet-5.6", usage).costUsd.toFixed(6), "0.022500");
  assert.equal(computeUsageCost("anthropic/claude-opus-5.6", usage).costUsd.toFixed(6), "0.045000");
  assert.equal(computeUsageCost("claude-opus-5-6", usage).costUsd.toFixed(6), "0.045000");
});

test("names Sonnet 5.6 as the lead when a session has no saved model", () => {
  const [session] = parseLiveSessions({ sessions: [{ id: "s" }] });
  assert.equal(shortModelName(session?.model ?? ""), "sonnet-5.6");
  assert.equal(shortModelName("claude-opus-5-6"), "opus-5.6");
});
