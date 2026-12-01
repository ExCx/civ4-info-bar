#!/usr/bin/env bash
# One-click launch for the Civ IV Info Bar companion server.
# Validates .env, boots the server, and prints the overlay/control URLs.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

if [ ! -f .env ]; then
  echo "ERROR: .env not found. Copy .env.example to .env and fill in your Windows paths." >&2
  exit 1
fi

# Validate required .env keys.
missing=0
for key in AND2_MOD_DIR CIV4_INSTALL_ROOT LIVE_DATA_DIR SERVER_PORT; do
  if ! grep -qE "^${key}=" .env; then
    echo "ERROR: ${key} is missing from .env" >&2
    missing=1
  fi
done
if [ "$missing" -ne 0 ]; then exit 1; fi

PORT="$(grep -E '^SERVER_PORT=' .env | head -1 | cut -d= -f2 | tr -d '"\r')"
PORT="${PORT:-3400}"
HOST="$(grep -E '^SERVER_HOST=' .env | head -1 | cut -d= -f2 | tr -d '"\r')"
HOST="${HOST:-0.0.0.0}"

echo "Validating .env ... OK"
echo "Booting companion server on ${HOST}:${PORT} ..."
cd server
node index.js &
SERVER_PID=$!
# wait for health
for i in $(seq 1 50); do
  if curl -s "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then break; fi
  sleep 0.2
done

echo ""
echo "=================================================="
echo "  Civ IV Info Bar is running"
echo "  Overlay (OBS Browser Source, 1720x210): http://localhost:${PORT}/overlay"
echo "  Control panel:                          http://localhost:${PORT}/control"
echo "  Health:                                 http://localhost:${PORT}/health"
echo "  WebSocket:                              ws://localhost:${PORT}/ws"
# LAN address (reachable from other devices when WSL uses mirrored networking).
LAN_IP="$(hostname -I 2>/dev/null | tr ' ' '\n' | grep -E '^(192\.168|10)\.' | grep -v '^10\.255\.' | head -1)"
if [ -n "$LAN_IP" ]; then
  echo "  Control from another device (LAN):      http://${LAN_IP}:${PORT}/control"
else
  echo "  LAN access: not available (WSL is not in mirrored networking mode)"
fi
echo "=================================================="
echo "Press Ctrl+C to stop."

wait $SERVER_PID
