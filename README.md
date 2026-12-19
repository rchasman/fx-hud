# fx-hud

A native isometric 3D terminal HUD for AI coding agents, pull requests, file changes, and token costs. Built in TypeScript with the [Vercel Labs `tui` SDK](https://github.com/vercel-labs/tui) and compiled to a standalone native binary with [Vercel Labs `scriptc`](https://github.com/vercel-labs/scriptc).

![fx-hud live 3D isometric terminal HUD built with Vercel Labs tui SDK](assets/hero-demo.gif)

## Screenshots

| Sidebar with traces | Live Panel (`t`, `]`, `]`) |
| --- | --- |
| ![Stage above the trace waterfall](assets/sidebar-traces.png) | ![Rotated stage beside live traces](assets/wide-live-panel.png) |
| **Sessions (`2`)** | **Auto-orbit (`o`)** |
| ![Session activity and costs](assets/sessions-view.png) | ![One full turn around the agents](assets/orbit-demo.gif) |

## Built With

- **[Vercel Labs `tui` SDK](https://github.com/vercel-labs/tui)**: TypeScript terminal UI framework powering the 30 fps truecolor framebuffer, keyboard and mouse events, and responsive layouts.
- **[Vercel Labs `scriptc`](https://github.com/vercel-labs/scriptc)**: Native TypeScript compiler that builds `fx-hud` into a standalone executable with fast cold start and no runtime Node dependency.
- **[fx](https://fx.sh/)**: Multi-agent coding CLI whose local session logs (`~/.fx/sessions/v2/`) drive live LEAD, subagent, tool, and cost telemetry.
- **GitHub CLI (`gh`)**: Enriches pull requests with live `OPEN`, `CLOSED`, and `MERGED` state, branch info, and CI checks.
- **Rex**: Optional terminal multiplexer integration for split or floating HUD docks and automatic tab following.

## Features

- The 3D stage combines truecolor pixels with a 2x4 Braille grid in each cell.
- Pull requests sit above their file changes. Green means OPEN, red means CLOSED, and purple means MERGED. After a merge, the stage hides changes until the next edit. Reference PRs stay separate.
- Rotate the view through 360 degrees with the keyboard, mouse, or auto-orbit. Spiraling flock trails mark each agent that runs inference.
- Use the Live Panel to switch between Traces, Swarm, and Flow. In a narrow sidebar, the panel sits below the stage.
- Compare sessions, pin one for inspection, or follow the active Rex tab in a split or floating dock.

## Requirements

- Node.js 24 or later and npm for development. For native builds, install Xcode Command Line Tools on macOS or `clang` and `lld` on Linux.
- A truecolor terminal with Braille glyphs for the 3D stage. Use `--no-color` for a text view.
- For live data, use [fx](https://fx.sh/) with local session logs in `~/.fx/sessions/v2/`. For extra agent events, write one [HudEvent](src/hud-events.ts) per line to `~/.fx/hud/events.jsonl`. The demo uses sample data.
- Optional: sign in to `gh` for PR details. Use Rex for docking. Set `FX_BIN`, `REX_BIN`, or `FX_HUD_BIN` to override executable paths.

## Quick Start

```bash
git clone https://github.com/rchasman/fx-hud.git
cd fx-hud
npm install
npm run demo
```

Press `q` to quit. To install the native build, add `~/.local/bin` to `PATH` and run:

```bash
npm run install:local
fx-hud
```

Keep the checkout in place. The launcher uses `dist/fx-hud` in this directory and falls back to Node if the binary is missing.

## CLI Options

```text
fx-hud [options]

  --demo             Use sample sessions and telemetry
  --showcase         Show only the 3D stage
  --follow           Follow the active Rex tab
  --dock=MODE        right (default), bottom, float-right, or float-bottom
  --snapshot         Print one terminal frame and exit
  --cols=N --rows=N  Set the snapshot size in cells
  --json             Print one JSON snapshot and exit
  --fps=N            Set the frame rate (default: 30)
  --reduced-motion   Reduce animation (also REDUCED_MOTION=1)
  --no-color         Use monochrome output (also NO_COLOR)
  --color            Force color even when NO_COLOR is set
```

## Keybindings

| Key | Action |
| --- | --- |
| `1` / `2` / `Tab` | Open Monitor, open Sessions, or switch tabs |
| `[` / `]`, left / right arrows, drag | Rotate the stage |
| `o` / `0` | Toggle auto-orbit or reset the angle |
| `t` / `v` | Toggle the Live Panel or cycle Traces, Swarm, and Flow |
| Up / Down / wheel / `g` | Scroll traces or return to the latest entry |
| `s` | Switch between one session and all sessions |
| `f` / `d` | Toggle Rex tab follow or change the dock mode |
| `p` / `c` | Pause or resume telemetry, or clear counters |
| Enter / click | Inspect an item or pin a session |
| `y` | Copy JSON from the inspector |
| `?` / Esc | Show help or close an overlay |
| `q` / Ctrl+C | Quit |

## Releases & Screenshots

Download the macOS arm64 or Linux x64 binary from [Releases](https://github.com/rchasman/fx-hud/releases). Rename it to `fx-hud` and run `chmod +x fx-hud` before use.

Run `npm test` to check the HUD and `npm run build` to compile it. To refresh all README screenshots and GIFs, install VHS 2, ttyd, FFmpeg, and Chrome or Chromium. Use Menlo on macOS or DejaVu Sans Mono on Linux. Run `npm run screenshots` to build if needed and capture the demo into `assets/`.

Push a `v*` tag or run **Release** with an existing version tag. The workflow builds both binaries, captures the demo, updates changed README images on `main`, and attaches the binaries and images to the GitHub release. A rerun replaces the attachments.
