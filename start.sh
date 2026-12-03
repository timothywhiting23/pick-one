#!/usr/bin/env bash
# Start Pick One detached, replacing only a process we can prove belongs to this
# directory. Safe to run repeatedly; the post-restart hook calls the same thing.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PICKONE_PORT:-8964}"
LOG="data/server.log"
PIDFILE="data/server.pid"
mkdir -p data

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && exec 3<&- && return 0; return 1; }

if [ -f "$PIDFILE" ]; then
  old=$(cat "$PIDFILE" 2>/dev/null || true)
  if [ -n "${old:-}" ] && [ -r "/proc/$old/cwd" ]; then
    cwd=$(readlink -f "/proc/$old/cwd" 2>/dev/null || true)
    if [ "$cwd" = "$PWD" ]; then
      echo "stopping pid $old"
      kill "$old" 2>/dev/null || true
      for _ in $(seq 1 24); do port_open "$PORT" || break; sleep 0.25; done
    fi
  fi
fi

if port_open "$PORT"; then
  echo "ERROR: :$PORT is held by another process; leaving it alone" >&2
  exit 1
fi

setsid nohup env PICKONE_PORT="$PORT" node server.mjs >>"$LOG" 2>&1 </dev/null &
echo $! >"$PIDFILE"

for _ in $(seq 1 40); do
  if curl -sf -o /dev/null "http://127.0.0.1:$PORT/api/health"; then
    echo "Pick One up on :$PORT (pid $(cat "$PIDFILE"))"
    exit 0
  fi
  sleep 0.5
done

echo "ERROR: server did not answer /api/health; last log lines:" >&2
tail -25 "$LOG" >&2
exit 1
