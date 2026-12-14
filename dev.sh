#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"

api_port=8080
web_port=3000

command -v lsof >/dev/null || { echo "Install lsof to check listening ports." >&2; exit 1; }
command -v npm >/dev/null || { echo "Install Node.js and npm first." >&2; exit 1; }

free_port() {
  local port=$1 pid attempt
  local socket=(-nP -t -iTCP:"$port" -sTCP:LISTEN)
  for pid in $(lsof "${socket[@]}" || true); do
    echo "Stopping PID $pid on port $port"
    kill -TERM "$pid" 2>/dev/null || true
    for ((attempt=0; attempt<30; attempt++)); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    # Only escalate if the same process is still listening on this port.
    if lsof -a -p "$pid" "${socket[@]}" >/dev/null; then
      kill -KILL "$pid"
      sleep 0.1
    fi
  done
  if lsof "${socket[@]}" >/dev/null; then
    echo "Port $port is still busy. Cannot start Riwaq." >&2
    exit 1
  fi
}

free_port "$web_port"
free_port "$api_port"

# Give each npm command its own process group so Ctrl+C also stops its workers.
set -m
cleanup() {
  local pid
  for pid in "${api_pid:-}" "${web_pid:-}"; do
    if [[ -n "$pid" ]]; then kill -TERM -- "-$pid" 2>/dev/null || true; fi
  done
  wait || true
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

echo "Riwaq API        http://localhost:$api_port"
echo "Riwaq dashboard  http://localhost:$web_port"

PORT="$api_port" npm run dev </dev/null &
api_pid=$!
RIWAQ_API_URL="http://localhost:$api_port" \
RIWAQ_PUBLIC_API_URL="http://localhost:$api_port" \
PORT="$web_port" npm --prefix web run dev -- --port "$web_port" </dev/null &
web_pid=$!

# macOS ships Bash 3.2, which lacks wait -n. Stop both if either server exits.
while kill -0 "$api_pid" 2>/dev/null && kill -0 "$web_pid" 2>/dev/null; do
  sleep 1
done
if ! kill -0 "$api_pid" 2>/dev/null; then wait "$api_pid"; else wait "$web_pid"; fi
