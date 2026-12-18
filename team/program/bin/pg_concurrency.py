"""Measure concurrent workbench readiness on a disposable local Team fixture."""
import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import http.client
import json
import os
from pathlib import Path
import re
import socket
import ssl
import stat
import subprocess
import sys
from threading import Barrier
import time
from urllib.parse import urlencode
from uuid import UUID

import pg_offline as gate
from pg_public_provider import private_bytes

HOST = "portal.team.test"
PORT = 8443
ORIGIN = f"https://{HOST}:{PORT}"
READY_FORM = re.compile(
    rb'action="https://(w-([a-f0-9-]{36})\.team\.test):8443/redeem">'
    rb'<input name="ticket" type="hidden" value="([A-Za-z0-9_-]{43})"')
WINDOW = 39
LABEL = "orca-team.personal"
DOCKER = ("/usr/bin/docker", "--host", "unix:///var/run/docker.sock")
TRANSPORT_ERRORS = (OSError, http.client.HTTPException)


class Portal(http.client.HTTPSConnection):
    def __init__(self, route, tls, host, timeout):
        super().__init__(host, PORT, timeout=timeout, context=tls)
        self.route = route

    def connect(self):
        raw = socket.socket(socket.AF_UNIX)
        try:
            raw.settimeout(self.timeout)
            raw.connect(os.fspath(self.route))
            self.sock = self._context.wrap_socket(raw, server_hostname=self.host)
        except BaseException:
            raw.close()
            raise


def request(route, tls, path, *, form=None, cookie=None, host=HOST, timeout=5):
    connection = Portal(route, tls, host, timeout)
    headers = {"Host": f"{host}:{PORT}"}
    if cookie:
        headers["Cookie"] = cookie
    if form is not None:
        headers.update({"Origin": ORIGIN, "Content-Type": "application/x-www-form-urlencoded"})
    try:
        connection.request("GET" if form is None else "POST", path,
                           None if form is None else urlencode(form), headers)
        with connection.getresponse() as response:
            # For Web readiness we only need verified status and content type.
            body = response.read(262144) if form is not None else b""
            return response.status, response.headers, body
    finally:
        connection.close()


def elapsed(start):
    return round(1000 * (time.monotonic() - start))


def open_workbench(call, path, cookie, start):
    row = {"outcome": "open-timeout", "statuses": [], "openMs": None}
    deadline = start + WINDOW
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            status, _, body = call(path, form={}, cookie=cookie, timeout=min(5, remaining))
        except TRANSPORT_ERRORS:
            row["outcome"] = "open-timeout" if time.monotonic() >= deadline else "open-transport-error"
            break
        row["statuses"].append(status)
        if time.monotonic() > deadline:
            break
        if status != 202:
            match = READY_FORM.search(body) if status == 200 else None
            row.update(outcome="launch-ticket" if match else ("invalid-launch" if status == 200 else "open-refused"),
                       openMs=elapsed(start))
            return row, match
        time.sleep(max(0, min(.4, deadline - time.monotonic())))
    row["openMs"] = elapsed(start)
    return row, None


def prove_workbench(call, pair, measurements, start):
    attempts, tickets = zip(*pair, strict=True)
    tickets = tuple(ticket for ticket in tickets if ticket is not None)
    row = {"attempts": attempts, "sameHostRetry": len(tickets) == 2 and tickets[0][1] == tickets[1][1],
           "workbenchReady": False, "readyMs": None, "redeemStatus": None, "webStatus": None}
    if not row["sameHostRetry"]:
        row["outcome"] = ("retry-host-mismatch" if len(tickets) == 2 else
                          next(attempt["outcome"] for attempt in attempts if attempt["outcome"] != "launch-ticket"))
        return row, None
    host, generation, ticket = (part.decode("ascii") for part in tickets[0].groups())
    stage = "redeem"
    try:
        status, headers, _ = call("/redeem", host=host, form={"ticket": ticket}, timeout=9)
        row["redeemStatus"] = status
        cookie = headers.get("Set-Cookie", "").split(";", 1)[0]
        location = headers.get("Location", "")
        if status != 303 or not cookie.startswith("__Host-workbench=") or location.split("#", 1)[0] != "/web-index.html":
            row["outcome"] = "redeem-unconfirmed" if status == 303 else "redeem-refused"
            return row, generation
        stage = "web"
        status, headers, _ = call("/web-index.html", host=host, cookie=cookie)
        row["webStatus"] = status
        row["workbenchReady"] = status == 200 and headers.get("Content-Type", "").startswith("text/html")
        row["outcome"] = "ready" if row["workbenchReady"] else "web-not-ready"
        if row["workbenchReady"]:
            row["readyMs"] = elapsed(start)
    except TRANSPORT_ERRORS:
        row["outcome"] = stage + "-transport-error"
    finally:
        row["resources"] = measurements(generation)
    return row, generation


