"""Private local Docker controller for PostgreSQL workbenches."""
import argparse
from contextlib import contextmanager
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import socket
from socketserver import StreamRequestHandler, ThreadingUnixStreamServer
import stat
import struct
import subprocess
import sys
import tempfile
import time
import uuid


sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "bin"))
from project_repos import seed_copy
from workbench_storage import binding_key, StorageError, load_policy, open_storage, private_directory, private_json, volumes


IMAGE = re.compile(r"sha256:[0-9a-f]{64}")
CONTAINER = re.compile(r"[0-9a-f]{64}")
COMMIT = re.compile(r"[0-9a-f]{40}")
LABEL = "orca-team.personal"
APP_VERSION = "1.4.310"
ARTIFACT_VERSION = re.compile(r"0\.1\.0\+[0-9a-f]{12}")
# Opt-in company credentials a member's container may receive (see docs/OPERATIONS.md).
COMPANY_ENV = {"CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "GEMINI_API_KEY"}
COMPANY_VALUE = re.compile(r"[A-Za-z0-9._~+/=-]{1,4096}")


def startup_event(step, **fields):
    if os.environ.get("ORCA_TEAM_STARTUP_TRACE") == "1":
        print(json.dumps({"event":"workbench_startup", "step":step, **fields}),file=sys.stderr,flush=True)


def canonical_uuid(value):
    if not isinstance(value, str) or str(uuid.UUID(value)) != value:
        raise ValueError("Invalid binding")
    return value


def directory(path):
    path.mkdir(mode=0o700, exist_ok=True)
    state = path.lstat()
    if not stat.S_ISDIR(state.st_mode) or state.st_uid != os.getuid() or state.st_mode & 0o077:
        raise RuntimeError("Personal controller requires a private owned directory")
    return path


def install_once(path, value):
    """Write a recoverable receipt without replacing previous identity."""
    data = json.dumps(value, sort_keys=True).encode()
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=".receipt-") as staging:
        staging.write(data)
        staging.flush()
        os.fsync(staging.fileno())
        try:
            os.link(staging.name, path)
        except FileExistsError:
            if path.read_bytes() != data:
                raise RuntimeError("Personal runtime receipt mismatch") from None
        fd = os.open(path.parent, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


class ImageUnavailable(RuntimeError):
    """Docker explicitly refused this local-only create before allocation."""


class OperationDeadline(StorageError):
    def __init__(self):
        super().__init__("storage-operation-deadline-exceeded")


class Runtime:
    def __init__(self, config, request):
        self.config = config
        self.action = request["action"]
        self.row = request["row"]
        self.started = time.monotonic()
        self.deadline = self.started + 21
        self.generation = canonical_uuid(self.row["generation"])
        self.org = canonical_uuid(self.row["org"])
        self.host = self.row["host"]
        match = re.fullmatch(rf"w-{self.generation}[.]team[.]test:([1-9][0-9]{{0,4}})", self.host)
        if not match or int(match[1]) > 65535:
            raise ValueError("Invalid personal route")
        self.record = config.root / "registry" / self.generation
        binding_file = self.record / "binding"
        if self.action == "ensure" or not binding_file.is_file():
            self.binding = {**{"org": self.org, "generation": self.generation, "host": self.host},
                            "actor": canonical_uuid(self.row["actor"]), "space": canonical_uuid(self.row["space"])}
            if self.row.get("repo_commit") is not None:
                commit = self.row["repo_commit"]
                if not isinstance(commit, str) or not COMMIT.fullmatch(commit):
                    raise ValueError("Invalid pinned project commit")
                self.binding["repo_commit"] = commit
                self.binding["private_generation"] = True
        else:
            self.binding = json.loads(binding_file.read_bytes())
        if any(self.binding[k] != self.row[k] for k in ("org", "generation", "host")):
            raise RuntimeError("Personal binding mismatch")
        self.commit = self.binding.get("repo_commit")
        self.cwd = "/work/repo" if self.commit else "/work"
        self.key = binding_key(self.binding)
        self.name = "orca-team-personal-" + hashlib.sha256(f"{config.root}:{self.key}".encode()).hexdigest()
        self.scope = hashlib.sha256(str(config.root).encode()).hexdigest()
        self.link = config.root / "links" / self.generation
        # Orcad keeps its state in the profile but falls back to private /tmp
        # for Unix sockets whose profile-relative paths exceed sockaddr_un.
        # Give this generation's same profile a scoped container path so the
        # daemon and other stock IPC sockets never enter the durable volume.
        self.profile_mount = (f"/var/lib/orca-team/workbenches/{self.generation}"
                              "/private-generation-state/persisted-user-profile/orca")
        self.exchange = [(config.root / "artifact-out" / self.key, "/exchange/out", "rw"),
                         (config.root / "artifact-in" / self.key, "/exchange/in", "ro")] if self.commit else []
        if self.binding.get("private_generation"):
            # The same root is captured by cold_volume.import_path and mounted by pg_offline.
            self.exchange[1] = (config.root.parents[1] / "in" / self.key, "/exchange/in", "ro")
            for module in ("exchange.mjs", "artifact-content.mjs"):
                self.exchange.append((config.manager.parent / "team-api" / module, "/team-api/" + module, "ro"))
        # Native agent CLIs (claude, agy, ...) installed on the host, read-only.
        self.extra_mounts = [(config.agent_clis, "/agent-cli", "ro")] if getattr(config, "agent_clis", None) else []
        self.text_request = request.get("text")
        self.link_query = request.get("link")
        if self.link_query is not None:
            if self.action not in {"observe", "revoke-link", "isolate-link"} or not binding_file.is_file():
                raise ValueError("Unexpected link proof request")
            if any(self.binding.get(k) != self.row.get(k) for k in ("actor", "space", "repo_commit")):
                raise RuntimeError("Personal audit binding mismatch")
            if not isinstance(self.link_query, dict) or set(self.link_query) - {"invitation", "device", "requestId", "statusRequestId"}:
                raise ValueError("Invalid link query")
            for key in ("invitation", "device", "requestId"):
                canonical_uuid(self.link_query[key])
            status = self.link_query.get("statusRequestId")
            if status is not None and (not isinstance(status, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", status)):
                raise ValueError("Invalid status request reference")
        self.device = request.get("device")
        if self.device is not None:
            canonical_uuid(self.device)

    @contextmanager
    def locked(self):
        fd = os.open(self.config.root / "locks" / self.key, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "rb") as lock:
            end = min(time.monotonic() + 1, self.deadline)
            while True:
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    waiting = end - time.monotonic()
                    if waiting <= 0:
                        raise RuntimeError("Personal runtime operation is in progress") from None
                    time.sleep(min(0.05,waiting))
            self.remaining()
            directory(self.record)
            install_once(self.record / "binding", self.binding)
            yield

    def remaining(self):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise OperationDeadline()
        return remaining

    def docker(self, *args, timeout=5, absent=False, native_status=False, payload=None):
        result = subprocess.run(
            ["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", *args],
            env={"PATH": "/usr/bin:/bin", "HOME": "/nonexistent", "LANG": "C"},
            timeout=min(timeout, self.remaining()), capture_output=True, text=True, input=payload, encoding="utf-8",
        )
        if result.returncode:
            if native_status and result.returncode == 1 and self.transient_status_error(result.stdout):
                return result.stdout.strip()
            if args[0] == "create" and ("No such image:" in result.stderr or "unknown image" in result.stderr):
                raise ImageUnavailable("Pinned local image unavailable")
            if absent and ("No such container" in result.stderr or "No such object" in result.stderr):
                return None
            raise RuntimeError("Local Docker operation failed")
        return result.stdout.strip()

    def inspect(self, reference=None):
        result = self.docker("inspect", "--type", "container", reference or self.name, absent=True)
        if result is None:
            return None
        record, = json.loads(result)
        labels = record["Config"]["Labels"]
        if (record["Image"] != self.config.image or labels.get(LABEL) != self.generation
                or labels.get(LABEL + ".owner") != self.key or labels.get(LABEL + ".scope") != self.scope
                or not CONTAINER.fullmatch(record["Id"])):
            raise RuntimeError("Personal container ownership mismatch")
        return record

    def check_mounts(self, record, work, state, *, require_running=True):
        received = {m["Destination"]: (m["Source"], m["RW"]) for m in record["Mounts"] if m["Type"] == "bind"}
        expected = {
            "/work": (str(work), True), "/state": (str(state), True), "/link": (str(self.link), True),
            "/tools": (str(self.config.tools), False), "/server": (str(self.config.server), False),
            "/manager": (str(self.config.manager), False),
            self.profile_mount: (str(state / "orca"), True),
        }
        expected.update({destination: (str(source), mode == "rw") for source, destination, mode in self.exchange + self.extra_mounts})
        if received != expected or record["Config"]["WorkingDir"] != self.cwd or (require_running and not record["State"]["Running"]):
            raise RuntimeError("Personal container runtime configuration mismatch")
        if require_running and self.config.storage is not None:
            fields="%t %i %b %S"
            try:
                mounted=self.docker("exec",record["Id"],"/usr/bin/stat","-f","-c",fields,
                                    "/work","/state",self.profile_mount)
                expected=subprocess.check_output(["/usr/bin/stat","-f","-c",fields,work,state,state/"orca"],
                                                 timeout=min(2,self.remaining()),text=True).strip()
            except OperationDeadline:
                raise
            except (OSError,RuntimeError,subprocess.SubprocessError) as error:
                raise StorageError("container-storage-readback-unavailable") from error
            if mounted!=expected:
                raise StorageError("container-storage-mount-unconfirmed")

    @staticmethod
    def transient_status_error(output):
        try:
            reply = json.loads(output)
            error = reply["error"]
            return (set(reply) == {"id","ok","error","_meta"} and reply["id"] == "local"
                    and reply["ok"] is False and reply["_meta"] == {"runtimeId":None}
                    and set(error) == {"code","message","data"} and error["code"] == "runtime_unavailable"
                    and error["message"] in {"This terminal could not connect to Orca.",
                                              "Orca closed the connection before responding."})
        except (TypeError,ValueError,KeyError):
            return False

    def cli(self, container, *args, startup_probe=False):
        native_status = startup_probe and args == ("status",)
        envelope = json.loads(self.docker("exec", "-w", self.cwd, container,
            "orca-ide", *args, "--environment", "local", "--json", timeout=4,native_status=native_status))
        if envelope.get("ok") is not True and not (native_status and self.transient_status_error(json.dumps(envelope))):
            raise RuntimeError("Personal Orca operation failed")
        return envelope

    def project_checkout(self, cid, runtime_id):
        def native(*args):
            reply = self.cli(cid, *args)
            if reply["_meta"]["runtimeId"] != runtime_id:
                raise RuntimeError("Project Orca identity changed")
            return reply["result"]

        def setup():
            return [item for item in native("project", "setups")["setups"] if item["path"] == self.cwd]

        matches = setup()
        if not matches:
            repo = native("repo", "add", "--path", self.cwd, "--kind", "git")["repo"]
            matches = [item for item in setup() if item["repoId"] == repo["id"]]
        if len(matches) != 1:
            raise RuntimeError("Native project checkout binding missing or ambiguous")
        bound = matches[0]
        if not any(item["id"] == bound["projectId"] for item in native("project", "list")["projects"]):
            raise RuntimeError("Native project does not own the checkout")
        return {"commit": self.commit, "path": self.cwd, "projectId": bound["projectId"], "repoId": bound["repoId"]}

    def live_runtime(self, record):
        work, state = self.storage_paths()
        self.check_mounts(record, work, state)
        status = self.cli(record["Id"], "status")
        runtime = status["result"]["runtime"]
        runtime_id = canonical_uuid(runtime["runtimeId"])
        if (runtime["state"] != "ready" or not runtime["reachable"] or runtime["appVersion"] != APP_VERSION
                or status["_meta"]["runtimeId"] != runtime_id):
            raise RuntimeError("Local Orca runtime is unavailable")
        return runtime_id

    def storage_paths(self, *, enroll=False):
        owner = self.config.root / "volumes" / self.key
        old_work = owner / "work"
        old_state = owner / "state" / self.generation
        if enroll and self.config.storage is None:
            raise StorageError(self.config.storage_blocked)
        if enroll:
            directory(directory(owner)/"state")
        policy = self.config.storage
        if policy is None:
            if any(os.path.lexists(path) for path in (owner/"work.ext4",owner/"work-storage.json",
                                                     old_state.with_suffix(".ext4"),self.record/"state-storage.json")):
                raise StorageError(self.config.storage_blocked)
            return old_work, old_state
        if os.path.lexists(old_work) or os.path.lexists(old_state):
            raise StorageError("existing-unmanaged-volume-requires-independent-migration")
        for path in (owner.parent,owner,old_state.parent):
            with open_storage(path,is_directory=True) as fd:
                private_directory(os.fstat(fd))
        selected=volumes(policy,self.config.root,self.key,self.generation)
        observed=[volume.read() for volume in selected]
        if observed[0]["filesystemId"]==observed[1]["filesystemId"]:
            raise StorageError("work-and-state-storage-must-be-distinct")
        for path,receipt in zip((owner/"work-storage.json",self.record/"state-storage.json"),observed):
            try:
                if enroll:
                    install_once(path,receipt)
                elif private_json(path)!=receipt:
                    raise StorageError("managed-storage-identity-changed")
            except (OSError,RuntimeError,ValueError) as error:
                raise StorageError("managed-storage-identity-changed") from error
        return tuple(volume.target for volume in selected)

    def stop_owned_container(self, cid):
        owned = self.inspect(cid)
        if owned is None:
            return
        if owned["Id"] != cid:
            raise RuntimeError("Owned start changed before containment")
        if owned["State"]["Running"] or owned["State"].get("Restarting"):
            self.docker("stop", "--time", "2", cid)
        owned = self.inspect(cid)
        if owned is not None and (owned["Id"] != cid or owned["State"]["Running"] or
                                  owned["State"].get("Restarting")):
            raise RuntimeError("Owned stop unconfirmed")

    def contain_failed_storage(self, cid, error, *, keep_hold=False):
        # Cleanup has a bounded deadline even if readiness exhausted its own.
        self.deadline = time.monotonic() + 12
        try:
            self.stop_owned_container(cid)
        except Exception:
            try:
                install_once(self.record/"storage-stop-unconfirmed",cid)
            except (OSError,RuntimeError) as receipt_error:
                raise StorageError("storage-start-stop-and-hold-unconfirmed") from receipt_error
            raise StorageError("storage-start-stop-unconfirmed") from error
        if keep_hold:
            raise StorageError("storage-ready-rollback-unconfirmed") from error
        try:
            (self.record/"storage-start-in-progress").unlink(missing_ok=True)
        except OSError as receipt_error:
            raise StorageError("storage-stop-confirmed-hold-unresolved") from receipt_error

    def confirm_start_storage(self, cid, work, state):
        try:
            self.remaining()
            fresh=self.inspect()
            if (fresh is None or fresh["Id"]!=cid or not fresh["State"]["Running"]
                    or fresh["State"].get("Restarting")):
                raise StorageError("storage-start-identity-or-state-changed")
            if self.storage_paths() != (work,state):
                raise StorageError("managed-storage-identity-changed")
            self.check_mounts(fresh, work, state)
            self.remaining()
        except Exception as error:
            self.contain_failed_storage(cid,error)
            if isinstance(error,StorageError):
                raise
            raise StorageError("storage-start-verification-failed") from error

    def require_no_storage_hold(self):
        if any(os.path.lexists(self.record/name)
               for name in ("storage-start-in-progress","storage-stop-unconfirmed")):
            raise StorageError("storage-start-held-for-retirement")

    def wait_until_ready(self, cid):
        bridge = self.link / (self.generation + ".sock")
        observed_runtime = None
        bridge_reported = False
        for observation in range(35):
            self.remaining()
            try:
                bridge_info = bridge.lstat()
            except FileNotFoundError:
                bridge_info = None
            if bridge_info is not None:
                if not stat.S_ISSOCK(bridge_info.st_mode) or bridge_info.st_uid != os.getuid():
                    raise StorageError("storage-bridge-identity-mismatch")
                if not bridge_reported:
                    startup_event("bridge-ready",elapsedMs=int((time.monotonic()-self.started)*1000))
                    bridge_reported = True
                reply = self.cli(cid, "status",startup_probe=True)
                if observation==0 or not getattr(self,"reported_status",False):
                    startup_event("first-status",ok=reply.get("ok") is True,elapsedMs=int((time.monotonic()-self.started)*1000))
                    self.reported_status=True
                self.remaining()
                if reply.get("ok") is False and observed_runtime is None:
                    time.sleep(min(0.2,self.remaining()))
                    continue
                payload = reply["result"]
                runtime = payload["runtime"]
                state, graph = runtime["state"], payload["graph"]["state"]
                if payload["target"] != {"kind":"local"} or runtime.get("appVersion") not in (APP_VERSION,None):
                    raise StorageError("storage-native-runtime-identity-mismatch")
                if runtime["reachable"] is True and state in {"ready","graph_not_ready"}:
                    runtime_id = canonical_uuid(runtime["runtimeId"])
                    if (runtime["appVersion"] != APP_VERSION or reply["_meta"]["runtimeId"] != runtime_id
                            or observed_runtime not in (None,runtime_id)):
                        raise StorageError("storage-native-runtime-identity-mismatch")
                    observed_runtime = runtime_id
                    if state == "ready" and graph == "ready":
                        startup_event("graph-ready",identityMatched=True,elapsedMs=int((time.monotonic()-self.started)*1000))
                        ready = {"generation": self.generation, "container": cid, "runtime": runtime_id}
                        if self.commit:
                            ready["checkout"] = self.project_checkout(cid, runtime_id)
                        self.remaining()
                        return ready
                    if state != "graph_not_ready" or not isinstance(graph,str) or graph == "ready":
                        raise StorageError("storage-native-runtime-status-invalid")
                elif not (runtime["reachable"] is False and state in {"not_running","stale_bootstrap"}
                          and runtime["runtimeId"] is None and reply["_meta"]["runtimeId"] == "none"
                          and graph == "not_running" and observed_runtime is None):
                    raise StorageError("storage-native-runtime-status-invalid")
            time.sleep(min(0.2,self.remaining()))
        raise StorageError("storage-native-runtime-not-ready")

    def publish_release(self, ready):
        # Only /native-control and /native-links are shared with the offline gateway.
        # Keep the registry private. The instance can write its own /link, never control.
        if self.commit:
            return
        version = (self.config.server / "orcad/.version").read_text().strip()
        if version != self.config.artifact_version:
            raise StorageError("storage-native-runtime-identity-mismatch")
        generation = canonical_uuid(ready["generation"])
        runtime = canonical_uuid(ready["runtime"])
        path = self.config.root / "control" / f"release-{generation}-{runtime}.json"
        install_once(path, {"generation": generation, "runtime": runtime,
                            "container": ready["container"], "artifact": version})

    def publish_start(self, ready):
        path = self.record / "ready"
        previous = os.path.lexists(path)
        try:
            self.remaining()
            install_once(path,ready)
            self.publish_release(ready)
            self.remaining()
            (self.record/"storage-start-in-progress").unlink()
        except Exception as error:
            rollback_failed = False
            if not previous:
                # install_once can link the receipt before reporting an fsync failure.
                # Roll back only this attempt's exact, never an older receipt.
                try:
                    if os.path.lexists(path):
                        if private_json(path) != ready:
                            raise StorageError("storage-ready-identity-changed")
                        path.unlink()
                except (OSError,StorageError):
                    rollback_failed = True
            self.contain_failed_storage(ready["container"],error,keep_hold=rollback_failed)
            if isinstance(error,StorageError):
                raise
            raise StorageError("storage-ready-publication-failed") from error

    def idle_timeout(self):
        config = self.config.idle_config
        if config is None or not os.path.lexists(config):
            return 1_800_000
        try:
            policy = private_json(config)
            value = policy["timeoutSeconds"]
            if set(policy) == {"timeoutSeconds"} and type(value) is int and 0 <= value <= 3600:
                return value * 1000
        except (OSError, ValueError, KeyError, TypeError):
            pass
        return 0  # An invalid policy cannot enable a stop.

    def idle_receipt(self, ready):
        if ready["runtime"] != canonical_uuid(self.row["runtime"]):
            raise RuntimeError("Idle wake binding changed")
        cid = ready["container"]
        record = self.inspect(cid)
        if record is None or record["Id"] != cid:
            raise RuntimeError("Idle container identity unconfirmed")
        state = record["State"]
        work, profile = self.storage_paths()
        self.check_mounts(record, work, profile, require_running=False)
        if (state["Running"] or state["Restarting"] or state["Paused"] or state["Dead"]
                or state["OOMKilled"] or state["ExitCode"] != 0 or state["Error"]):
            raise RuntimeError("Clean idle exit not confirmed")
        raw = [value.removeprefix("ORCA_TEAM_IDLE_TIMEOUT_MS=") for value in record["Config"]["Env"]
               if value.startswith("ORCA_TEAM_IDLE_TIMEOUT_MS=")]
        receipt = private_json(profile / "orca" / "orcad-idle-stop.json")
        if (len(raw) != 1 or set(receipt) != {"schemaVersion","kind","pid","version","quietSince","stoppedAt","idleTimeoutMs"}
                or type(receipt["schemaVersion"]) is not int or receipt["schemaVersion"] != 1
                or receipt["kind"] != "orcad_idle_stop" or receipt["version"] != self.config.artifact_version
                or type(receipt["pid"]) is not int or receipt["pid"] < 1
                or type(receipt["idleTimeoutMs"]) is not int or raw[0] != str(receipt["idleTimeoutMs"])
                or not 1000 <= receipt["idleTimeoutMs"] <= 3600000):
            raise RuntimeError("Native idle receipt unconfirmed")
        started, quiet, stopped, finished = [
            datetime.fromisoformat(value) for value in
            (state["StartedAt"],receipt["quietSince"],receipt["stoppedAt"],state["FinishedAt"])
        ]
        if not started <= quiet <= stopped <= finished or (stopped-quiet).total_seconds()*1000 < receipt["idleTimeoutMs"]:
            raise RuntimeError("Native idle receipt time does not match the container")
        return work, profile

    def idle_wake(self, ready):
        if any(self.binding.get(key) != self.row.get(key) for key in ("actor","space","repo_commit")):
            raise RuntimeError("Idle wake owner or space differs")
        hold = self.record / "storage-start-in-progress"
        cid = ready["container"]
        if self.action == "idle-release":
            if private_json(hold) != cid or ready["runtime"] != canonical_uuid(self.row["runtime"]):
                raise RuntimeError("Idle wake publication not confirmed")
            self.confirm_start_storage(cid, *self.storage_paths())
            hold.unlink()
            return {"released": True}
        self.require_no_storage_hold()
        work, profile = self.idle_receipt(ready)
        if self.action == "idle-status":
            return {"idle": True}
        install_once(hold, cid)
        bridge = self.link / (self.generation + ".sock")
        if os.path.lexists(bridge):
            info = bridge.lstat()
            if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
                raise RuntimeError("Idle bridge ownership unconfirmed")
            bridge.unlink()
        self.sync_company_env(profile)
        self.docker("start", cid)
        self.confirm_start_storage(cid, work, profile)
        self.apply_egress(cid)
        fresh = self.wait_until_ready(cid)
        if fresh["runtime"] == ready["runtime"]:
            raise RuntimeError("Idle wake did not get a new native runtime")
        self.confirm_start_storage(cid, work, profile)
        self.publish_release(fresh)
        with tempfile.NamedTemporaryFile(dir=self.record, prefix=".ready-", delete=False) as staging:
            staged = Path(staging.name)
            try:
                staging.write(json.dumps(fresh,sort_keys=True).encode())
                staging.flush()
                os.fsync(staging.fileno())
                os.replace(staged,self.record/"ready")
                fd=os.open(self.record,os.O_DIRECTORY)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            finally:
                staged.unlink(missing_ok=True)
        return fresh

    def egress_wanted(self):
        """Docker network for this member: the operator's egress network if the
        actor is listed in the egress policy file, otherwise no network at all.
        Project workbenches stay offline."""
        net = getattr(self.config, "egress_network", None)
        policy = getattr(self.config, "egress_members", None)
        if not net or policy is None or self.commit:
            return "none"
        try:
            allowed = json.loads(policy.read_bytes())
        except FileNotFoundError:
            return "none"
        if not isinstance(allowed, list) or not all(isinstance(a, str) for a in allowed):
            raise RuntimeError("Invalid egress policy")
        return net if self.binding.get("actor") in allowed else "none"

    def apply_egress(self, cid):
        want = self.egress_wanted()
        record = self.inspect(cid)
        current = set((record.get("NetworkSettings") or {}).get("Networks") or {})
        if current == {want}:
            return want
        for name in sorted(current):
            self.docker("network", "disconnect", "--force", name, cid)
        self.docker("network", "connect", want, cid)
        startup_event("egress-applied", network="none" if want == "none" else "egress")
        return want

    def sync_company_env(self, state):
        """Optional company credentials for this member, written into the
        member's own home and read by personal-start.sh at container start."""
        target = state / "home" / ".config" / "orca-team" / "company.env"
        # The member owns this tree, so never follow a link they planted here:
        # this code runs on the host.
        for parent in (state / "home", state / "home" / ".config", target.parent):
            try:
                info = parent.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(info.st_mode):
                raise RuntimeError("Member home path is not a plain directory")
        source_dir = getattr(self.config, "company_env", None)
        source = None if source_dir is None or self.commit else source_dir / (self.binding["actor"] + ".env")
        if source is None or not source.is_file():
            target.unlink(missing_ok=True)
            return False
        lines = []
        for raw in source.read_text().splitlines():
            if not raw.strip() or raw.lstrip().startswith("#"):
                continue
            key, sep, value = raw.partition("=")
            if not sep or key not in COMPANY_ENV or not COMPANY_VALUE.fullmatch(value):
                raise RuntimeError("Invalid company credential entry")
            lines.append(key + "=" + value)
        for parent in (state / "home", state / "home" / ".config", target.parent):
            parent.mkdir(mode=0o700, exist_ok=True)
        with tempfile.NamedTemporaryFile("w", dir=target.parent, prefix=".company-", delete=False) as staging:
            os.chmod(staging.name, 0o600)
            staging.write("\n".join(lines) + "\n")
        os.replace(staging.name, target)
        return True

    def ensure(self):
        self.require_no_storage_hold()
        work, state = self.storage_paths(enroll=True)
        startup_event("volumes-enrolled",elapsedMs=int((time.monotonic()-self.started)*1000))
        owner = self.config.root / "volumes" / self.key
        if self.commit:
            if self.config.repositories is None:
                raise RuntimeError("A trusted local project repository directory is required")
            source = self.config.repositories / self.org / self.commit
            if not os.path.lexists(source):
                source = self.config.repositories / self.org / self.binding["space"]
            if source.resolve() != source:
                raise RuntimeError("A project source cannot be a symlink")
            try:
                seed_copy(owner, source, self.commit, deadline=self.deadline, work=work)
            except (OSError, subprocess.SubprocessError, RuntimeError) as error:
                raise StorageError("source-unavailable") from error
        profile = directory(state / "orca")
        directory(self.link)
        for source, dest, _ in self.exchange:
            if dest.startswith("/exchange/"):
                directory(source)
        record = self.inspect()
        creating = self.record / "creating"
        created = self.record / "created"
        if record is None:
            if creating.exists():
                raise RuntimeError("Personal container creation outcome is unresolved")
            stale_socket = self.link / (self.generation + ".sock")
            if stale_socket.exists():
                if not stat.S_ISSOCK(stale_socket.lstat().st_mode):
                    raise RuntimeError("Personal bridge path is occupied")
                stale_socket.unlink()
            uid = str(os.getuid())
            mounts = []
            for source, dest, mode in [(work, "/work", "rw"), (state, "/state", "rw"), (self.link, "/link", "rw"),
                                       (self.config.tools, "/tools", "ro"), (self.config.server, "/server", "ro"),
                                       (self.config.manager, "/manager", "ro"),
                                       (profile, self.profile_mount, "rw"), *self.exchange, *self.extra_mounts]:
                mounts.extend(["-v", f"{source}:{dest}:{mode}"])
            idle_ms = self.idle_timeout()
            idle = ["-e",f"ORCA_TEAM_IDLE_TIMEOUT_MS={idle_ms}"] if idle_ms else []
            install_once(creating, self.generation)
            # Pin the sticky mode so Docker also mounts a writable /tmp for
            # the runtime UID after a container restart.
            try:
                self.docker("create", "--pull=never", "--init", "--network=none", "--read-only", "--log-driver=none",
                    "--restart=on-failure:3", "--name", self.name, "--label", f"{LABEL}={self.generation}",
                    "--label", f"{LABEL}.owner={self.key}", "--label", f"{LABEL}.scope={self.scope}",
                    "--cap-drop=ALL", "--security-opt=no-new-privileges",
                    f"--memory={getattr(self.config, 'container_memory', None) or '1g'}", "--cpus=1",
                    f"--pids-limit={getattr(self.config, 'container_pids', None) or 192}", "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777",
                    "--user", f"{uid}:{os.getgid()}", "-w", self.cwd,
                    "-e", ("PATH=/agent-cli/bin:" if self.extra_mounts else "PATH=") + "/server/bin:/tools/bin:/usr/bin:/bin",
                    "-e", "HOME=/state/home",
                    "-e", "XDG_CONFIG_HOME=/state/home/.config", "-e", "XDG_DATA_HOME=/state/home/.local/share",
                    "-e", "XDG_CACHE_HOME=/state/home/.cache", "-e", "SHELL=/bin/bash",
                    "-e", f"ORCA_USER_DATA_PATH={self.profile_mount}", "-e", f"ORCA_INSTANCE_ID={self.generation}",
                    "-e", "ORCA_BACKGROUND_LAUNCH=1", "-e", f"ORCA_TEAM_WORKDIR={self.cwd}", *idle, *mounts, self.config.image, "bash", "/manager/personal-start.sh",
                    timeout=8)
            except ImageUnavailable:
                creating.unlink()
                raise
            record = self.inspect()
        if record is None:
            raise RuntimeError("Personal container not found")
        startup_event("container-created",elapsedMs=int((time.monotonic()-self.started)*1000))
        cid = record["Id"]
        install_once(created, cid)
        needs_start = not record["State"]["Running"]
        if needs_start:
            self.check_mounts(record, work, state, require_running=False)
            stale_socket = self.link / (self.generation + ".sock")
            if stale_socket.exists():
                if not stat.S_ISSOCK(stale_socket.lstat().st_mode):
                    raise RuntimeError("Personal bridge path is occupied")
                stale_socket.unlink()
        if needs_start:
            self.sync_company_env(state)
        # Keep an on-disk hold until publication or exact containment succeeds.
        # A crash or failed diagnostic receipt must not leave a retryable start.
        install_once(self.record/"storage-start-in-progress",cid)
        if needs_start:
            try:
                self.docker("start", cid)
            except Exception as error:
                self.contain_failed_storage(cid,error)
                if isinstance(error,StorageError):
                    raise
                raise StorageError("storage-start-unconfirmed") from error
        self.confirm_start_storage(cid, work, state)
        self.apply_egress(cid)
        startup_event("container-running",mountsMatched=True,elapsedMs=int((time.monotonic()-self.started)*1000))
        try:
            ready = self.wait_until_ready(cid)
        except Exception as error:
            self.contain_failed_storage(cid,error)
            if isinstance(error,StorageError):
                raise
            raise StorageError("storage-native-runtime-inspection-failed") from error
        self.confirm_start_storage(cid, work, state)
        self.publish_start(ready)
        startup_event("local-ready",mountsMatched=True,elapsedMs=int((time.monotonic()-self.started)*1000))
        return ready

    def devices(self, ready):
        result = self.cli(ready["container"], "pair", "devices")
        if result["_meta"]["runtimeId"] != ready["runtime"]:
            raise RuntimeError("Personal Orca identity changed")
        return result["result"]["devices"]

    def verify_link(self, ready):
        q = self.link_query
        args = ["pair", "verify-link", q["invitation"], q["device"], q["requestId"]]
        if q.get("statusRequestId") is not None:
            args.extend(("--status-request-id", q["statusRequestId"]))
        reply = self.cli(ready["container"], *args)
        result = reply["result"]
        if (reply["_meta"]["runtimeId"] != ready["runtime"] or
                set(result) != {"v", "requestId", "linked", "issuedHere", "authenticated", "revision", "rootRevision", "keyFingerprint"} or
                type(result["v"]) is not int or result["v"] != 2 or result["requestId"] != q["requestId"] or
                any(type(result[k]) is not bool for k in ("linked", "issuedHere", "authenticated"))):
            raise RuntimeError("Unexpected native link receipt")
        revisions = [result["revision"], result["rootRevision"]]
        fingerprint = result["keyFingerprint"]
        if result["linked"]:
            if (any(type(rev) is not int or not 0 <= rev <= 9007199254740991 for rev in revisions)
                    or not isinstance(fingerprint, str) or not re.fullmatch(r"[a-f0-9]{64}", fingerprint)):
                raise RuntimeError("Invalid native link receipt")
        elif any(rev is not None for rev in revisions) or fingerprint is not None or result["issuedHere"] or result["authenticated"]:
            raise RuntimeError("Invalid unlinked native receipt")
        return result

    def revoke_exact(self, ready, target, required_absent):
        try:
            self.cli(ready["container"], "pair", "revoke", target)
        except RuntimeError:
            # A parent revoke may have removed its child between list and revoke.
            # Only a fresh list from the same running Orca may resolve the failure.
            if any(d["deviceId"] in required_absent for d in self.devices(ready)):
                raise
        if any(d["deviceId"] in required_absent for d in self.devices(ready)):
            raise RuntimeError("Native revoke remains unconfirmed")

    def clear_retired_bridge(self):
        directory(self.link.parent)
        try:
            self.link.lstat()
        except FileNotFoundError:
            return
        directory(self.link)
        bridge = self.link / (self.generation + ".sock")
        try:
            entry = bridge.lstat()
        except FileNotFoundError:
            return
        if not stat.S_ISSOCK(entry.st_mode) or entry.st_uid != os.getuid():
            raise RuntimeError("Retired workbench bridge identity is not confirmed")
        # A Unix socket pathname can outlive the stopped container. Drop only
        # this generation's owned bridge after its container is confirmed absent.
        bridge.unlink()

    def revoke(self):
        install_once(self.record / "retired", self.generation)
        ready_file = self.record / "ready"
        verified = self.record / "verified-empty"
        record = self.inspect()
        if record is None and (self.record / "creating").exists() and not (self.record / "created").exists():
            raise RuntimeError("Personal container creation outcome is unresolved")
        if record is not None:
            install_once(self.record / "created", record["Id"])
        if ready_file.exists():
            ready = json.loads(ready_file.read_bytes())
            if record and record["Id"] != ready["container"]:
                raise RuntimeError("Personal container identity changed")
            if not verified.exists():
                if record is None:
                    raise RuntimeError("Personal device cleanup receipt unavailable")
                if not record["State"]["Running"]:
                    work,state = self.storage_paths()
                    self.check_mounts(record, work, state, require_running=False)
                    self.docker("start", record["Id"])
                    record=self.inspect(ready["container"])
                    if record is None:
                        raise RuntimeError("Personal retirement start was not confirmed")
                    # Keep the durable retry until the native device directory is reachable.
                # The host may have restarted this exact container before the
                # registry was refreshed. Retire its own native devices only.
                current = {**ready, "runtime": self.live_runtime(record)}
                for item in self.devices(current):
                    target = canonical_uuid(item["deviceId"])
                    self.revoke_exact(current, target, {target})
                if self.devices(current):
                    raise RuntimeError("Personal device cleanup incomplete")
                install_once(verified, self.generation)
        if record is not None:
            self.stop_owned_container(record["Id"])
            if self.inspect(record["Id"]) is not None:
                self.docker("rm", record["Id"])
        if self.inspect() is not None:
            raise RuntimeError("Personal container stop unconfirmed")
        self.clear_retired_bridge()
        return {"generation": self.generation, "devices": 0, "stopped": True}

    def isolate_link(self, ready):
        if self.link_query is None:
            raise RuntimeError("Missing private isolation selection")
        record = self.inspect()
        if record is not None:
            if record["Id"] != ready["container"]:
                raise RuntimeError("Personal container identity changed")
            work,state=self.storage_paths()
            self.check_mounts(record, work, state, require_running=False)
        # Write the hold before stopping. A timeout leaves a retryable hold, not
        # a success receipt. The existing retired-generation cleanup can finish it.
        install_once(self.record / "link-isolated", self.generation)
        if record is not None and record["State"]["Running"]:
            self.docker("stop", "-t", "2", record["Id"])
        after = self.inspect()
        if after is not None and (after["Id"] != ready["container"] or after["State"]["Running"]):
            raise RuntimeError("Personal device-link isolation unconfirmed")
        self.clear_retired_bridge()
        return {"isolated": True}

    def dispatch(self):
        with self.locked():
            if self.action == "revoke":
                return self.revoke()
            if (self.record / "retired").exists():
                raise RuntimeError("Personal generation is retired")
            if self.action != "isolate-link" and (self.record / "link-isolated").exists():
                raise RuntimeError("Personal generation is held for retirement")
            if self.action == "ensure":
                return self.ensure()
            if self.binding.get("private_generation") and self.action == "pair":
                raise RuntimeError("Project pairing disabled")
            ready = private_json(self.record / "ready")
            if any(ready[k] != self.row[k] for k in ("container", "generation")):
                raise RuntimeError("Personal runtime receipt mismatch")
            if self.action in {"idle-status","idle-wake","idle-release"}:
                return self.idle_wake(ready)
            self.require_no_storage_hold()
            if self.action == "isolate-link":
                return self.isolate_link(ready)
            record = self.inspect()
            if not record or record["Id"] != ready["container"] or not record["State"]["Running"]:
                raise RuntimeError("Personal generation is unavailable")
            if self.action == "text":
                if not self.binding.get("private_generation") or not self.commit or any(
                        self.row.get(k) != self.binding[k] for k in ("actor", "space")):
                    raise RuntimeError("Text workspace binding mismatch")
                if self.row.get("runtime") != ready["runtime"] or self.live_runtime(record) != ready["runtime"]:
                    raise RuntimeError("Text workspace runtime changed")
                return json.loads(self.docker("exec", "-i", ready["container"], "node", "/manager/text-files.mjs",
                                               payload=json.dumps(self.text_request), timeout=3))
            if self.action in {"observe", "revoke-link"}:
                ready["runtime"] = self.live_runtime(record)
                devices = self.devices(ready)
                found = sorted(canonical_uuid(item["deviceId"]) for item in devices)
                if len(found) != len(set(found)):
                    raise RuntimeError("Native device list was ambiguous")
                if self.action == "revoke-link":
                    q = self.link_query
                    if q is None or ready["runtime"] != canonical_uuid(self.row["runtime"]):
                        raise RuntimeError("Invalid native revoke binding")
                    target = self.device
                    if target not in (q["invitation"], q["device"]):
                        raise RuntimeError("Unexpected native revoke target")
                    absent = {target, q["device"]} if target == q["invitation"] else {target}
                    self.revoke_exact(ready, target, absent)
                    return {"revoked": True}
                receipt = {**ready, "devices": found}
                if self.link_query is not None:
                    receipt["link"] = self.verify_link(ready)
                return receipt
            ready["runtime"] = canonical_uuid(self.row["runtime"])
            if self.action == "pair":
                self.devices(ready)
                result = self.cli(ready["container"], "pair", "--address", "wss://" + self.host, "--rotate")
                if result["_meta"]["runtimeId"] != ready["runtime"]:
                    raise RuntimeError("Personal Orca identity changed during pairing")
                return result
            devices = self.devices(ready)
            if self.action == "bound":
                return any(d["deviceId"] == self.device and d["lastSeenAt"] for d in devices)
            if self.action != "purge-offer":
                raise ValueError("Invalid personal operation")
            for device in devices:
                if not device["lastSeenAt"] and (self.device is None or device["deviceId"] == self.device):
                    self.cli(ready["container"], "pair", "revoke", canonical_uuid(device["deviceId"]))
            after = self.devices(ready)
            return {"generation": self.generation,
                    "pending": sum(not d["lastSeenAt"] and (self.device is None or d["deviceId"] == self.device)
                                   for d in after),
                    "bound": any(d["deviceId"] == self.device and d["lastSeenAt"] for d in after)}


class Handler(StreamRequestHandler):
    def handle(self):
        _, uid, _ = struct.unpack("3i", self.request.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != os.getuid():
            return
        self.request.settimeout(25)
        try:
            raw = self.rfile.readline(425985)
            if len(raw) > 425984 or not raw.endswith(b"\n"):
                return
            request = json.loads(raw)
            if request["action"] not in {"text", "ensure", "observe", "pair", "revoke", "revoke-link", "isolate-link", "bound", "purge-offer",
                                             "idle-status", "idle-wake", "idle-release"}:
                return
            payload = {"ok": True, "result": Runtime(self.server.config, request).dispatch()}
        except StorageError as error:
            category=str(error)
            startup_event("controller-refused",category=category if re.fullmatch(r"[a-z-]{1,70}",category) else "unclassified")
            payload = {"ok": False, "category": str(error)}
        except Exception as error:
            startup_event("controller-refused",category=type(error).__name__)
            payload = {"ok": False}
        try:
            self.wfile.write(json.dumps(payload).encode() + b"\n")
        except OSError:
            pass


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("root", "tools", "server"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--repositories", type=Path)
    parser.add_argument("--storage-config", type=Path)
    parser.add_argument("--idle-config", type=Path)
    parser.add_argument("--agent-clis", type=Path, help="Host directory with native agent CLIs in bin/, mounted read-only")
    parser.add_argument("--egress-network", help="Docker network for members listed in --egress-members")
    parser.add_argument("--egress-members", type=Path, help="JSON list of actor IDs allowed outbound network")
    parser.add_argument("--company-env", type=Path, help="Directory of opt-in <actor>.env company credentials")
    parser.add_argument("--container-memory")
    parser.add_argument("--container-pids", type=int)
    parser.add_argument("--artifact-version", required=True)
    parser.add_argument("--image", required=True)
    config = parser.parse_args()
    config.manager = Path(__file__).resolve().parent
    if os.getuid() == 0 or not IMAGE.fullmatch(config.image):
        parser.error("An unprivileged owning UID and an immutable local image ID are required")
    for key in ("root", "tools", "server", "manager", "repositories", "agent_clis"):
        value = getattr(config, key)
        if value is None:
            continue
        path = value.absolute()
        if path.resolve() != path or re.search(r"[:,\r\n]", str(path)):
            parser.error("Controller paths must be canonical bind paths")
        setattr(config, key, path)
    if config.egress_network is not None and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,62}", config.egress_network):
        parser.error("Invalid egress network name")
    if config.egress_network in ("host", "none", "bridge"):
        parser.error("Use a dedicated egress network with inter-container traffic disabled")
    if config.container_memory is not None and not re.fullmatch(r"[1-9][0-9]{0,5}[mg]", config.container_memory):
        parser.error("Invalid container memory limit")
    if config.container_pids is not None and not 64 <= config.container_pids <= 4096:
        parser.error("Invalid container PID limit")
    if not ARTIFACT_VERSION.fullmatch(config.artifact_version):
        parser.error("Expected the verified packaged Orcad artifact version")
    directory(config.root)
    for child in ("registry", "locks", "volumes", "links", "control", "artifact-out", "artifact-in"):
        directory(config.root / child)
    sock = config.root / "control" / "controller.sock"
    with (config.root / "control" / "instance.lock").open("ab") as singleton:
        fcntl.flock(singleton, fcntl.LOCK_EX | fcntl.LOCK_NB)
        config.storage=None
        config.storage_blocked="managed-storage-config-required"
        try:
            policy=load_policy(config.storage_config,config.root)
            if policy is not None:
                install_once(config.root/"control/workbench-storage.json",policy.contract())
                config.storage=policy
        except StorageError as error:
            config.storage_blocked=str(error)
        except (OSError,RuntimeError):
            config.storage_blocked="managed-storage-policy-receipt-unavailable"
        if sock.exists():
            if not stat.S_ISSOCK(sock.lstat().st_mode):
                parser.error("Controller socket path is occupied")
            sock.unlink()
        with ThreadingUnixStreamServer(str(sock), Handler) as service:
            service.config = config
            service.serve_forever()


if __name__ == "__main__":
    main()
