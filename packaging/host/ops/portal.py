#!/usr/bin/python3
"""Start the frozen portal and relay its TLS stream without terminating it."""
import json
from pathlib import Path
import os
import re
import signal
import socket
import socketserver
import subprocess
from threading import Thread

from relay import Server, copy_stream

PIN = "b37bb49cac3f7f06b414b5a7bce144b2e4bc51fb5052e50b034dbd5717f3c73d"
ROOT = Path("/srv/orca-team")
target = ROOT / "state/installed"
ready = Path("/run/orca-team-portal/ready")
gateway_pattern = re.compile(r"/tmp/orca-pg-ctl\.[A-Za-z0-9_]+/https/portal\.sock")

def terminate(signum, _):
    if process.poll() is None:
        process.send_signal(signum)

process = subprocess.Popen(
    ["/usr/bin/python3", "-E", "-s", "-B", str(target / "runtime/bin/pg_first_install.py"),
     "run-first", "--target", str(target), "--plan", str(ROOT / "release/approved.json"),
     "--plan-sha256", PIN],
    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True,
)
signal.signal(signal.SIGTERM, terminate)
signal.signal(signal.SIGINT, terminate)
server = None
try:
    for line in process.stdout:
        try:
            event = json.loads(line)
        except ValueError:
            continue
        route = event.get("socket")
        if (server is not None or event.get("listening") is not True or event.get("native") is not True
                or event.get("publicAgent", {}).get("state") != "disabled"
                or not isinstance(route, str) or not gateway_pattern.fullmatch(route)
                or not Path(route).is_socket()):
            continue

        gateway = route

        class Connection(socketserver.BaseRequestHandler):
            def handle(self):
                if self.client_address[0] != "10.0.2.2":
                    return
                try:
                    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
                        peer.connect(gateway)
                        copy_stream(self.request, peer)
                except OSError:
                    return

        server = Server(("10.0.2.15", 18443), Connection)
        Thread(target=server.serve_forever, daemon=True).start()
        ready.touch(mode=0o644, exist_ok=False)
    raise SystemExit(process.wait())
finally:
    ready.unlink(missing_ok=True)
    if server:
        server.shutdown()
        server.server_close()
    if process.poll() is None:
        process.terminate()
        process.wait(timeout=100)
