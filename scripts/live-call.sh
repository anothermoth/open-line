#!/usr/bin/env bash
# One command: everything for a live call from a phone browser, plus a public URL.
#   scripts/live-call.sh            # Gemini Live agent if GEMINI_API_KEY is set (in env or .env), else the local path
#   scripts/live-call.sh local      # force the free local path (faster-whisper + rules/LLM + Kokoro)
# Prints https://<random>.trycloudflare.com/call?k=<code>. Open it on the phone, tap Call. Ctrl-C stops everything.
# Recordings: $LIVE_CALL_DIR (default /workspace/open-line-demo/live-calls). Menu: LIVE_MENU (default: Hearth Pizzeria's public menu page).
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TOOLS=${TOOLS:-"$ROOT/../open-line-tools"}
LOGS=${LIVE_LOGS:-/workspace/open-line-demo/live-logs}; mkdir -p "$LOGS"
export LIVE_CALL_DIR=${LIVE_CALL_DIR:-/workspace/open-line-demo/live-calls}; mkdir -p "$LIVE_CALL_DIR"
[ -f .env ] && set -a && . ./.env && set +a
MODE=${1:-$([ -n "${GEMINI_API_KEY:-}" ] && echo gemini || echo local)}
export LIVEKIT_URL=ws://127.0.0.1:7880 LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret OPEN_LINE_URL=http://localhost:8787 LOCAL_SPEECH_URL=http://localhost:8000/v1
PIDS=()
cleanup() { echo; echo "stopping…"; for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; }
trap cleanup EXIT INT TERM
up() { local name=$1; shift; "$@" > "$LOGS/$name.log" 2>&1 & PIDS+=($!); }
wait_for() { for _ in $(seq 120); do grep -q "$2" "$LOGS/$1.log" 2>/dev/null && return 0; sleep 0.5; done; echo "$1 did not start; see $LOGS/$1.log"; exit 1; }

if [ ! -x "$TOOLS/bin/cloudflared" ]; then mkdir -p "$TOOLS/bin"; curl -sSL -o "$TOOLS/bin/cloudflared" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64; chmod +x "$TOOLS/bin/cloudflared"; fi
curl -s -o /dev/null http://127.0.0.1:7880 || { up livekit "$TOOLS/livekit-server" --dev; sleep 2; }
curl -s -o /dev/null http://localhost:8000/v1 || { up speech "$TOOLS/venv/bin/python" voice-local/server.py --voices "$TOOLS/voices" --kokoro-dir "$TOOLS/kokoro" --port 8000; wait_for speech "voice-local on"; }
if ! curl -s -o /dev/null http://localhost:8787/healthz; then
  up core env DATA_DIR=/workspace/open-line-demo/live-data PORT=8787 node src/server.ts; wait_for core "open-line on"
  # Menu: the real Hearth Pizzeria page by default (LIVE_MENU=<url or fixture path> to change); falls back to the bundled fixture.
  MENU=${LIVE_MENU:-https://hearthpizzeria.com/needham-hearth-pizzeria-food-menu}
  IMPORTED=$(curl -s -XPOST localhost:8787/api/onboarding -d "{\"source\":\"$MENU\"}" || true)
  [[ "$IMPORTED" == *'"items":[{'* ]] || { echo "menu import from $MENU failed; using the Ember & Elm fixture"; curl -s -XPOST localhost:8787/api/onboarding -d '{"source":"fixtures/ember-and-elm.menu.html"}' > /dev/null; }
  curl -s -XPOST localhost:8787/api/onboarding/approve > /dev/null
fi
if [ "$MODE" = gemini ]; then
  FILLERS=${GEMINI_FILLER_DIR:-/workspace/open-line-demo/gemini-fillers}
  [ -f "$FILLERS/${GEMINI_VOICE:-Sulafat}-en.pcm" ] || node scripts/make-gemini-fillers.ts "$FILLERS" "${GEMINI_VOICE:-Sulafat}" > /dev/null 2>&1 || true
  up worker env OPEN_LINE_BRAIN=core AGENT_NAME=open-line-gemini OPEN_LINE_VOICE=gemini-live GEMINI_VOICE="${GEMINI_VOICE:-Sulafat}" \
    GEMINI_AUDIO_DUMP="$LIVE_CALL_DIR/gemini-native" GEMINI_FILLER_DIR="$FILLERS" node src/voice/worker.ts dev
  AGENT=open-line-gemini
else
  up worker env OPEN_LINE_BRAIN=core AGENT_NAME=open-line-local node src/voice/worker.ts dev
  AGENT=open-line-local
fi
wait_for worker "registered worker"
CODE=${LIVE_CALL_CODE:-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')}
up live env LIVE_CALL_CODE="$CODE" LIVE_AGENT_NAME="$AGENT" node src/live-call-server.ts; wait_for live "call page on"
up tunnel "$TOOLS/bin/cloudflared" tunnel --no-autoupdate --protocol http2 --url http://localhost:8797
# The "requesting" line and Cloudflare's terms URL also contain https:// or trycloudflare.com; wait for the assigned hostname.
URL=""
for _ in $(seq 120); do
  URL=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$LOGS/tunnel.log" 2>/dev/null | head -1 || true)
  [ -n "$URL" ] && break
  sleep 0.5
done
[ -n "$URL" ] || { echo "tunnel did not come up; see $LOGS/tunnel.log"; exit 1; }
echo
echo "  Live call ($MODE agent): $URL/call?k=$CODE"
echo "  Recordings: $LIVE_CALL_DIR   Logs: $LOGS"
echo "  The link works while this script runs (Ctrl-C to stop). A new run gives a new URL and code."
echo
wait
