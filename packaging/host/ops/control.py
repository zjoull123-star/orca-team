#!/usr/bin/python3
"""Guest-side status and first-install control for the private virtio channel."""
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import time

ROOT = Path("/srv/orca-team")
RELEASE = ROOT / "release"
OPS = ROOT / "input-tls"
DEVICE = "/dev/virtio-ports/team.control"
PIN = "b37bb49cac3f7f06b414b5a7bce144b2e4bc51fb5052e50b034dbd5717f3c73d"
DOCKER = ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock"]
INSTALL = [
    "/usr/sbin/runuser", "-u", "ubuntu", "--", str(RELEASE / "team-release"),
    "install-first", "--plan", str(RELEASE / "approved.json"), "--plan-sha256", PIN,
    "--target", str(ROOT / "state/installed"), "--tls-cert", str(OPS / "certificate.pem"),
    "--tls-key", str(OPS / "key.pem"),
]
TARGET = ROOT / "state/installed"

def run(*args, timeout=15):
    return subprocess.run(
        args, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True, timeout=timeout
    ).stdout.strip()

def status():
    approval = (RELEASE / "approved.json").read_bytes()
    if hashlib.sha256(approval).hexdigest() != PIN:
        raise ValueError("approval digest")
    plan = json.loads(approval)
    descriptor = (RELEASE / "candidate/images/images.json").read_bytes()
    if hashlib.sha256(descriptor).hexdigest() != plan["candidate"]["imagesJsonSha256"]:
        raise ValueError("descriptor digest")
    images = json.loads(descriptor)
    for key in ("teamImage", "postgresImage"):
        reference = images[key]
        if run(*DOCKER, "image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}",
               reference) != reference + " linux/arm64":
            raise ValueError("image identity")
    if run(*DOCKER, "info", "--format", "{{.DockerRootDir}}") != str(ROOT / "docker"):
        raise ValueError("engine location")
    portal_ready = Path("/run/orca-team-portal/ready").is_file()
    receipt = TARGET / "restore.json"
    if receipt.is_file():
        stored = json.loads(receipt.read_bytes())
        if stored.get("firstInstallPlanSha256") != PIN or stored.get("installationMode") != "first-install":
            raise ValueError("receipt")
        stage = "installed"
    elif not TARGET.exists() and not tuple((ROOT / "state").glob(".orca-first-install.*")):
        stage = "awaiting-password"
    else:
        stage = "inspect-required"
    routes = run("/sbin/ip", "-j", "-4", "route", "show", "table", "all")
    ipv6 = run("/sbin/ip", "-j", "-6", "addr", "show", "scope", "global")
    if any(not row.get("dst") or row["dst"] == "default" for row in json.loads(routes)) or json.loads(ipv6):
        raise ValueError("guest network scope")
    return {"phase": stage, "imagesPinned": True, "privateEngine": True, "noDefaultRoute": True,
            "portalReady": portal_ready, "guestCpus": os.cpu_count(),
            "guestMemKiB": int(Path("/proc/meminfo").read_text().splitlines()[0].split()[1]),
            "dataFilesystem": run("/usr/bin/findmnt", "-n", "-o", "FSTYPE", "--target", str(ROOT)),
            "certificateSha256": hashlib.sha256((OPS / "certificate.pem").read_bytes()).hexdigest(),
            "containers": len(run(*DOCKER, "ps", "-aq").splitlines()),
            "volumes": len(run(*DOCKER, "volume", "ls", "-q").splitlines())}

def dispatch(message):
    action = message.get("action")
    if action == "poweroff" and set(message) == {"action"}:
        return {"accepted": True}
    state = status()
    if action == "status" and set(message) == {"action"}:
        return state
    if action in {"portal-start", "portal-stop"} and set(message) == {"action"}:
        if state["phase"] != "installed":
            return {"error": "initialization-not-finished"}
        run("/bin/systemctl", action.removeprefix("portal-"), "team-portal.service", timeout=125)
        return {"accepted": True}
    if action != "install" or set(message) != {"action", "password"}:
        return {"error": "unrecognized-command"}
    if state["phase"] != "awaiting-password" or state["portalReady"] or state["containers"] or state["volumes"]:
        return {"error": "target-not-empty-or-requires-inspection"}
    try:
        raw = base64.b64decode(message.pop("password"), validate=True)
        text = raw.decode("utf-8")
        if not (12 <= len(text.encode("utf-16-le")) // 2 and len(raw) <= 256) or {"\r", "\n", "\0"}.intersection(text):
            raise ValueError
    except (ValueError, UnicodeError):
        return {"error": "invalid-password-format"}
    finally:
        message.clear()
    # Only the installer receives the secret on an anonymous pipe. Its raw output is not retained.
    result = subprocess.run(INSTALL, input=raw + b"\n", capture_output=True, timeout=300)
    del raw, text
    if result.returncode != 0:
        return {"error": "installer-stopped-check-state", "exit": result.returncode}
    value = json.loads(result.stdout)
    if value != {"initializationClosed": True, "installed": True, "portalOpened": False}:
        return {"error": "unexpected-install-receipt"}
    if status()["phase"] != "installed":
        return {"error": "installed-receipt-unconfirmed"}
    return value

def serve():
    while True:
        try:
            with open(DEVICE, "r+b", buffering=0) as channel:
                line = channel.readline(2049)
                if not line:
                    time.sleep(.2)
                    continue
                if len(line) > 2048 or not line.endswith(b"\n"):
                    continue
                try:
                    message = json.loads(line)
                    line = b""
                    if not isinstance(message, dict) or set(message) - {"action", "password"}:
                        raise ValueError
                    poweroff = message == {"action": "poweroff"}
                    reply = dispatch(message)
                except Exception:
                    poweroff = False
                    reply = {"error": "guest-precheck-or-command-failed"}
                channel.write(json.dumps(reply, sort_keys=True).encode() + b"\n")
                if poweroff:
                    subprocess.run(["/bin/systemctl", "poweroff", "--no-block"], check=True)
                    time.sleep(10)
        except OSError:
            time.sleep(.2)

if __name__ == "__main__":
    serve()
