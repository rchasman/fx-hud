import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTestApp } from "tui";
import { createAgent } from "tui/agent";
import { createHudAppBundle } from "../src/app.ts";
import { computeHud, createInitialStore, ingestNewEvents, readSessionLog } from "../src/data.ts";
import { areChangesRelevant, enrichPrCandidates, openPrsForHierarchy, parseGhPrJson, prLifecycleState } from "../src/pr-enrichment.ts";
import { seedDemoStore } from "../src/demo.ts";
import { PixelSurface } from "../src/pixel-engine.ts";
import { BrailleOverlay, drawIsoHierarchyPixels, IsoParticleSystem, prHue } from "../src/iso-stage.ts";
import { classifyLayout } from "../src/layout.ts";
import { PALETTE } from "../src/theme.ts";
import type { CliOptions, ComputedHud, PrCiSummary, PrItem } from "../src/types.ts";

const baseOpts = (overrides?: Partial<CliOptions>): CliOptions => ({
  follow: false,
  dock: "right",
  snapshot: false,
  json: false,
  demo: true,
  showcase: false,
  reducedMotion: true,
  noColor: false,
  ...overrides,
});

const FIXED_NOW = 1_796_601_500_000;

test("tailer carries partial lines, counts malformed lines, and resets on truncation and rotation", () => {
  const dir = mkdtempSync(join(tmpdir(), "fx-hud-tail-"));
  const filePath = join(dir, "events.jsonl");
  try {
    const store = createInitialStore(baseOpts({ demo: false }));
    const ev1 = JSON.stringify({
      ts: FIXED_NOW - 1_000,
      layer: "jev",
      event: "done",
      id: "j1",
      cost_usd: 0.0001,
      duration_ms: 210,
      summary: "[choice] lane=swarm",
      prob: 0.82,
      ok: true,
    });
    // Write one complete line, one malformed line, and a partial third line
    writeFileSync(filePath, `${ev1}\nnot-json\n{"ts":${FIXED_NOW},"layer":"fable","event":"done","id":"f1"`);

    const added1 = ingestNewEvents(store, FIXED_NOW, { eventsPath: filePath, animateAllowed: false });
    assert.equal(added1, true);
    assert.equal(store.allEvents.length, 1);
    assert.equal(store.malformedLines, 1);

    // Finish the partial third line
    appendFileSync(filePath, `,"cost_usd":0.25,"duration_ms":1200,"summary":"100 out","ok":true}\n`);
    const added2 = ingestNewEvents(store, FIXED_NOW, { eventsPath: filePath, animateAllowed: false });
    assert.equal(added2, true);
    assert.equal(store.allEvents.length, 2);

    // Deduplicate cost if identical completion arrives twice
    appendFileSync(filePath, `${ev1}\n`);
    ingestNewEvents(store, FIXED_NOW, { eventsPath: filePath, animateAllowed: false });
    const hud = computeHud(store, FIXED_NOW);
    assert.ok(Math.abs(hud.jevCost - 0.0001) < 1e-9);
    assert.ok(Math.abs(hud.fableCost - 0.25) < 1e-9);

    // Truncate file -> resets store cleanly
    writeFileSync(filePath, `${ev1}\n`);
    ingestNewEvents(store, FIXED_NOW, { eventsPath: filePath, animateAllowed: false });
    assert.equal(store.allEvents.length, 1);

    // Rotate file (new inode) -> resets store cleanly
    const rotatedPath = join(dir, "events-old.jsonl");
    renameSync(filePath, rotatedPath);
    writeFileSync(filePath, `${ev1}\n`);
    ingestNewEvents(store, FIXED_NOW, { eventsPath: filePath, animateAllowed: false });
    assert.equal(store.allEvents.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session logs distinguish PR outputs from references and scope child and MCP results to the active session", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "fx-hud-pr-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createInitialStore(baseOpts({ demo: false }));
  const parent = { id: "test-pr-parent", pid: 901, model: "test", state: "idle", title: "Parent",
    createdAtMs: FIXED_NOW - 10_000, updatedAtMs: FIXED_NOW, workspaceRoot: dir,
    agents: [{ id: "test-pr-child", name: "scout", model: "test", state: "idle" }] };
  const other = { ...parent, id: "test-pr-other", pid: 902, agents: [] };
  store.liveSessions = [parent, other];
  store.activeSessionId = parent.id;
  const url = (n: number) => `https://github.com/team/hud/pull/${n}`;
  const shell = (id: string, command: string, preview: string) => [
    { type: "tool_call", data: { tool_name: "shell", call_id: id, args: { command } } },
    { type: "tool_result", data: { call_id: id, preview } },
  ];
  const load = (id: string, items: readonly object[]) => {
    const path = join(mkdtempSync(join(dir, `${id}-`)), "log.jsonl");
    const lines = items.map((item, i) => JSON.stringify({ kind: "item", ts: FIXED_NOW - 100 + i, ...item }));
    writeFileSync(path, lines.join("\n") + "\n");
    const snap = readSessionLog(id, "test", "idle", store.sessionCache, path);
    assert.ok(snap?.prCandidates);
    return snap.prCandidates;
  };
  const lead = load(parent.id, [
    ...shell("new", "gh pr create", `${url(42)}/files?diff=split`),
    ...shell("view", "gh pr view 37", `${url(37)}#issuecomment-43`),
    { type: "assistant", data: { text: `Opened PR ${url(36)}.` } },
    { type: "assistant", data: { text: url(41) } },
    ...shell("update", "gh pr edit 41", `${url(41)}/checks`),
    { type: "assistant", data: { text: url(41) } },
    { type: "tool_result", data: { tool_name: "read_file", preview: url(51) } },
    ...shell("history", "git log --oneline", url(52)),
    ...shell("list", "gh pr list", url(53)),
  ]);
  assert.deepEqual(lead.map(pr => [pr.url, pr.kind, pr.source]), [
    [url(41), "output", "gh pr edit"], [url(36), "reference", "assistant"],
    [url(37), "reference", "gh pr view"], [url(42), "output", "gh pr create"],
  ]);
  assert.equal(lead[0]?.firstSeenTs, FIXED_NOW - 95);
  assert.equal(lead[0]?.lastSeenTs, FIXED_NOW - 92);
  load("test-pr-child", [
    { type: "tool_running", data: { call_id: "merge", tool_name: "bash", arguments_json: JSON.stringify({ command: "gh pr merge 12" }) } },
    { type: "tool_result", data: { call_id: "merge", output: url(12) } },
  ]);
  load(other.id, shell("other", "gh pr create", url(99)));
  store.clearedAtMs = FIXED_NOW - 500;
  const event = { ts: FIXED_NOW, fx_pid: parent.pid, id: "run", summary: "Created PR" };
  store.allEvents = [
    { ...event, layer: "astra", event: "done", worker_id: "worker", detail: url(28) },
    { ...event, layer: "fable", event: "done", id: "review", summary: `See ${url(29)}` },
    { ...event, layer: "astra", event: "done", fx_pid: other.pid, detail: url(98) },
    { ...event, layer: "astra", event: "done", ts: store.clearedAtMs - 1, detail: url(97) },
  ];
  const hud = computeHud(store, FIXED_NOW);
  assert.deepEqual(hud.prs.map(pr => [pr.key, pr.kind, pr.source]), [
    ["team/hud#28", "output", "astra:worker"], ["team/hud#29", "reference", "fable:review"],
    ["team/hud#41", "output", "LEAD gh pr edit"], ["team/hud#36", "reference", "LEAD assistant"],
    ["team/hud#37", "reference", "LEAD gh pr view"], ["team/hud#42", "output", "LEAD gh pr create"],
    ["team/hud#12", "output", "subagent:scout gh pr merge"],
  ]);
  store.activeSessionId = other.id;
  assert.deepEqual(computeHud(store, FIXED_NOW).prs.map(pr => pr.number), [98, 99]);
});

const uncachedPr = () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  store.prCache.clear();
  const candidate = computeHud(store, FIXED_NOW).prs.find(pr => pr.number === 42);
  assert.ok(candidate);
  assert.equal(candidate.enrichStatus, "idle");
  return { store, candidate };
};

test("gh enrichment coalesces in-flight reads, caches parsed metadata and refreshes stale open PRs", async () => {
  const { store, candidate } = uncachedPr();
  const calls: string[] = [];
  const options = { fetcher: async (url: string) => {
    calls.push(url);
    const metadata = parseGhPrJson(JSON.stringify({
      number: 42, title: "Fix the HUD", state: "OPEN", isDraft: false, headRefName: "fix/hud", baseRefName: "main",
      reviewDecision: "REVIEW_REQUIRED", statusCheckRollup: [
        { status: "COMPLETED", conclusion: "SUCCESS" }, { state: "PENDING" }, { state: "ERROR" },
      ],
    }), url);
    assert.ok(metadata);
    return metadata;
  } };
  const first = enrichPrCandidates(store, [candidate], FIXED_NOW, options);
  assert.equal(store.prCache.get(candidate.url)?.status, "loading");
  await Promise.all([first, enrichPrCandidates(store, [candidate], FIXED_NOW, options)]);
  await enrichPrCandidates(store, [candidate], FIXED_NOW + 29_999, options);
  assert.deepEqual(calls, [candidate.url]);
  assert.equal(store.prCache.get(candidate.url)?.status, "ready");
  const pr = computeHud(store, FIXED_NOW).prs.find(item => item.number === 42);
  assert.equal(pr?.enrichStatus, "ready");
  assert.deepEqual(pr?.metadata, {
    url: candidate.url, number: 42, title: "Fix the HUD", state: "OPEN", isDraft: false, mergedAt: null,
    headRefName: "fix/hud", baseRefName: "main", reviewDecision: "REVIEW_REQUIRED",
    ciStatus: "fail", ciTotal: 3, ciPassed: 1, ciPending: 1, ciFailed: 1,
  });
  await enrichPrCandidates(store, [candidate], FIXED_NOW + 30_000, options);
  assert.deepEqual(calls, [candidate.url, candidate.url]);
});

for (const failure of [
  { code: "ENOENT", message: "gh not installed", delay: 120_000 },
  { code: "ETIMEDOUT", message: "network offline", delay: 30_000 },
]) {
  test(`gh ${failure.code} leaves PRs visible without invented metadata and backs off`, async () => {
    const { store, candidate } = uncachedPr();
    let attempts = 0;
    const options = { fetcher: async () => {
      attempts++;
      throw Object.assign(new Error("fetch failed"), { code: failure.code });
    } };
    await enrichPrCandidates(store, [candidate], FIXED_NOW, options);
    const entry = store.prCache.get(candidate.url);
    assert.equal(entry?.status, "unavailable");
    assert.equal(entry.error, failure.message);
    assert.equal(entry.nextFetchAfterMs, FIXED_NOW + failure.delay);
    const visible = computeHud(store, FIXED_NOW).prs.find(pr => pr.url === candidate.url);
    assert.equal(visible?.enrichStatus, "unavailable");
    assert.equal(visible.enrichError, failure.message);
    assert.equal(visible.metadata, null);
    await enrichPrCandidates(store, [candidate], FIXED_NOW + failure.delay - 1, options);
    assert.equal(attempts, 1);
    await enrichPrCandidates(store, [candidate], FIXED_NOW + failure.delay, options);
    assert.equal(attempts, 2);
  });
}

test("layout classifier classifies all 4 viewports with hysteresis", () => {
  assert.equal(classifyLayout(58, 42, null), "sidebar");
  assert.equal(classifyLayout(124, 32, null), "wide");
  assert.equal(classifyLayout(104, 12, null), "strip");
  assert.equal(classifyLayout(38, 16, null), "compact");
  // Hysteresis keeps wide at 105 cols when coming from wide
  assert.equal(classifyLayout(105, 30, "wide"), "wide");
});

test("renders cleanly across all 4 responsive viewports and size sweep without throws", () => {
  const viewports: ReadonlyArray<readonly [number, number, string]> = [
    [58, 42, "sidebar"],
    [64, 50, "sidebar-tall"],
    [124, 32, "wide"],
    [104, 12, "strip"],
    [40, 20, "compact"],
    [34, 14, "compact-tiny"],
  ];

  for (const [cols, rows, name] of viewports) {
    const store = createInitialStore(baseOpts());
    seedDemoStore(store, FIXED_NOW);
    const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
    const app = createTestApp({ ...bundle.options, columns: cols, rows });
    app.settle();
    const lines = app.screen();
    assert.equal(lines.length, rows, `${name}: expected ${rows} rows`);
    const text = lines.join("\n");
    assert.ok(text.includes("LEAD"), `${name}: missing LEAD`);
    assert.ok(text.includes("JEV") || text.includes("ROUTE"), `${name}: missing JEV/ROUTE`);
    assert.ok(text.includes("SWARM"), `${name}: missing SWARM`);
    assert.ok(text.includes("ADVISOR"), `${name}: missing ADVISOR`);
    assert.ok(text.includes("$12.64"), `${name}: missing LEAD cost`);
  }

  // Size sweep across unusual dimensions
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 80, rows: 24 });
  for (const cols of [30, 42, 52, 74, 96, 118, 160]) {
    for (const rows of [10, 15, 24, 36, 48]) {
      app.resize(cols, rows);
      app.settle();
      assert.equal(app.screen().length, rows);
    }
  }
});

