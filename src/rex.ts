import { execFile, spawn, type ChildProcess } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { isNumber, isRecord, isString, parseLiveSessions } from "./data.ts";
import type { DockMode, HudStore, LiveFxSession } from "./types.ts";

const FX_BIN = process.env.FX_BIN?.trim() || join(homedir(), ".local", "bin", "fx");
const REX_BIN = process.env.REX_BIN?.trim() || "rex";
const FX_HUD_BIN = process.env.FX_HUD_BIN?.trim() || join(homedir(), ".local", "bin", "fx-hud");
const SELF_REX_BLOCK = process.env.REX_BLOCK?.trim() || "";

const FLOAT_RIGHT_BOUNDS = [0.71, 0.02, 0.28, 0.96];
const FLOAT_BOTTOM_BOUNDS = [0.44, 0.77, 0.54, 0.21];

const execJson = (bin: string, args: ReadonlyArray<string>, timeoutMs = 2_500): Promise<unknown> =>
  new Promise((resolve) => {
    try {
      execFile(
        bin,
        [...args],
        {
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          env: process.env,
        },
        (err, stdout) => {
          if (err || !stdout || stdout.trim().length === 0) {
            resolve(null);
            return;
          }
          try {
            resolve(JSON.parse(stdout));
          } catch {
            resolve(null);
          }
        },
      );
    } catch {
      resolve(null);
    }
  });

const findWindowBlocks = (win: Record<string, unknown>): ReadonlyArray<string> => {
  if (!Array.isArray(win.layers)) {
    return [];
  }
  const ids: Array<string> = [];
  for (const layer of win.layers) {
    if (!isRecord(layer) || !Array.isArray(layer.blocks)) {
      continue;
    }
    for (const blk of layer.blocks) {
      if (isRecord(blk) && isString(blk.block_id)) {
        ids.push(blk.block_id);
      }
    }
  }
  return ids;
};

const snapPaneSize = async (dockSide: DockMode, siblingBlockId: string): Promise<void> => {
  if (!SELF_REX_BLOCK || !siblingBlockId || siblingBlockId === SELF_REX_BLOCK) {
    return;
  }
  const direction = dockSide === "bottom" ? "vertical" : "horizontal";
  const ratio = dockSide === "bottom" ? 0.76 : 0.72;
  await execJson(REX_BIN, [
    "api",
    "call",
    "-s",
    SELF_REX_BLOCK,
    "session.resize_pane",
    JSON.stringify({
      direction,
      before_block_id: siblingBlockId,
      after_block_id: SELF_REX_BLOCK,
      ratio,
    }),
  ]);
};

const ensureRatio = async (dockSide: DockMode, siblingBlockId: string): Promise<void> => {
  await snapPaneSize(dockSide, siblingBlockId);
  setTimeout(() => {
    void snapPaneSize(dockSide, siblingBlockId);
  }, 85);
};

let moveInFlight = false;