def resource_peaks(scope, generation):
    # A separate, optional read-only observer. Keep IDs, paths and Docker
    # diagnostics out of the report, and bind the query to this fixture.
    unavailable = {"state": "unavailable"}
    try:
        sha = sha256(os.fsencode(scope)).hexdigest()
        ids = subprocess.check_output(
            [*DOCKER, "ps", "-q", "--no-trunc", "--filter", f"label={LABEL}.scope={sha}",
             "--filter", f"label={LABEL}={generation}"], stderr=subprocess.DEVNULL, text=True, timeout=2).split()
        if len(ids) != 1 or not re.fullmatch("[a-f0-9]{64}", ids[0]):
            return unavailable
        container = ids[0]
        pid = int(subprocess.check_output(
            [*DOCKER, "inspect", "--type", "container", "-f", "{{.State.Pid}}", container],
            stderr=subprocess.DEVNULL, text=True, timeout=2))
        if pid <= 0:
            return unavailable
        group = next((line[3:] for line in Path(f"/proc/{pid}/cgroup").read_text().splitlines()
                      if line.startswith("0::/")), "")
        if not re.fullmatch(r"/(?:system\.slice/docker-" + container + r"\.scope|docker/" + container + ")", group):
            return unavailable
        root = Path("/sys/fs/cgroup" + group)
        metrics = {}
        for name, leaf in (("memoryPeakBytes", "memory.peak"), ("pidsPeak", "pids.peak"),
                           ("memoryLimitBytes", "memory.max"), ("pidsLimit", "pids.max")):
            try:
                metrics[name] = int((root / leaf).read_text())
            except (OSError, ValueError):
                continue
        try:
            metrics["oomKills"] = int(dict(line.split() for line in (root / "memory.events").read_text().splitlines())["oom_kill"])
        except (OSError, ValueError, KeyError):
            pass
        return {"state": "captured" if metrics else "unavailable", **metrics}
    except (OSError, ValueError, subprocess.SubprocessError):
        return unavailable