test("scrollable live TRACES in Monitor, detail drawer copy, and parallel tool dodecahedrons", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 68, rows: 46 });
  app.settle();

  // Parallel active tools appear live at the top of TRACES grouped under a parallel tree header
  const initialScreen = app.screen().join("\n");
  assert.ok(initialScreen.includes("● live"), "expected live indicator in TRACES header");
  assert.ok(initialScreen.includes("∥ 3 parallel tools"), "expected parallel tools hierarchy header");
  assert.ok(initialScreen.includes("├─"), "expected tree branch connector");
  assert.ok(initialScreen.includes("└─"), "expected tree end connector");
  assert.ok(initialScreen.includes("✎"), "expected unique edit_file glyph");
  assert.ok(initialScreen.includes("⌕"), "expected unique grep_files glyph");
  assert.ok(initialScreen.includes("▸"), "expected unique shell glyph");
  assert.ok(initialScreen.includes("edit_file iso-st"), "expected first parallel tool live");
  assert.ok(initialScreen.includes("grep_files Brail"), "expected second parallel tool live");

  // Scroll TRACES down with keyboard/wheel and jump back to live top with `g`
  app.press("down");
  app.press("down");
  assert.equal(store.traceScrollOffset, 2);
  assert.ok(app.screen().join("\n").includes("↑ +2"), "expected scroll offset badge");
  app.press("g");
  assert.equal(store.traceScrollOffset, 0);

  // Click a live trace row to open inspector drawer and copy JSON with `y`
  const traceRowY = app.screen().findIndex((l) => l.includes("edit_file iso-st"));
  assert.ok(traceRowY >= 0);
  app.click(12, traceRowY);
  assert.ok(store.detail !== null, "expected detail drawer to open");
  app.press("y");
  const copied = app.copied();
  assert.equal(copied.length, 1);
  assert.ok(copied[0]?.includes("edit_file"));

  // Key `2` switches directly to Sessions (Trace tab removed)
  app.press("escape");
  assert.equal(store.detail, null);
  app.press("2");
  assert.equal(store.activeTab, "sessions");
});

