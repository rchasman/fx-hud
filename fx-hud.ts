import { existsSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createTestApp, runApp } from "tui";
import { agentServer } from "tui/agent";
import { HUD_EVENTS_PATH } from "./src/hud-events.ts";
import { createHudAppBundle } from "./src/app.ts";
import { computeHud, createInitialStore, ingestNewEvents } from "./src/data.ts";
import { seedDemoStore, stepDemoStore } from "./src/demo.ts";
import { enrichPrCandidates } from "./src/pr-enrichment.ts";
import { pollRexAndFx, startRexEventStream } from "./src/rex.ts";
import type { CliOptions, DockMode } from "./src/types.ts";

const parseIntFlag = (argv: ReadonlyArray<string>, prefix: string): number | undefined => {
  const found = argv.find((arg) => arg.startsWith(prefix));
  if (!found) {
    return undefined;
  }
  const parsed = Number.parseInt(found.slice(prefix.length), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

const parseDockFlag = (argv: ReadonlyArray<string>): DockMode => {
  if (argv.includes("--dock=float-bottom")) {
    return "float-bottom";
  }
  if (argv.includes("--dock=float-right")) {
    return "float-right";
  }
  if (argv.includes("--dock=bottom")) {
    return "bottom";
  }
  return "right";
};

export const parseCliOptions = (
  argv: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
): CliOptions => {
  const noColorEnv = typeof env.NO_COLOR === "string" && env.NO_COLOR.length > 0;
  const reducedEnv = env.REDUCED_MOTION === "1" || env.REDUCED_MOTION === "true";
  const forceColor = argv.includes("--color");
  return {
    follow: argv.includes("--follow"),
    dock: parseDockFlag(argv),
    snapshot: argv.includes("--snapshot"),
    json: argv.includes("--json"),
    demo: argv.includes("--demo"),
    showcase: argv.includes("--showcase"),
    reducedMotion: argv.includes("--reduced-motion") || reducedEnv,
    noColor: !forceColor && (argv.includes("--no-color") || noColorEnv),
    cols: parseIntFlag(argv, "--cols="),
    rows: parseIntFlag(argv, "--rows="),
    fps: parseIntFlag(argv, "--fps="),
  };
};

const main = async (): Promise<void> => {
  const opts = parseCliOptions(process.argv.slice(2), process.env);
  const store = createInitialStore(opts);
  const bootNow = Date.now();

  if (opts.demo) {
    seedDemoStore(store, bootNow);
  } else {
    ingestNewEvents(store, bootNow, { animateAllowed: false });
    await pollRexAndFx(store);
  }

  if (opts.json) {
    const hud = computeHud(store, Date.now());
    process.stdout.write(`${JSON.stringify(hud, null, 2)}\n`);
    return;
  }

  if (opts.snapshot) {
    const cols = Math.max(28, opts.cols ?? (process.stdout.columns || 64));
    const rows = Math.max(8, opts.rows ?? (process.stdout.rows || 44));
    const snapOpts: CliOptions = { ...opts, reducedMotion: true };
    const bundle = createHudAppBundle(store, snapOpts, {
      now: () => bootNow,
    });
    const app = createTestApp({
      ...bundle.options,
      columns: cols,
      rows,
    });
    app.settle();
    process.stdout.write(`${app.screen().join("\n")}\n`);
    return;
  }

  let watcher: FSWatcher | null = null;
  let logWatcher: FSWatcher | null = null;
  let watchedSessionId: string | null = null;
  let pollInterval: ReturnType<typeof setInterval> | null = null;
  let tickInterval: ReturnType<typeof setInterval> | null = null;
  let demoInterval: ReturnType<typeof setInterval> | null = null;
  let rexStream = { stop: () => {} };
  let appHandle: ReturnType<typeof runApp> | null = null;
  let cleanedUp = false;

  const ensureLogWatcher = (): void => {
    const nextId = store.pinnedSessionId ?? store.activeSessionId ?? store.liveSessions[0]?.id ?? null;
    if (nextId === watchedSessionId) {
      return;
    }
    if (logWatcher) {
      logWatcher.close();
      logWatcher = null;
    }
    watchedSessionId = nextId;
    if (!nextId) {
      return;
    }
    const sessDir = join(homedir(), ".fx", "sessions", "v2", nextId);
    if (!existsSync(sessDir)) {
      return;
    }
    try {
      logWatcher = watch(sessDir, (_eventType, filename) => {
        if (!filename || filename === "log.jsonl") {
          appHandle?.redraw();
        }
      });
    } catch {
      logWatcher = null;
    }
  };

  const cleanupAndExit = (code = 0): void => {
    if (cleanedUp) {
      return;
    }
    cleanedUp = true;
    if (logWatcher) {
      logWatcher.close();
      logWatcher = null;
    }
    if (pollInterval) {
      clearInterval(pollInterval);
    }
    if (tickInterval) {
      clearInterval(tickInterval);
    }
    if (demoInterval) {
      clearInterval(demoInterval);
    }
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // Ignore close errors.
      }
    }
    rexStream.stop();
    if (appHandle) {
      appHandle.exit(code);
    } else {
      process.exit(code);
    }
  };

  const bundle = createHudAppBundle(store, opts, {
    onQuit: () => cleanupAndExit(0),
    onBeforeFrame: (nowMs) => {
      if (!opts.demo) {
        ingestNewEvents(store, nowMs, { animateAllowed: !opts.reducedMotion });
        const lastHud = bundle.getLastComputed();
        if (lastHud?.prs.length) {
          void enrichPrCandidates(store, lastHud.prs, nowMs, { onUpdate: () => appHandle?.redraw() });
        }
      }
    },
  });

  appHandle = runApp({
    ...bundle.options,
    agent: agentServer({
      name: "fx-hud",
      allow: () => true,
    }),
  });

  if (!opts.demo) {
    // Watch events.jsonl directory for immediate zero-latency redraw on new telemetry.
    const eventsDir = dirname(HUD_EVENTS_PATH);
    if (existsSync(eventsDir)) {
      try {
        watcher = watch(eventsDir, (_eventType, filename) => {
          if (!filename || filename === "events.jsonl") {
            const added = ingestNewEvents(store, Date.now(), {
              animateAllowed: !opts.reducedMotion,
            });
            if (added) {
              appHandle?.redraw();
            }
          }
        });
      } catch {
        watcher = null;
      }
    }

    let polling = false;
    let pollQueued = false;
    const triggerPoll = (): void => {
      if (polling) {
        pollQueued = true;
        return;
      }
      polling = true;
      void pollRexAndFx(store, () => cleanupAndExit(0)).finally(() => {
        polling = false;
        ensureLogWatcher();
        appHandle?.redraw();
        if (pollQueued) {
          pollQueued = false;
          triggerPoll();
        }
      });
    };

    ensureLogWatcher();
    rexStream = startRexEventStream(triggerPoll);
    pollInterval = setInterval(triggerPoll, 800);
    // 250ms fallback tail check + 1Hz elapsed/clock tick
    let tickCount = 0;
    tickInterval = setInterval(() => {
      tickCount += 1;
      const added = ingestNewEvents(store, Date.now(), {
        animateAllowed: !opts.reducedMotion,
      });
      if (added || tickCount % 4 === 0) {
        appHandle?.redraw();
      }
    }, 250);
  } else {
    let demoStep = 0;
    demoInterval = setInterval(() => {
      demoStep += 1;
      stepDemoStore(store, demoStep, Date.now());
      appHandle?.redraw();
    }, 1_400);
    tickInterval = setInterval(() => {
      appHandle?.redraw();
    }, 500);
  }

  const exitCode = await appHandle.done();
  cleanupAndExit(exitCode);
};

void main();
