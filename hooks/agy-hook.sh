#!/bin/sh
socket_path="${HERDR_BOT_STATE_DIR:-$HOME/.local/state/herdr-bot}/botd.sock"
[ -S "$socket_path" ] || exit 0
command -v python3 >/dev/null 2>&1 || exit 0

exec python3 -I -c '
import json
import os
import signal
import socket
import sys
import time

limit = 256 * 1024
deadline = time.monotonic() + 0.150

def expire(_signal, _frame):
    raise TimeoutError

signal.signal(signal.SIGALRM, expire)
signal.setitimer(signal.ITIMER_REAL, 0.150)
try:
    raw = sys.stdin.buffer.read(limit + 1)
    if not raw or len(raw) > limit:
        sys.exit(0)
    payload = json.loads(raw)
    if not isinstance(payload, dict):
        sys.exit(0)
    event = {"harness": sys.argv[2], "payload": payload}
    if os.environ.get("HC_TERMINAL_ID"):
        event["terminalId"] = os.environ["HC_TERMINAL_ID"]
    event = json.dumps(event, separators=(",", ":"), ensure_ascii=False)
    data = event.encode("utf-8") + b"\n"
    if len(data) <= limit:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(max(0.001, deadline - time.monotonic()))
            client.connect(sys.argv[1])
            client.sendall(data)
except (OSError, ValueError, RecursionError):
    pass
' "$socket_path" "antigravity" >/dev/null 2>&1