test("Live Panel cycles through full-height wide views and reopens after hiding", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 124, rows: 34 });
  app.settle();
  assert.equal(store.panelMode, "traces");
  assert.equal(app.find("TRACES"), null);
  app.press("v");
  assert.equal(store.showTraces, true);
  assert.equal(store.panelMode, "swarm");
  assert.equal(app.find("TRACES")?.y, 2);
  const workerRow = app.screen().find((line) => line.includes("pixel") && line.includes("$"));
  assert.ok(workerRow?.includes("✓"));
  app.press("t");
  assert.equal(app.find("TRACES"), null);
  app.press("V");
  assert.equal(store.panelMode, "flow");
  assert.ok(app.find("CONTEXT FLOW"));
  assert.ok(app.find("spectrum"));
  assert.ok(app.screen().at(-2)?.includes("ADVISOR"));
  app.press("v");
  assert.equal(store.panelMode, "traces");
  assert.ok(app.find("● live"));
  assert.equal(app.find("CONTEXT FLOW"), null);
});

test("56-column sidebar fits tool targets and switches Live Panel modes by click", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 56, rows: 42 });
  app.settle();
  const header = app.find("TRACES");
  assert.ok(header);
  const traces = app.screen().slice(header.y + 2).join("\n");
  assert.match(traces, /shell npm test/);
  assert.match(traces, /edit_file iso-stage\.ts/);
  const chips = app.screen()[header.y + 1];
  assert.ok(chips && chips.includes("pixel") && chips.includes("layout"));
  app.click(chips.indexOf("pixel"), header.y + 1);
  assert.equal(store.detail?.title, "worker:pixel");
  app.press("escape");
  for (const mode of ["swarm", "flow", "traces"]) {
    const x = app.screen()[header.y]!.indexOf(mode.toUpperCase());
    assert.ok(x >= 0);
    app.click(x, header.y);
    assert.equal(store.panelMode, mode);
  }
  app.press("down");
  const badge = app.find("↑ +1");
  assert.ok(badge);
  app.click(badge.x, badge.y);
  assert.equal(store.traceScrollOffset, 0);
});

test("mouse clicks switch tabs and inspect worker rows", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 60, rows: 42 });
  app.settle();

  // Click worker row "pixel" in Monitor view -> opens non-blocking inspector drawer
  const pixelPos = app.find("pixel");
  assert.ok(pixelPos !== null, "expected pixel worker on screen");
  app.click(pixelPos.x, pixelPos.y);
  assert.ok(store.detail !== null);
  assert.equal(store.detail.title, "worker:pixel");

  // While drawer is STILL OPEN, click "Sessions" tab directly (must not be blocked!)
  const sessionsTabPos = app.find("Sessions");
  assert.ok(sessionsTabPos !== null);
  app.click(sessionsTabPos.x + 1, sessionsTabPos.y);
  assert.equal(store.activeTab, "sessions");
  assert.equal(store.detail, null);
  assert.ok(app.screen().join("\n").includes("LIVE FX SESSIONS"));
});

test("springs settle and particles drain cleanly with advancing clock", () => {
  let clockNow = FIXED_NOW;
  const store = createInitialStore(baseOpts({ reducedMotion: false }));
  seedDemoStore(store, clockNow);
  store.particles.push({
    id: 99,
    layer: "astra",
    direction: "out",
    bornMs: clockNow,
    durationMs: 600,
    intensity: 1,
  });

  const bundle = createHudAppBundle(store, baseOpts({ reducedMotion: false }), {
    now: () => clockNow,
  });
  const app = createTestApp({ ...bundle.options, columns: 58, rows: 42 });
  app.settle();

  for (let step = 0; step < 50; step += 1) {
    clockNow += 20;
    app.advance(20);
  }
  assert.equal(store.particles.length, 0, "particles should drain after 1000ms");
});

test("NO_COLOR mode uses monochrome theme with zero RGB styles", () => {
  const store = createInitialStore(baseOpts({ noColor: true }));
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts({ noColor: true }), {
    now: () => FIXED_NOW,
  });
  const app = createTestApp({ ...bundle.options, columns: 58, rows: 42 });
  app.settle();

  const screen = app.screen().join("\n");
  assert.ok(screen.includes("LEAD"));
  assert.ok(screen.includes("┏") || screen.includes("╭"));

  // Check sampled cells carry no hex truecolor fg/bg
  for (let y = 0; y < 10; y += 1) {
    for (let x = 0; x < 40; x += 4) {
      const cell = app.cell(x, y);
      assert.equal(typeof cell.fg === "string" && cell.fg.startsWith("#"), false);
      assert.equal(typeof cell.bg === "string" && cell.bg.startsWith("#"), false);
    }
  }
});

const stageDemo = (columns = 180, rows = 80, prepare?: (store: ReturnType<typeof createInitialStore>) => void) => {
  const opts = baseOpts({ showcase: true });
  const store = createInitialStore(opts);
  seedDemoStore(store, FIXED_NOW);
  prepare?.(store);
  const hud = computeHud(store, FIXED_NOW);
  const rect = { x: 0, y: 0, columns, rows };
  const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: rect.columns, rows: rect.rows });
  app.settle();
  const draw = (yaw: number, pointer = { x: -1, y: -1 }, advisorApproach?: number) => {
    const surface = new PixelSurface();
    surface.reset(rect.columns, rect.rows, 0);
    return drawIsoHierarchyPixels(surface, new BrailleOverlay(), rect, hud, hud.neonCtxRatio, [],
      0, yaw, true, pointer, new IsoParticleSystem(), true, advisorApproach);
  };
  return { app, draw, store, rect, hud };
};

const hoverPr = ({ app, draw }: ReturnType<typeof stageDemo>, number: number) => {
  const anchor = draw(0).prNodules.find(n => n.pr.number === number);
  assert.ok(anchor, `missing anchor for PR #${number}`);
  app.input(`\x1b[<35;${anchor.cellX + 1};${anchor.cellY + 1}M`);
  app.settle();
  return app.screen().join("\n");
};

test("PR lifecycle determines cap hue independently of CI and favours open outputs for hierarchy", () => {
  const { hud } = stageDemo();
  const [output, ref] = hud.prs;
  assert.ok(output?.metadata && ref?.metadata);
  const metadata = output.metadata;
  const pr = (state: string, isDraft = false, ciStatus: PrCiSummary = "pass"): PrItem =>
    ({ ...output, metadata: { ...metadata, state, isDraft, ciStatus } });
  const checks: PrCiSummary[] = ["pass", "fail", "pending", "none", "unknown"];
  for (const ci of checks) assert.equal(prHue(pr("open", false, ci)), PALETTE.ok);
  assert.equal(prHue(pr("OPEN", true)), PALETTE.ok);
  assert.equal(prHue(pr("CLOSED")), PALETTE.err);
  assert.equal(prHue(pr("CLOSED", true)), PALETTE.err);
  assert.equal(prHue(pr("merged")), PALETTE.fable);
  assert.equal(prHue(pr("other", true)), 0x4e6782);
  const missing = { ...output, metadata: null };
  assert.equal(prHue(missing), 0x4e6782);
  assert.equal(prLifecycleState(missing), "UNKNOWN");
  const openRef = { ...ref, metadata: { ...ref.metadata, state: "OPEN" } };
  assert.deepEqual(openPrsForHierarchy([openRef, output]), [output]);
  assert.deepEqual(openPrsForHierarchy([openRef, pr("closed")]), []);
  assert.equal(areChangesRelevant([openRef, pr("merged")]), false);
  assert.equal(areChangesRelevant([ref]), true);
  assert.equal(areChangesRelevant([ref], 1), true);
  assert.equal(areChangesRelevant([pr("merged")], output.lastSeenTs + 1), true);
  assert.equal(areChangesRelevant([pr("merged")], output.lastSeenTs), false);
  for (const prs of [[], [openRef], [pr("closed")], [missing], [output, pr("merged")]]) {
    assert.equal(areChangesRelevant(prs), true);
  }
});

test("closed drafts stay CLOSED in the PR inspector", () => {
  const { app, draw, store } = stageDemo(130, 38, store => {
    const url = "https://github.com/rchasman/fx-hud/pull/42";
    const entry = store.prCache.get(url);
    assert.ok(entry?.metadata);
    store.prCache.set(url, { ...entry, metadata: { ...entry.metadata, state: "closed", isDraft: true } });
  });
  const cap = draw(0).prNodules.find(n => n.pr.number === 42);
  assert.ok(cap);
  app.click(cap.cellX, cap.cellY);
  assert.equal(Object.fromEntries(store.detail?.summaryRows ?? []).State, "CLOSED");
});

