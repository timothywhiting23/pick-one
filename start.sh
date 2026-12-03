#!/usr/bin/env bash
# Start Pick One detached, replacing only a process we can prove belongs to this
# directory. Safe to run repeatedly. The post-restart hook can start the same service
# without writing a pid file, so when the recorded pid is stale the listener is
# located by PORT instead of being refused.
set -euo pipefail
cd "$(dirname "$0")"

PORT="${PICKONE_PORT:-8964}"
LOG="data/server.log"
PIDFILE="data/server.pid"
mkdir -p data

port_open() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && exec 3<&- && return 0; return 1; }

# Which process is listening on a TCP port (ss is unusable in this container).
listener_pid() {
  python3 - "$1" <<'PY' || true
import glob, os, sys
port = int(sys.argv[1])
inodes = set()
for table in ("/proc/net/tcp", "/proc/net/tcp6"):
    try:
        rows = open(table).read().splitlines()[1:]
    except OSError:
        continue
    for row in rows:
        f = row.split()
        if len(f) < 10 or f[3] != "0A":          # 0A = LISTEN
            continue
        if int(f[1].split(":")[1], 16) != port:
            continue
        inodes.add(f[9])
if not inodes:
    sys.exit(0)
for fd in glob.glob("/proc/[0-9]*/fd/*"):
    try:
        target = os.readlink(fd)
    except OSError:
        continue
    if target.startswith("socket:[") and target[8:-1] in inodes:
        print(fd.split("/")[2])
        sys.exit(0)
PY
}

# Stop our own listener: the recorded pid first, then whatever holds the port — but
# only when it is provably running out of this directory.
for candidate in "$(cat "$PIDFILE" 2>/dev/null || true)" "$(listener_pid "$PORT")"; do
  [ -n "${candidate:-}" ] || continue
  [ -r "/proc/$candidate/cwd" ] || continue
  cwd=$(readlink -f "/proc/$candidate/cwd" 2>/dev/null || true)
  if [ "$cwd" = "$PWD" ]; then
    echo "stopping pid $candidate"
    kill "$candidate" 2>/dev/null || true
    for _ in $(seq 1 24); do port_open "$PORT" || break; sleep 0.25; done
    break
  fi
done

if port_open "$PORT"; then
  echo "ERROR: :$PORT is held by a process that is not this app; leaving it alone" >&2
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
