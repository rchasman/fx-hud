#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

for source in fx-hud.ts src/*.ts src/views/*.ts package-lock.json; do
  if [[ ! -x dist/fx-hud || $source -nt dist/fx-hud ]]; then
    npm run build
    break
  fi
done

font='DejaVu Sans Mono'
if [[ $(uname -s) == Darwin ]]; then font=Menlo; fi
mkdir -p assets
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

capture() {
  {
    printf 'Set Shell "bash"\nSet FontFamily "%s"\n' "$font"
    printf 'Set Theme "Obsidian"\nSet Padding 8\nSet LineHeight 1.0\n'
    if [[ $1 == orbit-demo ]]; then printf 'Output "%s/orbit.mp4"\n' "$work"; fi
    if [[ $1 == hero-demo ]]; then printf 'Output "%s/hero.mp4"\n' "$work"; fi
    sed "s|assets/|$work/|g" "scripts/tapes/$1.tape"
  } | vhs -
}

for view in hero-wide sidebar-traces wide-live-panel sessions-view; do
  capture "$view"
  test -s "$work/$view.png"
done
capture hero-demo
capture orbit-demo

# Encode real-time moving main hero GIF from the live demo capture.
for colors in 128 64 32; do
  ffmpeg -y -loglevel error -i "$work/hero.mp4" -filter_complex \
    "fps=15,split[a][b];[a]palettegen=max_colors=${colors}[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" \
    -loop 0 "$work/hero-demo.gif"
  bytes=$(wc -c < "$work/hero-demo.gif")
  echo "Hero GIF: $bytes bytes with $colors colors"
  if (( bytes > 0 && bytes < 4000000 )); then break; fi
done
(( bytes > 0 && bytes < 4000000 ))

# Auto-orbit runs at 24 degrees per second. Fit one turn into 70 frames.
duration=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$work/orbit.mp4")
for colors in 128 64 32; do
  ffmpeg -y -loglevel error -i "$work/orbit.mp4" -filter_complex \
    "setpts=PTS*3.5/$duration,fps=20,split[a][b];[a]palettegen=max_colors=${colors}[p];[b][p]paletteuse=dither=none:diff_mode=rectangle" \
    -loop 0 "$work/orbit-demo.gif"
  bytes=$(wc -c < "$work/orbit-demo.gif")
  echo "Orbit GIF: $bytes bytes with $colors colors"
  if (( bytes > 0 && bytes < 4000000 )); then break; fi
done
(( bytes > 0 && bytes < 4000000 ))
mv "$work"/*.png "$work/hero-demo.gif" "$work/orbit-demo.gif" assets/