test("references and outputs from other sessions never hide or parent active files", () => {
  for (const state of ["MERGED", "OPEN"]) {
    const { hud, draw, app } = stageDemo(130, 38, store => {
      const [active, other] = store.liveSessions;
      assert.ok(active && other);
      const snap = store.sessionCache.get(active.id);
      const second = store.sessionCache.get(other.id);
      const output = snap?.prCandidates?.find(pr => pr.kind === "output");
      const ref = snap?.prCandidates?.find(pr => pr.kind === "reference");
      assert.ok(snap && second && output && ref);
      store.sessionCache.set(active.id, { ...snap, prCandidates: [ref] });
      store.sessionCache.set(other.id, { ...second, prCandidates: [output] });
      for (const [url, entry] of store.prCache) {
        assert.ok(entry.metadata);
        store.prCache.set(url, { ...entry, metadata: { ...entry.metadata, state } });
      }
      store.scope = "all";
    });
    assert.equal(hud.prs.length, 2);
    assert.equal(hud.modifiedFiles.length, 3);
    assert.equal(draw(0).fileNodules.length, 3);
    assert.equal(draw(0).hierarchicalChanges, false);
    assert.doesNotMatch(app.screen().join("\n"), /└─ CHANGES/);
  }
});

test("only edits after the last active merge survive, including re-edits logged out of order", t => {
  const dir = mkdtempSync(join(tmpdir(), "fx-hud-edits-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { hud, draw } = stageDemo(130, 38, store => {
    const id = store.activeSessionId;
    assert.ok(id);
    const snap = store.sessionCache.get(id);
    const output = snap?.prCandidates?.find(pr => pr.kind === "output");
    assert.ok(output);
    const log = join(dir, "log.jsonl");
    const end = (offset: number, paths: string[]) => JSON.stringify({ kind: "item", type: "turn_end", ts: FIXED_NOW + offset,
      data: { files: paths.map(path => ({ path, action: "edit" })) } });
    writeFileSync(log, [end(-5, ["old.ts", "again.ts"]), end(0, ["at-merge.ts"]), end(5, ["again.ts"]), end(-1, ["again.ts"])].join("\n"));
    const edits = readSessionLog(id, "test", "idle", store.sessionCache, log);
    assert.ok(edits);
    assert.equal(edits.modifiedFileTimes?.["again.ts"], FIXED_NOW + 5);
    store.sessionCache.set(id, { ...edits, prCandidates: [output] });
    const mergedAt = new Date(FIXED_NOW).toISOString();
    const metadata = parseGhPrJson(JSON.stringify({ number: 42, title: "Merged", state: "MERGED", mergedAt }), output.url);
    assert.equal(metadata?.mergedAt, mergedAt);
    store.prCache.set(output.url, { status: "ready", metadata, error: null, updatedAtMs: FIXED_NOW, nextFetchAfterMs: FIXED_NOW });
  });
  assert.deepEqual(hud.modifiedFiles, ["again.ts"]);
  assert.deepEqual(draw(0).fileNodules.map(n => n.path), ["again.ts"]);
  assert.equal(draw(0).hierarchicalChanges, false);
});

test("PR terrace and label sit above changes on sidebar and wide monitors", () => {
  for (const columns of [56, 120]) {
    const opts = baseOpts();
    const store = createInitialStore(opts);
    seedDemoStore(store, FIXED_NOW);
    const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
    const app = createTestApp({ ...bundle.options, columns, rows: 44 });
    app.settle();
    const screen = app.screen();
    const parent = screen.findIndex(line => line.includes("PRS 1 · 1 REF"));
    const child = screen.findIndex(line => line.includes("└─ CHANGES 3f"));
    assert.ok(parent >= 0 && child > parent, `${columns} columns: parent ${parent}, child ${child}`);
  }
});

test("merged output removes the changes deck, caps and file count", () => {
  const { app, draw, hud } = stageDemo(130, 38, store => {
    for (const [url, entry] of store.prCache) {
      assert.ok(entry.metadata);
      store.prCache.set(url, { ...entry, metadata: { ...entry.metadata, state: "MERGED" } });
    }
  });
  assert.deepEqual(hud.modifiedFiles, []);
  assert.equal(draw(0).fileNodules.length, 0);
  assert.doesNotMatch(app.screen().join("\n"), /CHANGES|\b\d+f\b/);
  const surface = new PixelSurface();
  const rect = { x: 0, y: 0, columns: 130, rows: 38 };
  surface.reset(rect.columns, rect.rows, 0);
  const stale = drawIsoHierarchyPixels(surface, new BrailleOverlay(), rect, { ...hud, modifiedFiles: ["stale.ts"] },
    hud.neonCtxRatio, [], 0, 0, true, { x: -1, y: -1 }, new IsoParticleSystem());
  assert.deepEqual(stale.fileNodules, []);
});