const followActiveTab = async (
  store: HudStore,
  rexInspect: Record<string, unknown>,
  activeWin: Record<string, unknown>,
  onSelfReplace?: () => void,
): Promise<void> => {
  if (!SELF_REX_BLOCK || !Array.isArray(rexInspect.windows) || moveInFlight) {
    return;
  }
  const activeWinId = isString(activeWin.window_id) ? activeWin.window_id : null;
  const targetBlockId = isString(activeWin.focused_block_id) ? activeWin.focused_block_id : null;
  const isFloat = store.dockSide === "float-right" || store.dockSide === "float-bottom";

  let myWinId: string | null = null;
  let myWinBlockIds: ReadonlyArray<string> = [];
  for (const rawWin of rexInspect.windows) {
    if (!isRecord(rawWin) || !isString(rawWin.window_id)) {
      continue;
    }
    const blockIds = findWindowBlocks(rawWin);
    if (blockIds.includes(SELF_REX_BLOCK)) {
      myWinId = rawWin.window_id;
      myWinBlockIds = blockIds;
      break;
    }
  }

  if (!myWinId) {
    return;
  }

  if (!isFloat && store.lastWindowId !== myWinId) {
    store.lastWindowId = myWinId;
    const sibling = myWinBlockIds.find((id) => id !== SELF_REX_BLOCK);
    if (sibling) {
      void ensureRatio(store.dockSide, sibling);
    }
  }

  if (!store.followTabs) {
    return;
  }
  const now = Date.now();
  if (now - store.lastFollowMoveAt < 200) {
    return;
  }
  if (!activeWinId || myWinId === activeWinId) {
    return;
  }

  if (isFloat) {
    moveInFlight = true;
    store.lastFollowMoveAt = now;
    try {
      const bounds = store.dockSide === "float-bottom" ? FLOAT_BOTTOM_BOUNDS : FLOAT_RIGHT_BOUNDS;
      const spawned = await execJson(REX_BIN, [
        "api",
        "call",
        "-s",
        SELF_REX_BLOCK,
        "session.new_layer",
        JSON.stringify({
          window_id: activeWinId,
          bounds,
          focus: false,
          layout: {
            block: {
              flavor: "com.superlogical.terminal.shell",
              label: "fx-hud",
              options: {
                command: [FX_HUD_BIN, "--follow", `--dock=${store.dockSide}`],
              },
            },
          },
        }),
      ]);
      if (spawned && onSelfReplace) {
        onSelfReplace();
      }
    } finally {
      moveInFlight = false;
    }
    return;
  }

  if (!targetBlockId || targetBlockId === SELF_REX_BLOCK || myWinBlockIds.length <= 1) {
    return;
  }

  moveInFlight = true;
  store.lastFollowMoveAt = now;
  const direction = store.dockSide === "bottom" ? "vertical" : "horizontal";
  const ratio = store.dockSide === "bottom" ? 0.76 : 0.72;

  try {
    await execJson(REX_BIN, [
      "api",
      "call",
      "-s",
      SELF_REX_BLOCK,
      "session.detach_block",
      JSON.stringify({ block_id: SELF_REX_BLOCK }),
    ]);
    await execJson(REX_BIN, [
      "api",
      "call",
      "-s",
      SELF_REX_BLOCK,
      "session.move_block",
      JSON.stringify({
        block_id: SELF_REX_BLOCK,
        anchor_block_id: targetBlockId,
        direction,
        side: "after",
        ratio,
      }),
    ]);
    store.lastWindowId = activeWinId;
    await ensureRatio(store.dockSide, targetBlockId);
  } finally {
    moveInFlight = false;
  }
};