def measure(route, tls, organization, project, accounts, scope=None):
    project_path = f"/projects/{organization}/{project}/open" if project else "/open"

    def call(path, **options):
        return request(route, tls, path, **options)

    def login(name, password):
        try:
            status, headers, _ = call("/sessions", form={"org": organization, "user": name, "password": password})
        except TRANSPORT_ERRORS:
            return None, None
        return status, headers.get("Set-Cookie", "").split(";", 1)[0] if status == 303 else None

    def measurements(generation):
        return resource_peaks(scope, generation) if scope else {"state": "not-requested"}

    with ThreadPoolExecutor(max_workers=len(accounts) * 2) as pool:
        signed_in = list(pool.map(lambda pair: login(*pair), accounts.items()))
        retries = []
        active = sum(bool(cookie) for _, cookie in signed_in)
        if active:
            barrier = Barrier(active * 2, action=lambda: starts.append(time.monotonic()), timeout=8)
            starts = []

            def open_after_barrier(cookie):
                barrier.wait()
                return open_workbench(call, project_path, cookie, starts[0])

            retries = [pool.submit(open_after_barrier, cookie) for _, cookie in signed_in if cookie for _ in range(2)]
    pending = iter(retries)
    # Keep the product's two concurrent pairing slots separate from the
    # opening load. One ticket per user is redeemed, without retry on failure.
    with ThreadPoolExecutor(max_workers=2) as pool:
        checks = [pool.submit(prove_workbench, call, (next(pending).result(), next(pending).result()),
                              measurements, starts[0]) if cookie else None for _, cookie in signed_in]
        rows, generations = [], set()
        for index, ((status, _), check) in enumerate(zip(signed_in, checks, strict=True), 1):
            if check:
                row, generation = check.result()
                if row["workbenchReady"]:
                    generations.add(generation)
            else:
                row = {"outcome": "sign-in-failed", "workbenchReady": False, "readyMs": None}
            rows.append({"userIndex": index, "signInStatus": status, **row})
    ready = sum(row["workbenchReady"] for row in rows)
    peaks = [row.get("resources", {}) for row in rows]
    observed = {
        key: max(values)
        for key in ("memoryPeakBytes", "pidsPeak")
        if (values := [item[key] for item in peaks if key in item])
    }
    return {"instancesRequested": len(accounts), "concurrentClients": len(retries),
            "readyHosts": len(generations), "readyUsers": ready, "failedUsers": len(accounts) - ready,
            "sameHostRetryPairs": sum(row.get("sameHostRetry", False) for row in rows),
            "openWindowMs": WINDOW * 1000, "requests": rows,
            "resources": {"observedPerInstanceMax": observed,
                          "instancesWithPeak": sum("memoryPeakBytes" in item or "pidsPeak" in item for item in peaks)},
            "passed": ready == len(accounts) == len(generations),
            "coverage": "personal-workbench-readiness" if project is None else "project-workbench-readiness",
            "modelRequests": 0}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--socket", type=Path, required=True)
    parser.add_argument("--certificate", type=Path, required=True)
    parser.add_argument("--fixture", type=Path, required=True, help="private JSON containing only synthetic accounts")
    parser.add_argument("--instances", type=int, choices=(2, 4, 8), required=True)
    parser.add_argument("--resource-target", type=Path, help="optional owned disposable installation for local cgroup peaks")
    args = parser.parse_args()
    try:
        gate.require(os.getuid() != 0, "use the disposable installation owner")
        route = gate.path(args.socket)
        metadata = route.lstat()
        gate.require(stat.S_ISSOCK(metadata.st_mode) and metadata.st_uid == os.getuid(),
                     "fixture must use an owned, local Team portal socket")
        doc = json.loads(private_bytes(gate.path(args.fixture), 65536))
        project = doc.get("project")
        gate.require(set(doc) in ({"synthetic", "organization", "accounts"},
                                  {"synthetic", "organization", "accounts", "project"})
                     and doc["synthetic"] is True and gate.valid_database("orca", doc["organization"])
                     and ("project" not in doc or str(UUID(project)) == project), "use a disposable synthetic fixture")
        accounts = dict(list(doc["accounts"].items())[:args.instances])
        gate.require(len(accounts) == args.instances and all(
            re.fullmatch(r"[a-z][a-z0-9_-]{2,63}", name) and isinstance(password, str)
            and 1 <= len(password) <= 256 for name, password in accounts.items()),
            "fixture does not supply enough valid synthetic accounts")
        scope = None
        if args.resource_target:
            target = gate.path(args.resource_target)
            gate.directory(target)
            scope = target / "volumes/workspace/state/native"
            gate.directory(gate.path(scope))
            gate.require(gate.JSON_file(target / "restore.json")["organization"] == doc["organization"],
                         "resource target organization differs")
        tls = ssl.create_default_context(cafile=str(gate.path(args.certificate)))
        result = measure(route, tls, doc["organization"], project, accounts, scope)
        print(json.dumps(result, sort_keys=True))
        return 0 if result["passed"] else 1
    except (OSError, ValueError, KeyError, TypeError, AttributeError, http.client.HTTPException):
        parser.exit(1, "Concurrency check refused or the local synthetic request failed. No account data is printed.\n")


if __name__ == "__main__":
    sys.exit(main())