test("PR and CHANGES docks are distinct and real pointer moves distinguish output and reference PRs", () => {
  const stage = stageDemo(130, 38);
  const screen = stage.app.screen().join("\n");
  assert.match(screen, /PRS 1 · 1 REF/);
  assert.match(screen, /└─ CHANGES 3f/);
  const anchors = stage.draw(0);
  assert.equal(anchors.fileNodules.length, 3);
  assert.ok(Math.max(...anchors.prNodules.map(n => n.cellY)) < Math.min(...anchors.fileNodules.map(n => n.cellY)));
  assert.deepEqual(anchors.prNodules.map(n => n.pr.number), [42, 37]);
  const output = hoverPr(stage, 42);
  assert.match(output, /PR #42 · OPEN/);
  assert.match(output, /Coherent 2-pane HUD and rigid 3D stage/);
  assert.match(output, /CI 4\/4 pass · approved · output/);
  const reference = hoverPr(stage, 37);
  assert.match(reference, /PR #37 · MERGED \(REF\)/);
  assert.match(reference, /CI 3\/3 pass · approved · ref/);
  assert.doesNotMatch(reference, /\boutput\b/i);
});

test("unavailable gh metadata leaves an interactive PR with a visible hover error", () => {
  const stage = stageDemo(130, 38, store => {
    store.prCache.set("https://github.com/rchasman/fx-hud/pull/42", {
      status: "unavailable", metadata: null, error: "gh not installed",
      updatedAtMs: FIXED_NOW, nextFetchAfterMs: FIXED_NOW + 120_000,
    });
  });
  const screen = hoverPr(stage, 42);
  assert.match(screen, /PR #42 · OUTPUT/);
  assert.match(screen, /gh unavailable \(gh not installed\)/);
  assert.doesNotMatch(screen, /CI 4\/4 pass/);
});

test("clicking an output PR opens its inspector and copies its enriched JSON", () => {
  const { app, draw, store } = stageDemo(130, 38);
  const anchor = draw(0).prNodules.find(n => n.pr.number === 42);
  assert.ok(anchor);
  app.click(anchor.cellX, anchor.cellY);
  assert.ok(store.detail);
  assert.equal(store.detail.title, "PR #42 · rchasman/fx-hud");
  const rows = Object.fromEntries(store.detail.summaryRows);
  assert.match(rows.Origin, /^System output/);
  assert.equal(rows.State, "OPEN");
  assert.equal(rows.Branch, "rdc/hud-coherence → main");
  assert.equal(rows.Checks, "pass (4 pass, 0 fail, 0 pending)");
  app.press("y");
  assert.deepEqual(app.copied(), [store.detail.jsonBody]);
  assert.deepEqual(JSON.parse(store.detail.jsonBody), anchor.pr);
});

test("a session with changes and no PRs keeps its file dock without PR nodules", () => {
  const { app, draw } = stageDemo(130, 38, store => {
    const id = store.activeSessionId;
    assert.ok(id);
    const snap = store.sessionCache.get(id);
    assert.ok(snap);
    store.sessionCache.set(id, { ...snap, prCandidates: [] });
  });
  const anchors = draw(0);
  assert.equal(anchors.prNodules.length, 0);
  assert.deepEqual(anchors.fileNodules.map(n => n.name), ["iso-stage.ts", "monitor-view.ts", "detail-dialog.ts"]);
  const screen = app.screen().join("\n");
  assert.match(screen, /CHANGES 3f/);
  assert.doesNotMatch(screen, /\bPRS\b|PR #/);
});

test("advisor follows rex through the return window and switches to LEAD without moving the camera", () => {
  const consult = (elapsed?: number, restart = false) => stageDemo(180, 80, store => {
    const start = store.allEvents.find(ev => ev.layer === "fable" && ev.event === "start");
    assert.ok(start);
    store.allEvents = [...store.allEvents.filter(ev => ev !== start), { ...start, worker_id: "rex" }];
    if (elapsed !== undefined) {
      store.allEvents.push({ ...start, event: "done", ts: FIXED_NOW - elapsed });
    }
    if (restart) store.allEvents.push({ ...start, id: "lead-consult", ts: FIXED_NOW });
  });
  const active = consult();
  assert.equal(active.hud.fableTargetWorkerId, "rex");
  assert.ok(active.hud.unifiedTraces.some(trace => trace.title === "advisor → rex (high)"));
  const raised = active.draw(0);
  const rex = raised.workers.find(anchor => anchor.worker.id === "rex");
  assert.ok(rex);
  const distance = (point: typeof raised.lead) => Math.hypot(
    raised.advisor.cellX - point.cellX, raised.advisor.cellY - point.cellY,
  );
  const home = active.draw(0, undefined, 0);
  assert.ok(distance(rex) < distance(raised.lead) && distance(rex) < distance(home.advisor));
  active.app.click(raised.advisor.cellX, raised.advisor.cellY);
  assert.equal(Object.fromEntries(active.store.detail?.summaryRows ?? []).Target, "worker:rex");

  const returning = consult(3_199);
  assert.equal(returning.hud.mcp.fableActiveWorkerId, null);
  assert.equal(returning.hud.fableTargetWorkerId, "rex");
  assert.deepEqual(returning.draw(0).advisor, raised.advisor);
  const idle = consult(3_200);
  assert.equal(idle.hud.fableTargetWorkerId, null);
  assert.deepEqual(idle.draw(0).advisor, home.advisor);

  const lead = consult(500, true);
  assert.equal(lead.hud.fableTargetWorkerId, null);
  const shoulder = lead.draw(0);
  assert.deepEqual(shoulder.advisor, stageDemo().draw(0).advisor);
  assert.notDeepEqual(shoulder.advisor, raised.advisor);
  assert.deepEqual(shoulder.lead, raised.lead);
  assert.deepEqual(shoulder.swarm, raised.swarm);
});

test("advisor packets connect the crystal to the selected worker on counsel and error return", () => {
  const packets = (failed: boolean) => {
    const { hud, rect } = stageDemo(130, 38, store => {
      const start = store.allEvents.find(ev => ev.layer === "fable" && ev.event === "start");
      assert.ok(start);
      store.allEvents = store.allEvents.map(ev => ev === start ? { ...ev, worker_id: " rex " } : ev);
      if (failed) store.allEvents.push({ ...start, event: "error", worker_id: " trace ", ts: FIXED_NOW });
    });
    const particles = new IsoParticleSystem();
    const surface = new PixelSurface();
    surface.reset(rect.columns, rect.rows, 0);
    drawIsoHierarchyPixels(surface, new BrailleOverlay(), rect, hud, hud.neonCtxRatio, [], 0, 0,
      false, { x: -1, y: -1 }, particles);
    const packet = particles.liveDots.find(dot => dot.channel === (failed ? "ret-advisor" : "adv-direct"));
    const worker = particles.liveDots.find(dot => dot.channel === (failed ? "wk-in-trace" : "wk-in-rex"));
    assert.ok(packet && worker);
    const [x, y] = worker.to;
    assert.deepEqual(failed ? packet.to : packet.from, [x, y, failed ? 6.8 : 6.2]);
    assert.deepEqual(failed ? packet.from : packet.to, [x + 1.4, y - 2.4, 9.8]);
  };
  packets(false);
  packets(true);
});

test("advisor glides closer below lead, holds through the return pulse and stays inspectable at home", () => {
  const active = stageDemo();
  const afterCounsel = (elapsed: number) => stageDemo(180, 80, store => {
    store.allEvents = store.allEvents.filter(ev => ev.layer !== "fable" || ev.event !== "start")
      .map(ev => ev.layer === "fable" && ev.event === "done" ? { ...ev, ts: FIXED_NOW - elapsed } : ev);
  });
  const dormant = afterCounsel(3_200);
  assert.ok(active.hud.fableActive);
  assert.ok(!dormant.hud.fableActive && dormant.hud.mcp.fableDoneAt > 0);
  assert.equal(FIXED_NOW - dormant.hud.mcp.fableDoneAt, 3_200);
  const raised = active.draw(0);
  assert.ok(raised.advisor.cellY > raised.lead.cellY);
  assert.deepEqual(afterCounsel(3_199).draw(0).advisor, raised.advisor);
  const home = dormant.draw(0);
  assert.ok(home.advisor.cellY > raised.advisor.cellY);
  const distance = ({ advisor, lead }: typeof raised) => Math.hypot(advisor.cellX - lead.cellX, advisor.cellY - lead.cellY);
  assert.ok(distance(raised) < distance(home));
  const midway = active.draw(0, undefined, 0.5);
  assert.ok(raised.advisor.cellX < midway.advisor.cellX && midway.advisor.cellX < home.advisor.cellX);
  assert.ok(midway.advisor.cellY < (raised.advisor.cellY + home.advisor.cellY) / 2 - 1);
  for (const stage of [home, midway]) {
    assert.deepEqual(stage.lead, raised.lead);
    assert.deepEqual(stage.swarm, raised.swarm);
    assert.deepEqual(stage.route, raised.route);
  }
  for (const { app, draw, store } of [active, dormant]) {
    const { cellX, cellY } = draw(0).advisor;
    assert.match(draw(0, { x: cellX, y: cellY }).hoverTip?.title ?? "", /^ADVISOR ·/);
    app.click(cellX, cellY);
    assert.match(store.detail?.title ?? "", /^Advisor \(/);
  }
});

test("lead and advisor stage labels stay visible through a full sidebar and wide orbit", () => {
  for (const [columns, rows] of [[56, 44], [120, 34]]) {
    const opts = baseOpts();
    const store = createInitialStore(opts);
    seedDemoStore(store, FIXED_NOW);
    const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
    const app = createTestApp({ ...bundle.options, columns, rows });
    app.settle();
    for (let step = 0; step < 30; step += 1) {
      const stage = app.screen().slice(6, columns === 56 ? 22 : 29);
      for (const label of ["LEAD", "ADVISOR"]) {
        assert.ok(stage.some(line => line.includes(label)), `${columns} columns at ${store.isoYawDeg}°: missing ${label}`);
      }
      app.press("]");
    }
  }
});

test("orbit preserves stage scale, bounds and deterministic tier positions at ±36 degrees", () => {
  const { app, draw, store, rect } = stageDemo();
  const initial = app.screen();
  const orbit = (key: string, yaw: number) => {
    app.press("0");
    for (let step = 0; step < 3; step += 1) app.press(key);
    assert.equal(store.isoYawDeg, yaw);
    const anchors = draw(yaw);
    for (const name of ["LEAD", "JEV", "SWARM", "ADVISOR"]) assert.ok(app.screen().join("\n").includes(name));
    for (const point of [anchors.lead, anchors.route, anchors.swarm, anchors.advisor, ...anchors.workers]) {
      assert.ok(point.cellX >= 0 && point.cellX < rect.columns && point.cellY >= 0 && point.cellY < rect.rows);
    }
    return anchors;
  };
  const left = orbit("[", -36);
  const center = orbit("0", 0);
  const right = orbit("]", 36);
  const span = (stage: typeof center) => stage.advisor.cellX - stage.swarm.cellX;
  assert.ok(Math.abs(span(left) + span(right) - 2 * Math.cos(Math.PI / 5) * span(center)) < 4);
  app.press("0");
  assert.deepEqual(app.screen(), initial);
});

test("six PRs and twelve file caps stay selectable across a full compact-stage orbit", () => {
  const { hud } = stageDemo();
  const modifiedFiles = Array.from({ length: 12 }, (_, i) => `output-${i}.ts`);
  const prs = Array.from({ length: 6 }, (_, i) => ({ ...hud.prs[i % 2]!, key: `team/hud#${i + 1}`, number: i + 1 }));
  const rect = { x: 0, y: 0, columns: 66, rows: 17 };
  const surface = new PixelSurface();
  surface.reset(rect.columns, rect.rows, 0);
  for (let yaw = -180; yaw < 180; yaw += 12) {
    const draw = (x: number, y: number) => drawIsoHierarchyPixels(surface, new BrailleOverlay(), rect,
      { ...hud, modifiedFiles, prs }, hud.neonCtxRatio, [], 0, yaw, true, { x, y }, new IsoParticleSystem());
    const { fileNodules: files, prNodules } = draw(-1, -1);
    assert.equal(prNodules.length, 6);
    for (const cap of [...files, ...prNodules]) {
      assert.ok(cap.cellX >= 1 && cap.cellX < 65 && cap.cellY >= 4 && cap.cellY < 13);
    }
    for (const cap of prNodules) {
      assert.ok(draw(cap.cellX, cap.cellY).hoverTip?.title.startsWith(`PR #${cap.pr.number} ·`));
    }
    assert.equal(files.length, 12);
    for (const file of files) {
      assert.equal(draw(file.cellX, file.cellY).hoverTip?.title, `CHANGE · ${file.name}`);
    }
  }
});

test("artifact and tool hover use projected centers and a change click opens its inspector", () => {
  const { app, draw, store, hud } = stageDemo();
  const stage = draw(0);
  const file = stage.fileNodules[0]!;
  const tip = draw(0, { x: file.cellX, y: file.cellY }).hoverTip;
  assert.equal(tip?.title, "CHANGE · iso-stage.ts");
  assert.equal(tip?.line1, `path ${hud.modifiedFiles[0]}`);
  assert.match(tip?.line2 ?? "", /by LEAD edit_file/);
  assert.equal(tip?.line3, "artifact 1/3 · click to inspect");
  for (const [i, sat] of stage.toolSats.entries()) {
    const tool = hud.neonActiveTools[i]!;
    const toolTip = draw(0, { x: sat.cellX, y: sat.cellY }).hoverTip;
    assert.equal(toolTip?.title, `TOOL · ${tool.name}`);
    assert.equal(toolTip?.line1, `target ${tool.target}`);
  }
  app.click(file.cellX, file.cellY);
  assert.equal(store.detail?.subtitle, "System Output Artifact");
  assert.equal(store.detail?.title, file.name);
  assert.deepEqual(store.detail?.summaryRows, [["Path", file.path], ["Source", file.touchedBy], ["Total Changes", "3 files"]]);
  assert.equal(JSON.parse(store.detail?.jsonBody ?? "{}").path, file.path);
  assert.deepEqual(JSON.parse(store.detail?.jsonBody ?? "{}").openPrs, ["rchasman/fx-hud#42"]);
});

test("orbit moves the stage and wraps in both directions with repeated keys and arrows", () => {
  const { app, store } = stageDemo(130, 38);
  const initial = app.screen();
  app.press("[");
  assert.notDeepEqual(app.screen(), initial);
  app.input("[".repeat(14));
  assert.equal(store.isoYawDeg, 180);
  app.press("right");
  assert.equal(store.isoYawDeg, -168);
  app.press("left");
  assert.equal(store.isoYawDeg, 180);
  app.input("]".repeat(15));
  assert.equal(store.isoYawDeg, 0);
  assert.deepEqual(app.screen(), initial);
});

test("auto-orbit animates an idle monitor, pauses on freeze and toggles from the footer", () => {
  const opts = baseOpts({ reducedMotion: false });
  const store = createInitialStore(opts);
  const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 130, rows: 38 });
  app.settle();
  assert.equal(bundle.getLastComputed()?.anyActive, false);
  assert.equal(store.isoAutoOrbit, false);
  app.press("o");
  assert.equal(store.isoAutoOrbit, true);
  app.advance(100);
  assert.ok(store.isoYawDeg > 0 && store.isoYawDeg <= 2.401);
  const footer = app.screen().at(-1) ?? "";
  assert.match(footer, /orbit●/);
  app.press("p");
  const paused = store.isoYawDeg;
  app.advance(1000);
  assert.equal(store.isoYawDeg, paused);
  app.press("p");
  app.click(footer.indexOf("orbit"), 37);
  assert.equal(store.isoAutoOrbit, false);
  assert.match(app.screen().at(-1) ?? "", /orbit \d+°/);
  app.press("O");
  assert.equal(store.isoAutoOrbit, true);
  app.press("0");
  assert.equal(store.isoAutoOrbit, false);
  assert.equal(store.isoYawDeg, 0);
});

test("orbit is hidden without a color stage and respects reduced motion", () => {
  for (const { columns, rows, noColor } of [{ columns: 35, rows: 10, noColor: false }, { columns: 130, rows: 38, noColor: true }]) {
    const opts = baseOpts({ noColor });
    const store = createInitialStore(opts);
    const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
    const app = createTestApp({ ...bundle.options, columns, rows });
    app.settle();
    assert.doesNotMatch(app.screen().at(-1) ?? "", /orbit/);
    app.press("o");
    app.press("[");
    app.press("left");
    assert.equal(store.isoAutoOrbit, false);
    assert.equal(store.isoYawDeg, 0);
  }
  const { app, store } = stageDemo();
  app.press("o");
  app.advance(100);
  assert.equal(store.isoAutoOrbit, true);
  assert.equal(store.isoYawDeg, 0);
});

test("orbit ignores repeated toggles and a new press cancels a missing release", () => {
  const opts = baseOpts();
  const store = createInitialStore(opts);
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 120, rows: 44 });
  app.settle();
  app.input("ooo");
  assert.equal(store.isoAutoOrbit, false);
  app.input("\x1b[<0;30;12M");
  app.input("\x1b[<0;2;44M");
  app.input("\x1b[<32;8;44M");
  app.input("\x1b[<0;8;44m");
  assert.equal(store.isoAutoOrbit, true);
  assert.equal(store.isoYawDeg, 0);
});

test("frozen stage preserves its animation frame across redraws", () => {
  const opts = baseOpts({ reducedMotion: false, showcase: true });
  const store = createInitialStore(opts);
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, opts, { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 130, rows: 38 });
  app.advance(1500);
  app.press("p");
  const paused = app.screen();
  app.advance(1200);
  app.press("0");
  assert.equal(app.screen().findIndex((row, i) => row !== paused[i]), -1);
  app.press("p");
  app.advance(200);
  assert.notDeepEqual(app.screen(), paused);
});