export const pollRexAndFx = async (
  store: HudStore,
  onSelfReplace?: () => void,
): Promise<void> => {
  const [rexInspect, fxLive] = await Promise.all([
    execJson(REX_BIN, ["session", "inspect", "--json"]),
    execJson(FX_BIN, ["sessions", "--live", "--all", "--json"]),
  ]);

  if (rexInspect !== null || fxLive !== null) {
    store.lastPollOkMs = Date.now();
  }

  if (fxLive !== null) {
    store.liveSessions = parseLiveSessions(fxLive);
  }

  let nextFocusedBlock: string | null = null;
  if (isRecord(rexInspect)) {
    if (isString(rexInspect.label) && rexInspect.label.trim().length > 0) {
      store.rexSessionLabel = rexInspect.label.trim();
    }
    if (isString(rexInspect.active_window_id) && Array.isArray(rexInspect.windows)) {
      const activeWin = rexInspect.windows.find(
        (w): w is Record<string, unknown> =>
          isRecord(w) && w.window_id === rexInspect.active_window_id,
      );
      if (activeWin) {
        if (isString(activeWin.focused_block_id)) {
          nextFocusedBlock = activeWin.focused_block_id;
        }
        await followActiveTab(store, rexInspect, activeWin, onSelfReplace);
      }
    }
  }

  if (nextFocusedBlock && nextFocusedBlock !== SELF_REX_BLOCK) {
    const procInfo = await execJson(REX_BIN, [
      "block",
      "call",
      "-b",
      nextFocusedBlock,
      "process",
      "{}",
    ]);
    if (isRecord(procInfo) && isRecord(procInfo.foreground)) {
      const prevBlock = store.focusedBlockId;
      store.focusedBlockId = nextFocusedBlock;
      store.focusedPid = isNumber(procInfo.foreground.pid) ? procInfo.foreground.pid : null;
      store.focusedName = isString(procInfo.foreground.name) ? procInfo.foreground.name : null;
      store.focusedCwd = isString(procInfo.foreground.cwd) ? procInfo.foreground.cwd : null;
      if (prevBlock && prevBlock !== nextFocusedBlock) {
        store.lastSwappedAt = Date.now();
      }
    }
  }

  if (store.pinnedSessionId) {
    const stillExists = store.liveSessions.some((s) => s.id === store.pinnedSessionId);
    if (!stillExists) {
      store.pinnedSessionId = null;
    } else {
      return;
    }
  }

  let matched: LiveFxSession | undefined;
  if (store.focusedPid !== null) {
    matched = store.liveSessions.find((s) => s.pid === store.focusedPid);
  }
  if (!matched && store.focusedCwd) {
    matched = store.liveSessions.find((s) => s.workspaceRoot === store.focusedCwd);
  }
  if (!matched && store.activeSessionId) {
    matched = store.liveSessions.find((s) => s.id === store.activeSessionId);
  }
  if (!matched && store.liveSessions.length > 0) {
    matched = store.liveSessions[0];
  }
  if (matched) {
    if (store.activeSessionId && store.activeSessionId !== matched.id) {
      store.lastSwappedAt = Date.now();
    }
    store.activeSessionId = matched.id;
  }
};

export const cycleDockMode = (current: DockMode): DockMode => {
  if (current === "right") {
    return "bottom";
  }
  if (current === "bottom") {
    return "float-right";
  }
  if (current === "float-right") {
    return "float-bottom";
  }
  return "right";
};

export interface RexEventStreamHandle {
  readonly stop: () => void;
}

/**
 * Streams live Rex session events (`active_window_changed` / `block_owner_changed`) with
 * debounced callbacks and exponential backoff restart if the stream drops.
 */
export const startRexEventStream = (onFocusChange: () => void): RexEventStreamHandle => {
  if (!SELF_REX_BLOCK) {
    return { stop: () => {} };
  }

  let stopped = false;
  let proc: ChildProcess | null = null;
  let backoffMs = 500;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleFocus = (): void => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      if (!stopped) {
        onFocusChange();
      }
    }, 140);
  };

  const connect = (): void => {
    if (stopped) {
      return;
    }
    try {
      proc = spawn(REX_BIN, ["events", "-s", SELF_REX_BLOCK, "--json"], {
        stdio: ["ignore", "pipe", "ignore"],
        env: process.env,
      });
    } catch {
      proc = null;
      return;
    }

    let buf = "";
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      backoffMs = 500;
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (
          line.includes('"active_window_changed"') ||
          line.includes('"block_owner_changed"')
        ) {
          scheduleFocus();
        }
      }
    });

    proc.on("exit", () => {
      proc = null;
      if (stopped) {
        return;
      }
      const delay = backoffMs;
      backoffMs = Math.min(8_000, backoffMs * 2);
      retryTimer = setTimeout(connect, delay);
    });

    proc.on("error", () => {
      proc = null;
    });
  };

  connect();

  return {
    stop: () => {
      stopped = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (proc) {
        try {
          proc.kill();
        } catch {
          // Ignore already exited process.
        }
        proc = null;
      }
    },
  };
};