test("a drag can return to its starting yaw without opening the pressed item", () => {
  const { app, store, draw } = stageDemo();
  const { cellX, cellY } = draw(0).lead;
  app.input(`\x1b[<0;${cellX + 1};${cellY + 1}M`);
  app.input(`\x1b[<32;${cellX + 11};${cellY + 1}M`);
  assert.equal(store.isoYawDeg, 14);
  app.input(`\x1b[<32;${cellX + 1};${cellY + 1}M`);
  app.input(`\x1b[<0;${cellX + 1};${cellY + 1}m`);
  assert.equal(store.isoYawDeg, 0);
  assert.equal(store.detail, null);
});

test("dragging from LEAD orbits without inspecting, but a click opens its drawer", () => {
  const { app, store, draw } = stageDemo();
  const { cellX, cellY } = draw(0).lead;
  const detail = () => store.detail;
  app.press("o");
  app.input(`\x1b[<0;${cellX + 1};${cellY + 1}M`);
  assert.equal(detail(), null);
  app.input(`\x1b[<32;${cellX + 51};${cellY + 1}M`);
  app.input(`\x1b[<0;${cellX + 51};${cellY + 1}m`);
  assert.equal(store.isoYawDeg, 70);
  assert.equal(store.isoAutoOrbit, false);
  assert.equal(detail(), null);
  app.press("0");
  app.click(cellX, cellY);
  assert.equal(detail()?.layer, "lead");
});

test("3D hierarchical stage renders and orbits with [ / ] / 0", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 66, rows: 48 });
  app.settle();

  const snap3d = app.screen().join("\n");
  assert.ok(snap3d.includes("◆ LEAD"));
  assert.ok(snap3d.includes("TRACES"));

  app.press("[");
  assert.equal(store.isoYawDeg, -12);
  app.press("]");
  assert.equal(store.isoYawDeg, 0);
  app.press("[");
  app.press("0");
  assert.equal(store.isoYawDeg, 0);

  // Wide mode defaults to full-screen 3D without TRACES, toggleable with `t`
  const wideApp = createTestApp({ ...bundle.options, columns: 124, rows: 34 });
  wideApp.settle();
  assert.equal(wideApp.screen().join("\n").includes("TRACES"), false, "expected full-screen 3D without TRACES in wide mode");
  wideApp.press("t");
  assert.equal(store.showTraces, true);
  assert.ok(wideApp.screen().join("\n").includes("TRACES"), "expected `t` to reveal TRACES in wide mode");
  wideApp.press("t");
  assert.equal(store.showTraces, false);
  assert.equal(wideApp.screen().join("\n").includes("TRACES"), false, "expected `t` to hide TRACES again");
});

test("unified LEAD spans, native subagents, burn rate, ROUTE decision, and tui/agent snapshot work", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const hud = computeHud(store, FIXED_NOW);

  // Unified traces include both LEAD model/tool spans and MCP spans
  assert.ok(hud.unifiedTraces.some((t) => t.layer === "lead" && t.title.includes("shell npm test")));
  assert.ok(hud.unifiedTraces.some((t) => t.layer === "astra" && t.title.includes("pixel")));

  // Native subagent merged into workers for 3D rendering
  assert.ok(hud.workers.some((w) => w.source === "subagent" && w.id === "scout"));

  // Burn rate, throughput, context runway, and modified files populated
  assert.equal(hud.tokensPerSec, 181);
  assert.equal(hud.burnRatePerMin, 0.62);
  assert.equal(hud.turnsTo80Pct, 18);
  assert.equal(hud.modifiedFiles.length, 3);

  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 74, rows: 48 });
  app.settle();
  const screen = app.screen().join("\n");
  assert.ok(screen.includes("edit_file: iso-stage.ts"), "expected live tool target");
  assert.ok(screen.includes("JEV → swarm"), "expected JEV route decision");
  assert.ok(screen.includes("181 tok/s"), "expected live tok/s");
  assert.ok(screen.includes("~18t→80%"), "expected context runway");

  // tui/agent snapshot returns screen lines cleanly
  const agent = createAgent(app, { allow: () => true });
  const snap = agent.snapshot();
  assert.ok(snap.screen.join("\n").includes("LEAD"));
});

test("flock trails throttle by interval and accumulate smooth multi-bird spirals", () => {
  const particles = new IsoParticleSystem();
  const emit = (time: number) => particles.emitFlockBird("lead", 200, time, 0, 0, 10, 5, PALETTE.neon);
  for (const time of [0, 50, 150, 200, 350, 400, 600]) emit(time);
  assert.equal(particles.liveBirds.length, 4);
  assert.deepEqual(particles.liveBirds.map(b => b.bornMs), [0, 200, 400, 600]);
});

test("only inferring agents emit flock trails, while tool activity keeps its dots", () => {
  const { hud, rect } = stageDemo(130, 38);
  const worker = hud.workers[0];
  assert.ok(worker);
  const render = (neonPhase: ComputedHud["neonPhase"], active = true) => {
    const surface = new PixelSurface();
    surface.reset(rect.columns, rect.rows, 0);
    const particles = new IsoParticleSystem();
    const scene: ComputedHud = {
      ...hud, neonPhase, jevActive: active, fableActive: active, astraActive: true,
      workers: [
        { ...worker, id: "first", status: "thinking" },
        { ...worker, id: "second", status: "thinking", source: "subagent" },
        { ...worker, id: "tool", status: "tool" },
        { ...worker, id: "idle", source: "subagent", status: "done" },
        { ...worker, id: "done", status: "done" },
        { ...worker, id: "error", status: "error" },
      ],
    };
    for (const time of [0, 350, 700]) {
      drawIsoHierarchyPixels(surface, new BrailleOverlay(), rect, scene, hud.neonCtxRatio, [], time, 0,
        false, { x: -1, y: -1 }, particles);
    }
    return particles;
  };
  const channels = (sys: IsoParticleSystem) => [...new Set(sys.liveBirds.map(b => b.channel))].toSorted();
  const agents = ["flock-advisor", "flock-route", "flock-wk-first", "flock-wk-second"];
  const withLead = [...agents, "flock-lead-a"].toSorted();
  assert.deepEqual(channels(render("thinking")), withLead);
  assert.deepEqual(channels(render("writing")), withLead);
  const tool = render("tool");
  const idle = render("idle");
  assert.deepEqual(channels(tool), agents);
  assert.deepEqual(channels(idle), agents);
  assert.deepEqual(channels(render("idle", false)), ["flock-wk-first", "flock-wk-second"]);
  assert.ok(tool.liveDots.length > idle.liveDots.length);
});

test("stage labels stay anchored without jitter during heavy particle, flock, and tool motion", () => {
  const phases: ReadonlyArray<"thinking" | "tool"> = ["thinking", "tool"];
  for (const neonPhase of phases) {
    const store = createInitialStore({ ...baseOpts(), reducedMotion: false });
    seedDemoStore(store, FIXED_NOW);
    const id = store.activeSessionId;
    assert.ok(id);
    const snap = store.sessionCache.get(id);
    assert.ok(snap);
    store.sessionCache.set(id, { ...snap, phase: neonPhase });
    const bundle = createHudAppBundle(store, { ...baseOpts(), reducedMotion: false }, { now: () => FIXED_NOW });
    const app = createTestApp({ ...bundle.options, columns: 120, rows: 34 });
    const labels = ["LEAD", "JEV", "ADVISOR", "PRS 1 · 1 REF", "CHANGES 3f", "pixel", "layout", "rex", "tests", "trace", "scout",
      ...(neonPhase === "tool" ? ["edit", "grep", "shell"] : [])];
    const positions = (screen: readonly string[]) => labels.map((label) => {
      const row = screen.findIndex((line, i) => i >= 5 && i < screen.length - 3 && line.includes(label));
      const col = row >= 0 ? screen[row]!.indexOf(label) : -1;
      return `${label}@${col},${row}`;
    });
    for (let i = 0; i < 30; i += 1) app.advance(33);
    const baseline = positions(app.screen());
    for (const entry of baseline) assert.ok(!entry.endsWith("@-1,-1"), `expected visible label ${entry}`);
    for (let step = 1; step <= 12; step += 1) {
      app.advance(100);
      assert.deepEqual(positions(app.screen()), baseline, `label jitter detected during ${neonPhase} at step ${step}`);
    }
  }
});

test("in-flight 3D flying dots and spiraling flock finish entering destination after stage turns idle", () => {
  const sys = new IsoParticleSystem();
  sys.emitDot("lead-in", 300, 100, [-7, -5, 1.8], [0, 0, 10], 3.5, 1_000, 0x22d3ee);
  sys.emitFlockBird("flock-lead", 200, 100, 0, 0, 14, 8, 0x22d3ee);
  assert.equal(sys.activeCount, 2);

  // Stage stops emitting (turns idle), clock advances to mid-flight/orbit and dive-in burst
  sys.prune(600);
  assert.equal(sys.activeCount, 2, "dot and flock bird must stay alive after emitter stops");
  sys.prune(1_400);
  assert.equal(sys.activeCount, 1, "dot retired cleanly while spiraling bird still completes orbit");

  // Once bird completes its dive into the crown, system drains to zero
  sys.prune(2_900);
  assert.equal(sys.activeCount, 0, "all particles retire cleanly after arrival");
  // Compaction drop triggers an expanding reset wave that runs for 2.4s then ends cleanly
  assert.equal(sys.observeContextRatio(0.75, 10_000, false), null);
  const waveStart = sys.observeContextRatio(0.32, 10_500, false);
  assert.equal(waveStart, 0);
  assert.equal(sys.hasActiveWave(11_500), true);
  assert.equal(sys.hasActiveWave(13_500), false);
});

test("trace waterfall locks duration and cost to fixed right-aligned columns", () => {
  const store = createInitialStore(baseOpts());
  seedDemoStore(store, FIXED_NOW);
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => FIXED_NOW });
  const app = createTestApp({ ...bundle.options, columns: 68, rows: 66 });
  app.settle();

  const lines = app.screen();
  const findRightCol = (needle: string): number => {
    const line = lines.find((l) => l.includes(needle));
    assert.ok(line !== undefined, `missing ${needle}`);
    return line.indexOf(needle) + needle.length;
  };

  // Every duration (ms and s) ends on the exact same vertical column regardless of cost width
  const colMs = findRightCol("241ms");
  const colSecA = findRightCol("1.4s");
  const colSecB = findRightCol("15.4s");
  assert.equal(colMs, colSecA);
  assert.equal(colSecA, colSecB);

  // Every cost ($0.00, $0.142, ~$1.385, $0.0000) ends on the exact same vertical column
  const costA = findRightCol("$0.0000");
  const costB = findRightCol("~$1.385");
  const costC = findRightCol("$0.142");
  assert.equal(costA, costB);
  assert.equal(costB, costC);
});

test("finished MCP swarm workers retract after linger while open idle subagents stay until closed", () => {
  const store = createInitialStore(baseOpts());
  const t0 = FIXED_NOW;
  store.liveSessions = [
    {
      id: "sess-lifecycle",
      pid: 4242,
      cwd: "/workspace/fx-hud",
      title: "lifecycle test",
      model: "google/gemini-4-neon",
      state: "idle",
      agents: [
        {
          id: "sub-open",
          name: "scout",
          model: "openai/gpt-6.2-astra-fast",
          state: "idle",
        },
      ],
    },
  ];
  store.activeSessionId = "sess-lifecycle";
  store.allEvents.push(
    {
      ts: t0,
      fx_pid: 4242,
      layer: "astra",
      event: "start",
      id: "sw-1",
      tier: "ultrafast",
      workers: 2,
    },
    {
      ts: t0 + 1_000,
      fx_pid: 4242,
      layer: "astra",
      event: "done",
      id: "sw-1",
      worker_id: "w-ok",
      ok: true,
      cost_usd: 0.05,
    },
    {
      ts: t0 + 1_000,
      fx_pid: 4242,
      layer: "astra",
      event: "error",
      id: "sw-1",
      worker_id: "w-err",
      ok: false,
      summary: "verify failed",
    },
    {
      ts: t0 + 1_200,
      fx_pid: 4242,
      layer: "astra",
      event: "done",
      id: "sw-1",
      ok: true,
      duration_ms: 1_200,
    },
  );

  // At +5s: both finished MCP workers + open idle subagent are visible
  const hud5s = computeHud(store, t0 + 6_200);
  assert.deepEqual(
    hud5s.workers.map((w) => w.id).sort(),
    ["scout", "w-err", "w-ok"],
  );

  // At +15s: done MCP worker retracted (>12s), error MCP worker & open idle subagent still visible
  const hud15s = computeHud(store, t0 + 16_200);
  assert.deepEqual(
    hud15s.workers.map((w) => w.id).sort(),
    ["scout", "w-err"],
  );

  // At +65s: error MCP worker also retracted (>60s), open idle subagent stays until closed
  const hud65s = computeHud(store, t0 + 66_200);
  assert.deepEqual(
    hud65s.workers.map((w) => w.id),
    ["scout"],
  );

  // Once subagent is closed (removed from sess.agents), workers list is empty
  store.liveSessions = [{ ...store.liveSessions[0]!, agents: [] }];
  const hudClosed = computeHud(store, t0 + 67_000);
  assert.equal(hudClosed.workers.length, 0);
});

test("Jev risk beacon, batch scan mode, multi-lane summary, and 15s cooldown render cleanly", () => {
  const store = createInitialStore(baseOpts());
  const t0 = FIXED_NOW;
  store.liveSessions = [
    {
      id: "sess-jev",
      pid: 7777,
      cwd: "/workspace/fx-hud",
      title: "jev test",
      model: "google/gemini-4-neon",
      state: "idle",
      agents: [],
    },
  ];
  store.activeSessionId = "sess-jev";

  // 1) Multi-lane route with high_risk triggered
  store.allEvents.push({
    ts: t0,
    fx_pid: 7777,
    layer: "jev",
    event: "done",
    id: "jev-r1",
    jev_mode: "route",
    jev_high_risk: true,
    jev_risk_prob: 0.99,
    jev_lanes: { inline: 1, swarm: 2, advisor: 1 },
    summary: "[route] 2 swarm · 1 advisor · 1 inline",
    prob: 0.5,
    ok: true,
  });
  const bundle = createHudAppBundle(store, baseOpts(), { now: () => t0 + 2_000 });
  const appRisk = createTestApp({ ...bundle.options, columns: 68, rows: 42 });
  appRisk.settle();
  assert.ok(appRisk.screen().join("\n").includes("JEV RISK ! 99%"), "expected coral risk badge while warm");

  // 2) After 15s quiet cooldown, dims cleanly to idle marker
  const bundleCool = createHudAppBundle(store, baseOpts(), { now: () => t0 + 20_000 });
  const appCool = createTestApp({ ...bundleCool.options, columns: 68, rows: 42 });
  appCool.settle();
  assert.ok(appCool.screen().join("\n").includes("⟐ JEV ○ ×1"), "expected quiet idle Jev badge after 15s cooldown");

  // 3) jev_batch scan event displays scan count
  store.allEvents.push({
    ts: t0 + 22_000,
    fx_pid: 7777,
    layer: "jev",
    event: "done",
    id: "jev-b1",
    jev_mode: "batch",
    jev_batch_total: 42,
    jev_batch_ok: 42,
    summary: "[batch] 42/42 ok",
    prob: 1,
    ok: true,
  });
  const bundleBatch = createHudAppBundle(store, baseOpts(), { now: () => t0 + 24_000 });
  const appBatch = createTestApp({ ...bundleBatch.options, columns: 68, rows: 42 });
  appBatch.settle();
  assert.ok(appBatch.screen().join("\n").includes("⟐ JEV scan 42/42"), "expected batch scan badge");
});

test("snapshot output is deterministic across runs at a fixed clock", () => {
  const renderOnce = (): string => {
    const store = createInitialStore(baseOpts({ reducedMotion: true }));
    seedDemoStore(store, FIXED_NOW);
    const bundle = createHudAppBundle(store, baseOpts({ reducedMotion: true }), {
      now: () => FIXED_NOW,
    });
    const app = createTestApp({ ...bundle.options, columns: 58, rows: 42 });
    app.settle();
    return app.screen().join("\n");
  };

  assert.equal(renderOnce(), renderOnce());
});
