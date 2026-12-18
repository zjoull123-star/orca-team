#!/usr/bin/env python3
"""Install a private, frozen PostgreSQL recovery capsule or run its local portal."""
import argparse
from contextlib import contextmanager, ExitStack, nullcontext
from contextvars import ContextVar
import fcntl
from functools import partial
from hashlib import file_digest, sha256
from importlib.util import module_from_spec, spec_from_file_location
import json
import os
from pathlib import Path
import re
from runpy import run_path
import shutil
import signal
import socket as sockets
import stat
import subprocess
import sys
import tempfile
import time
from types import SimpleNamespace

import pg_offline_authority as offline_authority
import workbench_storage
from pg_restore_scope import (
    approved_scope, catalog_inventory, catalog_projection, check as scope_check, sealed_inventory, verify_catalog,
)

sys.dont_write_bytecode = True

PG_DIGEST = "1eff563f6c868b9b433566e9f3cf6e5c79fbd3b95bf70ec7277d376cdbfc50d7"
PG_IMAGE = "docker.io/library/postgres@sha256:" + PG_DIGEST
PG_ID = "sha256:2108dbb856c681dee6811a0bba8d92fad8a84225f447599118e8275547fb32a3"
PORTAL_IMAGE = "sha256:880109d7fe467af221018f6433e18dd571dd153c06bcedf9ff1e7e8e564b2b36"
PARENT = "37ab8e694b1d8804c9a24588f8a0cc5823f9e55da2c5eb78d870b31838100284"
OLD_SCHEMA_RELEASE = "36a9347a73eb59d852c4b7be32f4a5be3d1de9b7957113bd34de6f1ac85ea167"
FORMAT = "orca-team-pg-offline-v1"
RESTORE_MANIFEST = "config/approved-backup-manifest.json"
TEAM_RELEASE_LABEL = "org.orca-team.offline.release"
RECOVERY_LABEL = "org.orca-team.recovery-attempt"
RECOVERY_FENCE = ".managed-recovery.json"
ROLLBACK_STATE = ".managed-rollback.json"
RECOVERY = ContextVar("managed_recovery", default=None)
# The frozen run CLI accepts the v1 plan without volumeScope and opens only
# its candidate slot. Match the interface by the pinned launcher bytes.
LEGACY_V1_CLI = "212dfeb44bd130045e48169e11ce8bcdd144127b4bec8e07368192ec7d0a634e"
A28_REFERENCE_RELEASE = "3ffba1953ffa4c8c429cf98dfa44aa89bc2fc55e32cb88285566c1f42c04cb1a"
A28_REFERENCE_IMAGE = "sha256:e0e6a1d5fe54206f2b3da345eba07d1f5aff709574fcaf51877097133cd8bba4"
PG_VERSION = 170012
PORT = 55427
RUNTIME_ROLES = ("team_portal", "team_artifact_worker", "team_workbench_worker", "team_public_ai_worker")
PGDATA = "/var/lib/postgresql/data"
HEX = re.compile(r"^[a-f0-9]{64}$")
NATIVE = {
    "orcaVersion": "1.4.310",
    "serverArchiveSha256": "3c4db457d32681cdebe6f675fc7b1e1f1e85ae5b5604d817b212c9fab49fac48",
    "webBundleSha256": "cd2c0f4053179f1277d878aabec9477c80800c8246af6d88fa6c78fe462edf2e",
}

PATCHED_NATIVE = {'orcaVersion': '1.4.310', 'serverArchiveSha256': '18488907afc7d8ef655db05a0258ace2aa31f0682020c8e516804b09a923de5a', 'webBundleSha256': '595351731c17c589045b19cd18eedc08508c6826810aa705521edd6500f87e3d'}
PATCHED_LOCK = {'kind': 'team-optional-source-patch', 'name': 'orca-team-device-link-v1.4.310-21a0efea', 'nativePatchSha256': '1cff7e592c44b13e6d96c5871c2efc17cccd63379ff3572ac73fc66094fc480f', 'reviewedSha256': '21a0efea22d22cfb7f200ef1235f51afe6d818afb7e10c1dc936a5dc2aa11b1c', 'teamPatchSha256': '4d05540132c8ad86ce31112438aca6e425cd6b662ebc08a5dfcdde1c03f7df8c'}

AUTHORITY = """
SELECT encode(sha256(convert_to(jsonb_build_array(
  (SELECT jsonb_agg(u ORDER BY u.org,u.actor) FROM team.org_users u),
  (SELECT jsonb_agg(a ORDER BY a.org,a.actor) FROM team.portal_accounts a),
  (SELECT jsonb_agg(m ORDER BY m.org,m.space,m.actor) FROM team.memberships m),
  (SELECT jsonb_agg(r ORDER BY r.org,r.generation) FROM team.runtimes r),
  (SELECT jsonb_agg(d ORDER BY d.org,d.generation,d.device) FROM team.devices d),
  (SELECT jsonb_agg(v.id ORDER BY v.id) FROM team.artifact_versions v WHERE v.revoked IS NOT NULL)
)::text,'UTF8')),'hex')
"""
STOPPED_WORKBENCHES = """
SELECT NOT EXISTS (SELECT FROM team.runtimes WHERE state<>'retired')
  AND NOT EXISTS (SELECT FROM team.devices)
  AND NOT EXISTS (SELECT FROM team.workbench_offers)
  AND NOT EXISTS (SELECT FROM team.cleanup_jobs WHERE completed_at IS NULL)
  AND NOT EXISTS (SELECT FROM pg_prepared_xacts WHERE database=current_database())
"""
FENCE = STOPPED_WORKBENCHES + " AND NOT EXISTS (SELECT FROM team.sessions)"
CAPABILITIES = {
    "format": FORMAT, "parent": PARENT, "platform": "linux/arm64",
    "postgres": {"reference": PG_IMAGE, "id": PG_ID, "versionNumber": PG_VERSION},
    "portalImage": PORTAL_IMAGE, "components": ["portal", "project-tasks", "artifacts", "discussions", "existing-public-ai-runs"],
}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def canonical(value):
    return (json.dumps(value, sort_keys=True, separators=(",", ":")) + "\n").encode()


def pin(value):
    require(HEX.fullmatch(value), "expected a 64-character SHA-256 pin")
    return value


def path(value):
    result = Path(os.path.abspath(value))
    require(result.resolve() == result and not re.search(r"[,\n\r]", str(result)), "unsafe local path")
    return result


def directory(root):
    st = root.lstat()
    require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and
            stat.S_IMODE(st.st_mode) == 0o700, "expected a private owner-only directory")


def JSON_file(filename):
    metadata = filename.lstat()
    require(stat.S_ISREG(metadata.st_mode), "expected a regular metadata file")
    return json.loads(filename.read_text())


def payload_files(root):
    def walk_error(error):
        raise error

    result = {}
    for base, dirs, files in os.walk(root, followlinks=False, onerror=walk_error):
        for name in dirs + files:
            node = Path(base) / name
            key = node.relative_to(root).as_posix()
            meta = node.lstat()
            require(stat.S_ISDIR(meta.st_mode) or stat.S_ISREG(meta.st_mode),
                    "release contains a linked or special entry")
            if key != "SHA256.json":
                result[key] = [stat.S_IMODE(meta.st_mode),
                               digest(node) if stat.S_ISREG(meta.st_mode) else None]
    return result


def payload_contract(root):
    contract = {**CAPABILITIES, "files": payload_files(root)}
    if (root/"orca").is_dir():
        lock = root/"share/upstream-lock.json"
        patch = JSON_file(lock).get("team_optional_patch") if lock.is_file() else None
        require(patch is None or patch == PATCHED_LOCK, "unrecognized Team optional patch")
        native = PATCHED_NATIVE if patch is not None else NATIVE
        contract.update(native=native, components=[*CAPABILITIES["components"], "project-workbench"])
    return contract


def validate_payload(root, expected):
    manifest = root / "SHA256.json"
    contents = JSON_file(manifest)
    require(digest(manifest) == pin(expected), "release manifest digest mismatch")
    require(contents == payload_contract(root), "release files or dependency contract mismatch")


@contextmanager
def docker_env(control):
    config = control / "docker-config"
    config.mkdir(mode=0o700)
    yield {"HOME": str(control), "DOCKER_CONFIG": str(config), "PATH": "/usr/bin:/bin",
           "LANG": "C.UTF-8", "PYTHONDONTWRITEBYTECODE": "1"}


class DockerClient:
    def __init__(self, env):
        self.env = env
        self.containers = []

    def call(self, *args, input=None, check=True, timeout=35):
        return subprocess.run(["/usr/bin/docker", "--host", "unix:///var/run/docker.sock", *args],
                              env=self.env, input=input, text=True, capture_output=True, check=check, timeout=timeout)

    def image(self, reference, identity):
        seen = self.call("image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}", reference,
                         check=False)
        require(seen.returncode == 0 and seen.stdout.strip() == identity + " linux/arm64",
                "missing or mismatched local image")

    def start(self, label, image, mounts, arguments, *, entrypoint=None, memory="768m"):
        command = ["run", "-d", "--rm", "--init", "--pull=never", "--network=none", "--read-only",
                   "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=192", "--cpus=2",
                   "--memory", memory, "--tmpfs", "/tmp:rw,exec,nosuid,nodev,size=256m,mode=1777",
                   "--user", f"{os.getuid()}:{os.getgid()}", "--label", f"orca-team.pg-offline={label}"]
        if entrypoint:
            command.extend(["--entrypoint", entrypoint])
        for source, destination, writable in mounts:
            mode = "" if writable else ",readonly"
            command.extend(["--mount", f"type=bind,source={path(source)},destination={destination}{mode}"])
        cid = self.call(*command, image, *arguments).stdout.strip()
        require(HEX.fullmatch(cid), "unrecognized new container identifier")
        self.containers.append(cid)
        return cid

    def stop(self):
        failed = []
        for cid in reversed(self.containers):
            try:
                result = self.call("stop", "--signal", "SIGINT", "--time", "15", cid, check=False)
                if result.returncode != 0 and "No such container" not in result.stderr:
                    failed.append(cid)
            except subprocess.TimeoutExpired:
                failed.append(cid)
        self.containers = failed
        require(not failed, "an owned container did not stop")

    def postgres(self, volume, socket, control, label, database, *, image, maintenance, native=False,
                 maintenance_portal=False, offline_public_ai=False):
        hba = control / "pg_hba.conf"
        roles = "team_portal,team_artifact_worker"
        if native:
            roles += ",team_workbench_worker"
        if offline_public_ai and not maintenance:
            roles += ",team_public_ai_worker"
        entries = (f"local all postgres trust\nlocal {database} team_receipt_operator trust\n" if maintenance
                   else f"local {database} {roles} trust\n")
        if maintenance and maintenance_portal:
            entries += f"local {database} team_portal trust\n"
        hba.write_text(entries + "local all all reject\n")
        passwd = control / "passwd"
        passwd.write_text(f"root:x:0:0:root:/root:/bin/false\norcapg:x:{os.getuid()}:{os.getgid()}:Orca:/tmp:/bin/false\n")
        cid = self.start(label, image, [(volume/"pgdata",PGDATA,True),(socket,"/pg",True),
                                         (hba,"/pg_hba.conf",False),(passwd,"/etc/passwd",False)],
                         ["-D",PGDATA,"-c","listen_addresses=","-c","unix_socket_directories=/pg",
                          "-c","unix_socket_permissions=0700","-c","hba_file=/pg_hba.conf","-p",str(PORT)],
                         entrypoint="/usr/lib/postgresql/17/bin/postgres")
        for _ in range(100):
            if (socket/f".s.PGSQL.{PORT}").is_socket() and self.call(
                "exec",cid,"pg_isready","-q","-h","/pg","-p",str(PORT),"-U",
                "postgres" if maintenance else "team_portal",check=False).returncode == 0:
                return cid
            require(self.call("inspect", "--type", "container", cid, check=False).returncode == 0,
                    "private PostgreSQL stopped before readiness")
            time.sleep(.12)
        raise ValueError("private PostgreSQL did not become ready")

    def sql(self, cid, database, statement, *, role="postgres"):
        result = self.call("exec", "-i", cid, "psql", "-XqAt", "-v", "ON_ERROR_STOP=1",
                           "-h", "/pg", "-p", str(PORT), "-U", role, "-d", database, input=statement)
        return result.stdout.strip()


class ManagedDocker:
    def call(self, *args, **options):
        attempt = RECOVERY.get()
        if attempt is None or args[:2] != ("run", "-d"):
            return super().call(*args, **options)
        attempt.engine = self
        try:
            reply = super().call(*args[:2], "--label", f"{RECOVERY_LABEL}={attempt.identity}", *args[2:], **options)
            if reply.returncode or not HEX.fullmatch(reply.stdout.strip()):
                attempt.unconfirmed_create = True
            return reply
        except BaseException:
            # The engine can still complete a create after the client has timed out.
            attempt.unconfirmed_create = True
            raise

    def stop(self):
        if RECOVERY.get() is None:
            return super().stop()
        try:
            super().stop()
        except (OSError, ValueError, subprocess.SubprocessError):
            # The final ownership-filtered sweep verifies any remaining resources.
            return


class Docker(ManagedDocker, DockerClient):
    pass


class RecoveryAttempt:
    def __init__(self, current, target):
        self.identity = os.urandom(16).hex()
        self.target = target
        self.fence = current/RECOVERY_FENCE
        self.fence_identity = None
        self.work = Path(tempfile.mkdtemp(prefix="orca-recovery-"))
        self.engine = None
        self.unconfirmed_create = False
        self.unconfirmed_processes = []

    def child_directory(self, *, prefix):
        return nullcontext(tempfile.mkdtemp(prefix=prefix, dir=self.work))

    def record(self, failure=None, remaining=(), reason=None):
        return {"attempt": self.identity, "diagnostics": str(self.work), "target": str(self.target),
                "state": "cleanup-unconfirmed" if reason else "active", "remainingContainers": list(remaining),
                "unconfirmedCreate":self.unconfirmed_create, "unconfirmedProcesses":self.unconfirmed_processes,
                "failureType": type(failure).__name__ if failure is not None else None, "cleanupReason": reason}

    def owned_containers(self):
        reply = self.engine.call("ps", "--all", "--no-trunc", "--filter", f"label={RECOVERY_LABEL}={self.identity}",
                                 "--format", "{{.ID}}", check=False, timeout=8)
        ids = reply.stdout.splitlines()
        require(reply.returncode == 0 and all(HEX.fullmatch(cid) for cid in ids),
                "cannot determine owned recovery containers")
        return ids

    def verify_fence(self):
        metadata = self.fence.lstat()
        require((metadata.st_dev, metadata.st_ino) == self.fence_identity,
                "recovery fence changed outside this attempt")

    def finish(self, failure):
        remaining = []
        try:
            if self.engine is not None:
                remaining = self.owned_containers()
                for cid in remaining:
                    self.engine.call("stop", "--signal", "SIGINT", "--time", "15", cid, check=False, timeout=22)
                remaining = self.owned_containers()
            require(not remaining and not self.unconfirmed_create and not self.unconfirmed_processes,
                    "recovery resource exit is not confirmed")
            self.verify_fence()
            shutil.rmtree(self.work)
            self.fence.unlink()
            return
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            detail = self.record(failure, remaining, str(error) if isinstance(error, ValueError) else type(error).__name__)
        # The sentinel was installed before launch. If persistence fails it still
        # blocks reuse, and the original active record names this private directory.
        try:
            self.verify_fence()
            with tempfile.NamedTemporaryFile(dir=self.fence.parent, prefix=".recovery-record-", delete=False) as stage:
                try:
                    stage.write(canonical(detail))
                    stage.flush()
                    os.replace(stage.name, self.fence)
                finally:
                    Path(stage.name).unlink(missing_ok=True)
        except (OSError, ValueError):
            print(f"PG recovery: could not update the recovery record; diagnostics: {self.work}", file=sys.stderr)
        notice = f"recovery cleanup unconfirmed; operator record: {self.fence}"
        if failure is None:
            raise ValueError(notice)
        print(f"PG recovery: {notice}", file=sys.stderr)


@contextmanager
def recovery_attempt(current, target):
    attempt = RecoveryAttempt(current, target)
    try:
        with attempt.fence.open("xb") as marker:
            metadata = os.fstat(marker.fileno())
            attempt.fence_identity = (metadata.st_dev, metadata.st_ino)
            marker.write(canonical(attempt.record()))
            marker.flush()
            os.fsync(marker.fileno())
    except BaseException:
        shutil.rmtree(attempt.work)
        raise
    token = RECOVERY.set(attempt)
    failure = None
    try:
        yield attempt
    except BaseException as error:
        failure = error
        raise
    finally:
        try:
            attempt.finish(failure)
        except BaseException:
            if failure is None:
                raise
            print(f"PG recovery: cleanup interrupted; operator record: {attempt.fence}", file=sys.stderr)
        finally:
            RECOVERY.reset(token)


def control_directory(*, prefix):
    attempt = RECOVERY.get()
    return attempt.child_directory(prefix=prefix) if attempt else tempfile.TemporaryDirectory(prefix=prefix)


def stop_local_process(proc, name, grace):
    attempt = RECOVERY.get()
    if proc.poll() is not None:
        return
    try:
        proc.terminate()
        try:
            proc.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait(timeout=5)
            if name == "public-worker":
                raise ValueError("offline public worker did not stop cleanly") from None
    except (OSError, ValueError, subprocess.SubprocessError):
        if attempt is None:
            raise
        attempt.unconfirmed_processes.append(name)


def local_images(docker, release, packaged_team):
    if packaged_team is None:
        docker.image(PG_IMAGE, PG_ID)
        docker.image(PORTAL_IMAGE, PORTAL_IMAGE)
        return PG_IMAGE, PORTAL_IMAGE

    require(re.fullmatch(r"sha256:[a-f0-9]{64}", packaged_team), "team image must be an immutable image ID")
    docker.image(PG_ID, PG_ID)
    docker.image(packaged_team, packaged_team)
    label = '{{index .Config.Labels "' + TEAM_RELEASE_LABEL + '"}}'
    seen = docker.call("image", "inspect", "--format", label, packaged_team)
    require(seen.stdout.strip() == release, "team image and release manifest differ")
    return PG_ID, packaged_team


def tls_files(certificate, key, destination, *, native):
    for source, filename in ((certificate,"tls-cert.pem"), (key,"tls-key.pem")):
        metadata = source.lstat()
        require(stat.S_ISREG(metadata.st_mode), "TLS inputs must be regular files")
        if filename == "tls-key.pem":
            require(metadata.st_uid == os.getuid() and metadata.st_mode & 0o077 == 0,
                    "TLS key must be private and owner-controlled")
        shutil.copyfile(source, destination / filename)
        (destination/filename).chmod(0o600)
    env = {"PATH":"/usr/bin:/bin","HOME":str(destination),"OPENSSL_CONF":"/etc/ssl/openssl.cnf"}
    cert = subprocess.check_output(["openssl","x509","-pubkey","-noout","-in",destination/"tls-cert.pem"], env=env, text=True)
    pub = subprocess.check_output(["openssl","pkey","-pubout","-passin","pass:","-in",destination/"tls-key.pem"], env=env, text=True)
    require(cert == pub, "TLS certificate and key do not match")
    subprocess.run(["openssl","x509","-checkend","0","-noout","-in",destination/"tls-cert.pem"],
                   env=env, stdout=subprocess.DEVNULL, check=True)


    if native:
        names = subprocess.check_output(
            ["openssl", "x509", "-noout", "-ext", "subjectAltName", "-in", destination/"tls-cert.pem"],
            env=env, text=True, stderr=subprocess.DEVNULL)
        require(re.search(r"(?:^|[,\s])DNS:\*\.team\.test(?=,|\s|$)", names, re.IGNORECASE),
                "native HTTPS certificate must cover portal and workbench hosts")


@contextmanager
def fenced_receipt_logins(docker, cid, database):
    listed_roles = ",".join(f"'{role}'" for role in RUNTIME_ROLES)
    enabled_roles = docker.sql(cid, database, "SELECT rolname FROM pg_roles WHERE rolcanlogin AND "
                               f"rolname IN ({listed_roles})").splitlines()

    def set_logins(status):
        if enabled_roles:
            require(set(enabled_roles) <= set(RUNTIME_ROLES), "unexpected maintenance role")
            alter = " ".join(f"ALTER ROLE {role} {status};" for role in enabled_roles)
            docker.sql(cid, database, f"BEGIN; {alter} COMMIT;")

    # The private maintenance socket admits only the dedicated operator and
    # administrator. Restore the original role flags on all normal exits.
    set_logins("NOLOGIN")
    try:
        yield
    finally:
        set_logins("LOGIN")


def reconcile_receipts(docker, cid, database, plan, sealed):
    count = len(sealed)
    counts = docker.sql(cid, database,
                        "SELECT count(*) || '|' || count(*) FILTER (WHERE proof_cleaned) FROM team.artifact_imports")
    require(counts == f"{count}|{count}", "backup receipt inventory differs or contains unsettled imports")
    payload = canonical(plan).decode().strip().replace("'", "''")
    argument = f"team.rebind_restored_imports('{payload}'::jsonb)"
    current = docker.sql(cid, database, "SELECT to_regprocedure('team.capture_receipt_inventory()') IS NOT NULL")
    if current != "t":
        # The physical backup used in 489 still has the 455 receipt SQL.
        if count:
            result = docker.sql(cid, database, f"SELECT rebound,replayed FROM {argument}")
            require(result == f"{count}|0", "not all sealed import receipts reconciled")
        return "legacy-455"
    with fenced_receipt_logins(docker, cid, database):
        inventory = json.loads(docker.sql(cid, database, "SELECT team.capture_receipt_inventory()",
                                         role="team_receipt_operator"))
        qualified = [dict(row, disposition="eligible") for row in sealed]
        require(inventory == qualified, "database receipt eligibility differs from the sealed inventory")
        result = docker.sql(cid, database, f"SELECT disposition FROM {argument}", role="team_receipt_operator")
        require(result.splitlines() == ["rebound"] * count, "not all sealed import receipts reconciled")
    return "scoped-maintenance"


def restore(bundle, args):
    import cold_volume as cold

    approval_plan, pair, volume_scope = approved_source(args)
    scope_check((args.release_sha256, args.team_image) == (pair["releaseSha256"], pair["teamImage"]),
                "The restore program or image differs from the approved pair")
    validate_payload(bundle, args.release_sha256)
    target, backup = path(args.target), path(args.backup)
    directory(target.parent)
    if target.exists():
        directory(target)
        require(not any(target.iterdir()), "restore target must be empty; existing data preserved")
    for origin in (backup, bundle):
        require(not (origin.is_relative_to(target) or target.is_relative_to(origin)),
                "restore target must be separate from backup and payload")
    expected = pin(args.backup_sha256)
    authority = pin(args.authority_sha256)
    info, manifest_bytes = checked_backup_manifest(backup/"manifest.json", expected)
    require_recovery_source(approval_plan, pair, info)
    inventory = sealed_inventory(info, database=args.database, organization=args.organization, scope=volume_scope)
    detached = offline_authority.checked_record(sys.modules[__name__], approval_plan, pair,
                                               getattr(args, "authority_record", None), scope=volume_scope,
                                               manifest=info)
    scope = info.get("scope")
    require(isinstance(scope, dict) and set(scope) == {"parent","postgres","case"}
            and scope["parent"] in {PARENT,OLD_SCHEMA_RELEASE} and scope["postgres"] == PG_DIGEST
            and isinstance(scope["case"],str) and HEX.fullmatch(scope["case"]), "incompatible backup scope")
    require(info.get("authority") == authority, "snapshot current authority differs")
    require(re.fullmatch(r"[0-9]{1,20}",info.get("cluster","")) and isinstance(info.get("receipts"),list)
            and info.get("skipped") == [], "complete offline receipt lineage is required")
    source = backup / "volumes"
    files = info["files"]
    workbench_storage.cold_ready(source,files)

    native = (bundle/"orca").is_dir()
    if native:
        directory(source/"workspace/state/project-repositories")
    with tempfile.TemporaryDirectory(prefix=".orca-pg-restore.",dir=target.parent) as temporary:
        scratch = Path(temporary)
        stage = scratch/"installed"
        stage.mkdir(mode=0o700)
        tls = stage/"config"
        tls.mkdir(mode=0o700)
        tls_files(path(args.tls_cert), path(args.tls_key), tls, native=native)
        shutil.copytree(bundle,stage/"runtime")
        validate_payload(stage/"runtime",args.release_sha256)
        volume = stage/"volumes"
        backup_read = cold.copy_and_check(source,volume,files)
        if detached is not None:
            with workbench_storage.open_storage(volume,is_directory=True) as volume_fd:
                workbench_storage.restored_storage_layout(volume_fd,files)
            with (stage/RESTORE_MANIFEST).open("xb") as approved_manifest:
                approved_manifest.write(manifest_bytes)
        require((volume/"pgdata/PG_VERSION").read_text().strip()=="17", "PostgreSQL major version mismatch")
        record = cold.restore_record(volume,"volumes",info,expected)
        proof = volume/cold.RESTORE_RECORD
        proof.write_bytes(canonical(record))
        proof.chmod(0o600)
        proof_hash = digest(proof)
        plan = cold.verify_record(volume, record, info, expected, proof_hash)
        with tempfile.TemporaryDirectory(prefix="orca-pg-ctl.") as private_name:
            private = Path(private_name)
            socket = private/"socket"
            socket.mkdir(mode=0o700)
            with docker_env(private) as env:
                docker = Docker(env)
                pg_image, _ = local_images(docker, args.release_sha256, args.team_image)
                require(docker.call("run","--rm","--pull=never","--network=none","--read-only",
                                    "--user",f"{os.getuid()}:{os.getgid()}","--mount",
                                    f"type=bind,source={volume/'pgdata'},destination={PGDATA},readonly",
                                    "--entrypoint","pg_controldata",pg_image,PGDATA).stdout.find("shut down\n")>=0,
                        "PostgreSQL backup must have been shut down")
                try:
                    label = sha256(os.fsencode(stage)).hexdigest()
                    cid = docker.postgres(volume, socket, private, label, args.database, image=pg_image, maintenance=True)
                    version = docker.sql(cid,args.database,
                                         "SELECT current_setting('server_version_num')||'|'||system_identifier FROM pg_control_system()")
                    require(version==f"{PG_VERSION}|{info['cluster']}", "PostgreSQL version or cluster identity mismatch")
                    verify_catalog(docker, cid, args.database, args.organization, volume_scope, inventory)
                    require(docker.sql(cid,args.database,AUTHORITY)==authority,"restored authority snapshot differs")
                    require(docker.sql(cid,args.database,FENCE)=="t",
                            "backup contains active sessions, workbench grants, pending retirement or prepared transactions")
                    receipt_profile = reconcile_receipts(docker, cid, args.database, plan, info["receipts"])
                    cold.verify_record(volume, cold.restore_record(volume, "volumes", info, expected),
                                       info, expected, proof_hash)
                finally:
                    docker.stop()
        metadata = {"format":FORMAT,"releaseSha256":args.release_sha256,"backupSha256":expected,
                    "authoritySha256":authority,"database":args.database,"organization":args.organization,
                    "volumeScopeSha256":sha256(canonical(volume_scope)).hexdigest()}
        if args.team_image is not None:
            metadata["teamImage"] = args.team_image
        if detached is not None:
            metadata["authorityMode"] = "offline-record"
            if workbench_storage.ANCHOR in files:
                metadata["managedWorkbenchStorage"] = True
        (stage/"restore.json").write_bytes(canonical(metadata))
        # rename never replaces a non-empty directory. Redo the explicit check after all staging work.
        require(not target.is_symlink() and (not target.exists() or not any(target.iterdir())),
                "restore target changed; existing data preserved")
        stage.rename(target)
    print(json.dumps({"restored":True,"receiptRebindings":len(info["receipts"]),"receiptProfile":receipt_profile,
                      "postgresVersion":PG_VERSION,"backupSha256":expected,"backupRead":backup_read,
                      **({"authorityMode":"offline-record","authorityCheckedBeforeOpen":True}
                         if detached is not None else {}),
                      "approvedVolumeScope":{"mode":volume_scope["mode"],"projects":len(volume_scope["inventoryProjects"])}}))


def native_controller_options(installed, bundle, *, legacy):
    if legacy:
        require(digest(bundle/"SHA256.json") == A28_REFERENCE_RELEASE and image_lock_marker(bundle),
                "unsupported native controller for the pinned rollback release")
        require(not os.path.lexists(installed/"config/workbench-storage.json"),
                "the old controller cannot enforce a managed storage configuration")
        return []
    versions = JSON_file(bundle/"share/upstream-lock.json")["team_managed_workbench_idle"]["artifactIdentity"]
    marker = bundle/"orca/orcad/.version"
    manifest = JSON_file(bundle/"SHA256.json")
    artifact = versions["orcadFullVersion"]
    require(re.fullmatch(r"0\.1\.0\+[a-f0-9]{12}",artifact) and digest(marker)==manifest["files"]["orca/orcad/.version"][1]
            and marker.read_text()==artifact+"\n" and versions["applicationVersion"]=="1.4.310",
            "Installed Orcad artifact marker differs from its packaged identity")
    storage = installed/"config/workbench-storage.json"
    return ["--idle-config", installed/"config/workbench-idle.json", "--artifact-version", artifact,
            *(["--storage-config",storage] if os.path.lexists(storage) else [])]


def image_lock_marker(bundle):
    entry = bundle/"orca/orcad/.version"
    files = JSON_file(bundle/"SHA256.json")["files"]
    return digest(entry) == files["orca/orcad/.version"][1] and entry.read_text() == "0.1.0+920c1c35a671\n"


@contextmanager
def native_controller(installed, bundle, env, image, *, legacy=False):
    options = native_controller_options(installed, bundle, legacy=legacy)
    state = installed/"volumes/workspace/state"
    root = state/"native"
    repositories = state/"project-repositories"
    root.mkdir(mode=0o700, exist_ok=True)
    directory(root)
    directory(repositories)
    sock = root/"control/controller.sock"
    require(len(os.fsencode(sock)) <= 107, "native control socket path is too long")
    try:
        previous_socket = sock.lstat()
    except FileNotFoundError:
        previous_socket = None
    proc = subprocess.Popen(
        [sys.executable, "-B", bundle/"services/runtime-manager/personal-local.py",
         "--root", root, "--tools", bundle/"node", "--server", bundle/"orca",
         "--repositories", repositories, "--image", image, *options],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            require(proc.poll() is None, "native controller exited before readiness")
            if sock.is_socket():
                # Probe the live service rather than trust a stale socket after restart.
                with sockets.socket(sockets.AF_UNIX) as attempt:
                    try:
                        attempt.settimeout(.2)
                        attempt.connect(str(sock))
                        break
                    except (ConnectionRefusedError, FileNotFoundError):
                        pass
            time.sleep(.1)
        else:
            raise ValueError("native controller readiness timed out")
        yield root, proc
    finally:
        stop_local_process(proc, "native-controller", 5)
        if proc.poll() is not None:
            try:
                metadata = sock.lstat()
                unchanged = previous_socket and (metadata.st_dev, metadata.st_ino) == \
                    (previous_socket.st_dev, previous_socket.st_ino)
                if not unchanged and stat.S_ISSOCK(metadata.st_mode) and metadata.st_uid == os.getuid():
                    sock.unlink(missing_ok=True)
            except FileNotFoundError:
                pass
            except OSError:
                attempt = RECOVERY.get()
                if attempt is None:
                    raise
                attempt.unconfirmed_processes.append("native-controller-socket")


def offline_public_spec(bundle):
    return JSON_file(bundle/"services/runtime-manager/offline-public-mode.json")


def offline_pi_bytes(filename):
    fixture = path(filename)
    require(fixture.is_file() and fixture.stat().st_size <= 16384, "invalid offline Pi substitute")
    data = fixture.read_bytes()
    require(sha256(data).hexdigest() == offline_public_spec(Path(__file__).resolve().parents[1])["fixtureSha256"],
            "offline Pi substitute pin mismatch")
    return data


def offline_public_dependencies(bundle, filename, docker):
    spec = offline_public_spec(bundle)
    native = (bundle/"orca/bin/orca-ide").is_file()
    fixture = None
    fixture_status = "not-provided"
    if filename is not None:
        try:
            fixture = offline_pi_bytes(filename)
            fixture_status = "verified"
        except (ValueError, OSError):
            fixture_status = "invalid-or-missing"
    try:
        result = docker.call("image", "inspect", "--format", "{{.Id}} {{.Os}}/{{.Architecture}}",
                             spec["image"], check=False, timeout=4)
        image_status = ("verified" if result.stdout.strip() == spec["image"] + " " + spec["platform"]
                        else "mismatched") if result.returncode == 0 else "unavailable"
    except (OSError, subprocess.SubprocessError):
        image_status = "unavailable"
    ready = native and fixture_status == image_status == "verified"
    return (fixture if ready else None), {
        "mode": "offline-pi-synthetic", "externalModel": False, "defaultEnabled": False,
        "state": "ready" if ready else "unavailable",
        "runtimeImage": {"id": spec["image"], "platform": spec["platform"], "status": image_status},
        "substitute": {"sha256": spec["fixtureSha256"], "protocolVersion": spec["fixtureProtocolVersion"],
                       "status": fixture_status},
        "nativeOrca": {"version": spec["orcaVersion"], "status": "present" if native else "missing"},
    }


@contextmanager
def offline_public_worker(bundle, control, env, socket, database, label, fixture, real_configuration, team_image):
    extra = {}
    if fixture is not None:
        provider = control/"offline-pi"
        provider.write_bytes(fixture)
        provider.chmod(0o555)
        extra["fixture"] = str(provider)
    else:
        extra.update(realConfiguration=real_configuration, runtimeImage=team_image)
    settings = control/"public-worker.json"
    settings.write_bytes(canonical({"database": database, "dbPort": PORT, "socketDirectory": str(socket),
                                    "server": str(bundle/"orca"), "namespace": label, **extra}))
    ready_dir = control/"public-ready"
    ready_dir.mkdir(mode=0o700)
    ready = ready_dir/"worker"
    proc = subprocess.Popen([bundle/"node/bin/node", bundle/"services/access-gateway/offline-public-worker.mjs",
                             settings, ready], env=env, stdout=subprocess.DEVNULL)
    try:
        for _ in range(420 if real_configuration is not None else 100):
            require(proc.poll() is None, "offline public worker stopped before readiness")
            if ready.is_file():
                break
            time.sleep(.1)
        else:
            raise ValueError("offline public worker readiness timed out")
        yield proc
    finally:
        ready.unlink(missing_ok=True)
        stop_local_process(proc, "public-worker", 35)


def start_optional_public_worker(stack, bundle, control, env, socket, database, label, fixture, mode,
                                 real_configuration, team_image):
    if fixture is None and real_configuration is None:
        return None, mode
    try:
        process = stack.enter_context(offline_public_worker(bundle, control, env, socket, database, label,
                                                          fixture, real_configuration, team_image))
    except (ValueError, OSError, subprocess.SubprocessError):
        return None, {**mode, "state": "unavailable", "reason": "worker-not-ready"}
    return process, {**mode, "state": "active"}


@contextmanager
def code_broker(installed, bundle, control):
    state = installed/"volumes/workspace/state"
    directory(state/"project-repositories")
    endpoint, scratch = control/"project-git", control/"git-previews"
    for root in (endpoint, scratch):
        root.mkdir(mode=0o700)
    sock = endpoint/"git.sock"
    require(len(os.fsencode(sock)) <= 107, "Git broker socket path is too long")
    proc = subprocess.Popen([sys.executable, "-IB", bundle/"services/runtime-manager/project-git.py",
                             "--root", state/"project-remotes", "--catalog", state/"project-repositories",
                             "--control", endpoint, "--scratch", scratch],
                            env={"PATH": "/usr/bin:/bin", "HOME": str(scratch), "LC_ALL": "C.UTF-8"},
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(100):
            require(proc.poll() is None, "managed Git broker stopped")
            if sock.is_socket() and stat.S_IMODE(sock.lstat().st_mode)==0o600:
                break
            time.sleep(.05)
        else:
            raise ValueError("managed Git broker unavailable")
        yield proc
    finally:
        stop_local_process(proc, "project-git", 5)


def member_engine():
    # Only the dedicated, owner-only local inference directory. Never pass
    # the host HOME or a model login to a project workbench.
    root = path(f"/run/user/{os.getuid()}/orca-team-35b")
    directory(root)
    engine = root/"inference.sock"
    require(set(root.iterdir()) == {engine}, "expected a dedicated local Qwen directory")
    info = engine.lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == os.getuid() and not info.st_mode & 0o077,
            "expected a private local Qwen socket")
    return root


def run(bundle, args, authority=None, *, approved_backup=None):
    installed = path(args.target)
    directory(installed)
    ready = JSON_file(installed/"restore.json")
    require(bundle==installed/"runtime" and ready["format"]==FORMAT and ready["releaseSha256"]==args.release_sha256,
            "run requires the verified product in this restored installation")
    native = (bundle/"orca").is_dir()
    fixture_path = getattr(args, "offline_public_pi", None)
    provider_path = getattr(args, "public_provider", None)
    provider_pin = getattr(args, "public_provider_sha256", None)
    require((provider_path is None) == (provider_pin is None) and not (provider_path and fixture_path),
            "choose one public provider mode and supply its configuration digest")
    account_recovery = getattr(args, "account_recovery", False) is True
    project_git = getattr(args, "project_git", False) is True
    require(not project_git or native, "managed Git requires native project workbenches")
    member_qwen = getattr(args, "member_qwen", False)
    require(type(member_qwen) is bool and (not member_qwen or native), "private draft editing requires native workbenches")
    authority_deadline = getattr(args, "authority_deadline", None)

    def check_authority_window():
        require(authority_deadline is None or time.time() < authority_deadline,
                "Offline authority has expired. Keep the portal closed and obtain a new approved record.")

    with runtime_lease(installed):
        check_authority_window()
        if native and (bundle/'bin/project_source.py').is_file():
            from project_source import check_legacy
            check_legacy(installed/'volumes/workspace')
        if approved_backup is not None:
            manifest, _ = checked_backup_manifest(installed/RESTORE_MANIFEST, approved_backup)
            workbench_storage.verify_restored_mounts(installed,manifest["files"])
        if authority is not None:
            require(read_authority(installed, ready["database"])[:2] == authority, AUTHORITY_REFUSAL)
        label = sha256(os.fsencode(installed)).hexdigest()
        with control_directory(prefix="orca-pg-ctl.") as private_name:
            control = Path(private_name)
            socket = control/"socket"
            socket.mkdir(mode=0o700)
            https_socket = control/"https"
            https_socket.mkdir(mode=0o700)
            with docker_env(control) as env:
                docker = Docker(env)
                fixture = None
                public_mode = {"mode": "offline-pi-synthetic", "state": "disabled"}
                if fixture_path is not None:
                    fixture, public_mode = offline_public_dependencies(bundle, fixture_path, docker)
                packaged_team = ready.get("teamImage")
                pg_image, portal_image = local_images(docker, args.release_sha256, packaged_team)
                real_configuration = None
                if provider_path is not None:
                    import pg_public_provider as public_provider
                    public_mode = {"mode":"real-openai-via-native-pi", "state":"unavailable",
                                   "defaultEnabled":False, "reason":"configuration-unavailable"}
                    try:
                        proposed = public_provider.load(provider_path, provider_pin, installed)
                        require(native and proposed["organization"] == ready["organization"] and
                                public_provider.matches(installed, ready["database"], proposed),
                                "provider configuration does not match the enabled project identities")
                        if proposed.get("kind") == "local-qwen":
                            member_engine()
                        real_configuration = proposed
                        public_mode = {"mode":proposed.get("kind","real-openai-via-native-pi"), "state":"ready", "defaultEnabled":False,
                                       "configuredProjects":len(proposed["projects"])}
                    except (OSError, ValueError, KeyError, AttributeError, TypeError, subprocess.SubprocessError):
                        pass
                stopping = False

                def request_stop(_signal, _frame):
                    nonlocal stopping
                    stopping = True

                signal.signal(signal.SIGTERM,request_stop)
                signal.signal(signal.SIGINT,request_stop)
                manager = native_controller(installed, bundle, env, portal_image) if native else nullcontext((None, None))
                repository = code_broker(installed, bundle, control) if project_git else nullcontext(None)
                with manager as (native_root, controller), repository as broker:
                    public_worker = ExitStack()
                    public_process = None
                    gateway = None
                    try:
                        docker.postgres(installed/"volumes", socket, control, label, ready["database"],
                                        image=pg_image, maintenance=False, native=native,
                                        offline_public_ai=fixture is not None or real_configuration is not None)
                        public_process, public_mode = start_optional_public_worker(public_worker, bundle, control, env,
                            socket, ready["database"], label, fixture, public_mode, real_configuration, portal_image)
                        (control/"gateway.json").write_bytes(canonical({"database": ready["database"],
                            "organization": ready["organization"], "native": native,
                            "memberQwen": member_qwen, "accountRecovery": account_recovery, "projectGit": project_git,
                            "offlinePublicAI": public_process is not None and fixture is not None,
                            "localPublicQwen": public_process is not None and public_mode.get("mode") == "local-qwen",
                            "realPublicAI": public_process is not None and real_configuration is not None}))
                        mounts = [
                            (socket, "/pg", False), (https_socket, "/https", True),
                            (installed/"config", "/tls", False), (control/"gateway.json", "/gateway.json", False),
                        ]
                        if project_git:
                            mounts.append((control/"project-git", "/project-git", False))
                        if member_qwen:
                            mounts.append((member_engine(), "/member-qwen", False))
                        if public_process is not None and real_configuration is not None:
                            mounts.append((control/"public-ready", "/public-ready", False))
                        if packaged_team is None:
                            mounts.append((bundle, "/release", False))
                        workspace = installed/"volumes/workspace"
                        if native:
                            mounts.extend([(native_root/"control", "/native-control", False),
                                           (native_root/"links", "/native-links", False),
                                           (workspace/"in", "/workspace/in", True),
                                           # The native controller mounts each project/actor out directory
                                           # from this root as /exchange/out.
                                           (native_root/"artifact-out", "/workspace/out", True)])
                        else:
                            mounts.append((workspace, "/workspace", True))
                        check_authority_window()
                        gateway = docker.start(label, portal_image, mounts,
                            ["/release/node/bin/node", "/release/services/access-gateway/offline-postgres.mjs"],
                            memory="3g")
                        for _ in range(100):
                            check_authority_window()
                            logs = docker.call("logs", gateway, check=False).stdout
                            if "PG_OFFLINE_READY" in logs:
                                print(json.dumps({"listening": True, "scope": label, "gateway": gateway,
                                                  "socket": str(https_socket/"portal.sock"), "native": native,
                                                  "privateDraftQwen": member_qwen, "accountRecovery": account_recovery,
                                                  "projectGit": project_git,
                                                  "publicAgent": public_mode}), flush=True)
                                break
                            require(not stopping and docker.call("inspect", "--type", "container", gateway,
                                                                 check=False).returncode == 0,
                                    "gateway stopped before readiness")
                            time.sleep(.12)
                        else:
                            raise ValueError("gateway readiness timed out")
                        while not stopping:
                            check_authority_window()
                            require(controller is None or controller.poll() is None, "native controller stopped")
                            if broker is not None and broker.poll() is not None:
                                print('{"projectGit":false,"reason":"broker-stopped"}', flush=True)
                                broker = None
                            if public_process is not None and public_process.poll() is not None:
                                (control/"public-ready/worker").unlink(missing_ok=True)
                                require(real_configuration is not None, "offline public worker stopped")
                                public_process = None
                                print('{"publicAgent":{"state":"unavailable","reason":"worker-stopped"}}', flush=True)
                            for cid in docker.containers:
                                status = docker.call("inspect", "-f", "{{.State.Running}}", cid, check=False)
                                require(status.stdout.strip() == "true", "a local product container stopped")
                            time.sleep(.5)
                    finally:
                        try:
                            if public_process is not None and gateway is not None:
                                try:
                                    docker.call("stop", "--signal", "SIGINT", "--time", "15", gateway, check=False)
                                except (OSError, subprocess.SubprocessError):
                                    if RECOVERY.get() is None:
                                        raise
                        finally:
                            try:
                                public_worker.close()
                            finally:
                                docker.stop()



DEPLOYMENT_FORMAT = "orca-team-local-deployment-v1"
RECOVERY_FORMAT = "orca-team-local-recovery-v1"
AUTHORITY_REFUSAL = (
    "current authority cannot be confirmed; the portal remains closed. "
    "Stop the current installation and check its revocation list against the selected full backup. "
    "If access changed, reconcile it offline and seal and approve the matching pair before retrying."
)


@contextmanager
def runtime_lease(installed):
    directory(installed)
    lock = os.open(installed/".runtime.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(lock, "rb") as lease:
        fcntl.flock(lease, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fence = installed/RECOVERY_FENCE
        if os.path.lexists(fence):
            attempt = RECOVERY.get()
            require(attempt is not None and attempt.target == installed and attempt.fence == fence,
                    f"previous managed recovery remains fenced; inspect {fence}")
            attempt.verify_fence()
        require(not (installed/"volumes/pgdata/postmaster.pid").exists(),
                "PostgreSQL is still active on this installation")
        yield lease


def read_deployment_plan(filename, expected):
    plan_file = path(filename)
    require(stat.S_ISREG(plan_file.lstat().st_mode), "deployment plan must be a regular file")
    raw = plan_file.read_bytes()
    require(sha256(raw).hexdigest() == pin(expected), "deployment plan digest differs from the approved pin")
    plan = json.loads(raw)
    require(isinstance(plan, dict), "invalid deployment plan")
    slots = ("candidate",) if plan.get("format") == RECOVERY_FORMAT else ("candidate", "rollback")
    extra = {"offlineAuthority"} if plan.get("format") == RECOVERY_FORMAT and "offlineAuthority" in plan else set()
    require(set(plan) == {"format", "database", "organization", *slots} | extra
            and plan["format"] in {DEPLOYMENT_FORMAT, RECOVERY_FORMAT}, "invalid deployment plan")
    if extra:
        offline_authority.validate_pin(sys.modules[__name__], plan["offlineAuthority"])
    db, org = plan["database"], plan["organization"]
    require(valid_database(db, org), "invalid deployment database or organization")
    for name in slots:
        entry = plan[name]
        mandatory = {"approval", "releaseSha256", "teamImage", "backupSha256", "components"}
        require(set(entry) - {"volumeScope"} == mandatory | ({"failedWrites"} if name == "rollback" else set()),
                "invalid deployment pair")
        for key in ("releaseSha256", "backupSha256"):
            pin(entry[key])
        require(re.fullmatch(r"sha256:[a-f0-9]{64}", entry["teamImage"]), "invalid team image ID")
        approval = entry["approval"]
        require(set(approval) == {"status", "reference"} and
                approval["status"] in {"pending", "approved-local", "rejected"} and
                isinstance(approval["reference"], str) and 0 < len(approval["reference"].strip()) <= 160,
                "invalid local approval")
    if plan["format"] == DEPLOYMENT_FORMAT:
        for key in ("releaseSha256", "teamImage", "backupSha256"):
            require(plan["candidate"][key] != plan["rollback"][key],
                    "rollback must select a distinct old program and a distinct pre-upgrade backup")
    return plan


def approved_pair(args):
    plan = read_deployment_plan(args.plan, args.plan_sha256)
    require(args.slot in plan, "the same-version recovery plan has no rollback slot")
    pair = plan[args.slot]
    require(pair["approval"]["status"] == "approved-local",
            "selected deployment pair is not approved for local use")
    return plan, pair, approved_scope(plan, pair)


def approved_source(args):
    plan, pair, scope = approved_pair(args)
    scope_check((args.database, args.organization, args.backup_sha256) ==
                (plan["database"], plan["organization"], pair["backupSha256"]),
                "The restore source differs from the approved database, organization or backup digest")
    return plan, pair, scope


def deployment_plan(args):
    plan, pair, scope = approved_pair(args)
    if plan["format"] == RECOVERY_FORMAT:
        require(args.failed_export is None, "failed-write export belongs to an upgrade rollback plan")
    if args.slot == "rollback":
        writes = pair["failedWrites"]
        export = args.failed_export
        if writes == {"status": "none"}:
            require(export is None, "unexpected failed-write export for this rollback")
        else:
            require(set(writes) == {"status", "exportSha256"} and writes["status"] == "reconciled" and export is not None,
                    "rollback requires failed writes to be absent or exported and reconciled")
            export = path(export)
            require(stat.S_ISREG(export.lstat().st_mode) and digest(export) == pin(writes["exportSha256"]),
                    "failed-write export differs from the approved rollback")
    return plan, pair, scope


def valid_database(db, org):
    return (re.fullmatch(r"[a-z][a-z0-9_]{0,62}", db) and db not in {"postgres","template0","template1"}
            and re.fullmatch(r"[a-z0-9_-]{1,64}", org))


def select_program(program, pair):
    manifest = program/"SHA256.json"
    require(digest(manifest) == pair["releaseSha256"], "program does not match the selected deployment pair")
    release = JSON_file(manifest)
    files = payload_files(program)
    require(release["format"] == FORMAT and release["platform"] == "linux/arm64" and release["files"] == files,
            "program files differ from the selected release manifest")
    bound = {"postgres": release["postgres"], "native": release.get("native"), "nodeSha256": files["node/bin/node"][1]}
    require(bound == pair["components"] and bound["postgres"]["id"] == PG_ID and
            bound["postgres"]["versionNumber"] == PG_VERSION, "component versions differ from the approved pair")
    return release


def checked_backup_manifest(filename, expected):
    with workbench_storage.open_storage(filename) as fd:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "full backup manifest must be a regular file")
        with os.fdopen(os.dup(fd),"rb") as stream:
            raw = stream.read()
    require(sha256(raw).hexdigest() == expected, "full backup does not match the selected deployment pair")
    return json.loads(raw), raw


def backup_index(backup, expected):
    return checked_backup_manifest(backup/"manifest.json",expected)[0]


def require_recovery_source(plan, pair, manifest):
    if plan["format"] == RECOVERY_FORMAT:
        expected = {key: pair[key] for key in ("releaseSha256", "teamImage")}
        scope_check(manifest.get("sourceMaterial") == expected and manifest.get("sourceProjectInventory") is not None,
                    "Same-version recovery requires a matching source release and complete project inventory in the seal")
    elif pair == plan["candidate"]:
        from pg_a28_migration import verify_pair
        verify_pair(sys.modules[__name__], plan, manifest)


def select_backup(backup, pair, *, verify_volume, plan=None, scope=None):
    record = backup_index(backup, pair["backupSha256"])
    import cold_volume as cold

    if plan is not None:
        require_recovery_source(plan, pair, record)
        sealed_inventory(record, database=plan["database"], organization=plan["organization"], scope=scope)
    require({"pgdata", "workspace", "workspace/work", "workspace/state", "workspace/in", "workspace/out"}
            <= record["files"].keys(), "selected backup is missing part of the full volume")
    read = (cold.read_sealed_volume(backup/"volumes", record["files"]) if verify_volume else
            {"scope":"manifest-only","files":0,"bytes":0,"areas":{}})
    pin(record["authority"])
    require(re.fullmatch(r"[0-9]{1,20}", record["cluster"]), "invalid backup cluster identity")
    return record["authority"], record["cluster"], read


def selected(args):
    plan, pair, scope = deployment_plan(args)
    select_program(path(args.program), pair)
    backup = path(args.backup)
    offline_authority.checked_record(sys.modules[__name__], plan, pair,
                                     getattr(args, "authority_record", None), scope=scope,
                                     manifest=backup_index(backup, pair["backupSha256"]))
    _, _, backup_read = select_backup(backup, pair, verify_volume=True, plan=plan, scope=scope)
    return pair, backup_read


@contextmanager
def private_postgres(volume, label, database, *, maintenance_portal=False):
    directory(path(volume/"pgdata"))
    with control_directory(prefix="orca-pg-auth.") as name:
        private = Path(name)
        sock = private/"socket"
        sock.mkdir(mode=0o700)
        with docker_env(private) as env:
            docker = Docker(env)
            try:
                docker.image(PG_ID, PG_ID)
                cid = docker.postgres(volume, sock, private, label, database, image=PG_ID, maintenance=True,
                                      maintenance_portal=maintenance_portal)
                yield docker, cid, sock
            finally:
                docker.stop()


def authority_query(docker, cid, db, projection=""):
    output = docker.sql(cid, db, """BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT current_setting('server_version_num')||'|'||system_identifier FROM pg_control_system();
""" + AUTHORITY + ";" + projection + "COMMIT;")
    version, authority, *rows = output.splitlines()
    pg, cluster = version.split("|", 1)
    require(pg == str(PG_VERSION), "PostgreSQL authority version differs")
    return pin(authority), cluster, rows


def observed_source(docker, cid, database, organization):
    authority, cluster, rows = authority_query(docker, cid, database, FENCE + ";" + catalog_projection(organization))
    require(len(rows) == 2 and rows[0] == "t" and re.fullmatch(r"[0-9]{1,20}", cluster),
            "backup source is not quiescent or its cluster identity is missing")
    return authority, cluster, catalog_inventory(database, organization, json.loads(rows[1]))


def seal(args, bundle):
    import cold_volume as cold

    source, target = path(args.source), path(args.target)
    directory(target.parent)
    for origin in (source, bundle):
        require(not (target.is_relative_to(origin) or origin.is_relative_to(target)),
                "seal target must be separate from the source installation and program")
    require(not target.exists(), "seal target must be new; existing data preserved")
    volume = path(source/"volumes")
    closing_sessions = getattr(args, "close_sessions", False)
    closed_sessions = 0
    with runtime_lease(source):
        restored=(volume/cold.RESTORE_RECORD).exists()
        workbench_storage.cold_ready(volume,cold.volume_manifest(volume,restored=restored,metadata_only=True))
        meta = JSON_file(source/"restore.json")
        require(meta["format"] == FORMAT and (meta["database"], meta["organization"]) == (args.database, args.organization),
                "source installation database or organization differs")
        material = None
        if "teamImage" in meta:
            material = {"releaseSha256": pin(meta["releaseSha256"]), "teamImage": meta["teamImage"]}
            require(re.fullmatch(r"sha256:[a-f0-9]{64}", material["teamImage"]), "invalid sealed source image identity")
        label = sha256(os.fsencode(source)).hexdigest() + "-seal"
        with private_postgres(volume, label, args.database) as (docker, cid, _):
            if closing_sessions:
                _, _, rows = authority_query(docker, cid, args.database,
                                             STOPPED_WORKBENCHES + ";" + catalog_projection(args.organization))
                require(len(rows) == 2 and rows[0] == "t",
                        "stop workbenches and confirm device retirement cleanup before closing backup sessions")
                catalog_inventory(args.database, args.organization, json.loads(rows[1]))
                closed_sessions = int(docker.sql(cid, args.database,
                    "WITH closed AS (DELETE FROM team.sessions RETURNING 1) SELECT count(*) FROM closed"))
            authority, cluster, inventory = observed_source(docker, cid, args.database, args.organization)
            count = int(docker.sql(cid, args.database, "SELECT count(*) FROM team.artifact_imports"))
            receipts = []
            if count:
                require(docker.sql(cid, args.database, "SELECT to_regprocedure('team.capture_receipt_inventory()') IS NOT NULL") == "t",
                        "the source needs the current receipt maintenance schema before sealing nonempty receipts")
                with fenced_receipt_logins(docker, cid, args.database):
                    receipts = json.loads(docker.sql(cid, args.database, "SELECT team.capture_receipt_inventory()",
                                                     role="team_receipt_operator"))
                require(isinstance(receipts, list) and len(receipts) == count,
                        "the complete source receipt inventory was not available")
            require(observed_source(docker, cid, args.database, args.organization) == (authority, cluster, inventory),
                    "source authorization or project directory changed in the sealing window")
        marker = volume / cold.RESTORE_RECORD
        restored = marker.exists()
        if restored:
            require(stat.S_ISREG(marker.lstat().st_mode), "invalid source restore record")
        scope = {"parent": PARENT, "postgres": PG_DIGEST, "case": os.urandom(32).hex()}
        backup_pin = cold.seal_volume(volume, target, scope, authority, receipts, cluster,
                                      inventory=inventory, restored=restored, source_material=material)
    result = {"sealed": True, "backupSha256": backup_pin, "sourceProjectCount": len(inventory["projects"]),
              "approval": "pending", "portalOpened": False}
    if closing_sessions:
        result["closedSessions"] = closed_sessions
    return result


def inspect_backup_scope(args):
    record = backup_index(path(args.backup), pin(args.backup_sha256))
    inventory = sealed_inventory(record, required=True)
    return {"backupSha256": args.backup_sha256, "sourceProjectInventory": inventory,
            "verification": "sealed-manifest-only", "approval": "not-evaluated"}


def read_authority(installed, db, projection=""):
    volume = path(installed/"volumes")
    label = sha256(os.fsencode(installed)).hexdigest() + "-authority"
    with private_postgres(volume, label, db) as (docker, cid, _):
        return authority_query(docker, cid, db, projection)


def verify_current_authority(current, plan, expected, cluster=None, projection=""):
    meta = JSON_file(current/"restore.json")
    require(meta["format"] == FORMAT and meta["database"] == plan["database"] and
            meta["organization"] == plan["organization"], "current installation scope differs")
    if plan["format"] == RECOVERY_FORMAT:
        pair = plan["candidate"]
        require((meta["releaseSha256"], meta["teamImage"]) == (pair["releaseSha256"], pair["teamImage"]),
                "same-version recovery requires the matching stopped authoritative installation")
    actual, current_cluster, rows = read_authority(current, plan["database"], projection)
    require(expected is None or actual == expected,
            "current revocations or authority differ from the selected backup")
    require(cluster is None or cluster == current_cluster, "current and selected PostgreSQL clusters differ")
    return actual, current_cluster, rows


def require_separate(current, target):
    require(not (current.is_relative_to(target) or target.is_relative_to(current)),
            "current and target must be separate")


@contextmanager
def current_authority(args, plan, expected, cluster=None, projection=""):
    current, target = path(args.current), path(args.target)
    with ExitStack() as locks:
        try:
            require_separate(current, target)
            lease = locks.enter_context(runtime_lease(current))
            authority = verify_current_authority(current, plan, expected, cluster, projection)
        except (ValueError, IndexError, TypeError, OSError, KeyError, subprocess.SubprocessError) as error:
            detail = str(error) if not isinstance(error, subprocess.SubprocessError) else "authority maintenance query failed"
            raise ValueError(AUTHORITY_REFUSAL + " (" + detail + ")") from error
        yield lease, authority


def load_legacy_cli(entry):
    spec = spec_from_file_location("pg_offline", entry)
    cli = module_from_spec(spec)
    sys.modules["pg_offline"] = cli
    spec.loader.exec_module(cli)
    return cli


def share_recovery_tracking(namespace, *, legacy=False):
    if RECOVERY.get() is None:
        return
    if "RECOVERY" in namespace:
        namespace["RECOVERY"] = RECOVERY
    else:
        namespace["Docker"] = type("RecoveryDocker", (ManagedDocker, namespace["Docker"]), {})
        namespace["tempfile"] = SimpleNamespace(TemporaryDirectory=control_directory)
        namespace["native_controller"] = partial(native_controller, legacy=legacy)


def require_legacy_reference(pair, release):
    require((pair["releaseSha256"], pair["teamImage"]) == (A28_REFERENCE_RELEASE, A28_REFERENCE_IMAGE)
            and release["files"].get("bin/pg_offline.py", [None, None])[1] == LEGACY_V1_CLI,
            "unsupported legacy rollback release, image or launcher")


def run_legacy_cli(runtime, target, current, leases, plan):
    # Project the already approved rollback into the only slot this launcher
    # can open. The other slot is inert. Neither the input plan nor the old code changes.
    fields = ("approval", "releaseSha256", "teamImage", "backupSha256", "components")
    projected = {name: plan[name] for name in ("format", "database", "organization")}
    projected["candidate"] = {name: plan["rollback"][name] for name in fields}
    projected["rollback"] = {name: plan["candidate"][name] for name in fields}
    projected["rollback"].update(approval={"status":"pending","reference":"Not selected by managed rollback"},
                                 failedWrites={"status":"unassessed"})
    entry = runtime/"bin/pg_offline.py"
    require_legacy_reference(plan["rollback"], select_program(runtime, plan["rollback"]))
    # Legacy SQL and CLI dependencies must resolve from the selected runtime,
    # even after the newer gate has loaded its own modules.
    names = ("pg_offline", "pg_candidate", "cold_volume")
    saved_modules = {name: sys.modules[name] for name in names if name in sys.modules}
    saved_path, saved_argv = sys.path[:], sys.argv
    try:
        for name in names:
            sys.modules.pop(name, None)
        sys.path.insert(0, str(entry.parent))
        cli = load_legacy_cli(entry)
        share_recovery_tracking(vars(cli), legacy=True)

        @contextmanager
        def managed_lease(installation):
            require(installation in leases, "unexpected installation in the managed legacy launcher")
            lease = leases[installation]
            found = (installation/".runtime.lock").lstat()
            held = os.fstat(lease.fileno())
            require(stat.S_ISREG(found.st_mode) and (found.st_dev, found.st_ino) == (held.st_dev, held.st_ino),
                    "installation lease changed before legacy activation")
            require(not (installation/"volumes/pgdata/postmaster.pid").exists(),
                    "PostgreSQL is still active on this installation")
            yield lease

        cli.runtime_lease = managed_lease
        with tempfile.TemporaryDirectory(prefix=".orca-legacy-plan.", dir=target.parent) as scratch:
            compat = Path(scratch)/"plan.json"
            raw = canonical(projected)
            compat.write_bytes(raw)
            sys.argv = [str(entry), "run", "--plan", str(compat), "--plan-sha256", sha256(raw).hexdigest(),
                        "--slot", "candidate", "--target", str(target), "--current", str(current)]
            cli.main()
    finally:
        sys.argv = saved_argv
        sys.path[:] = saved_path
        for name in names:
            sys.modules.pop(name, None)
        sys.modules.update(saved_modules)


def rollback_binding(current, target, plan, pair, scope, plan_pin, authority, cluster):
    from cold_volume import RESTORE_RECORD

    def identity(install):
        roots = []
        for name in (".", "volumes", "volumes/pgdata", "volumes/workspace"):
            metadata = path(install/name).lstat()
            require(stat.S_ISDIR(metadata.st_mode) and metadata.st_uid == os.getuid(),
                    "install and volume directories must belong to the recovery owner")
            roots.append([metadata.st_dev, metadata.st_ino])
        return roots

    selected = JSON_file(target/"restore.json")
    expected = {"format": FORMAT, "releaseSha256": pair["releaseSha256"], "teamImage": pair["teamImage"],
                "backupSha256": pair["backupSha256"], "database": plan["database"],
                "organization": plan["organization"], "authoritySha256": authority}
    require(selected == expected, "staged legacy restore receipt differs from the approved deployment")
    current_roots, target_roots = identity(current), identity(target)
    require(not (set(map(tuple, current_roots)) & set(map(tuple, target_roots))),
            "current and rollback installations share a directory or volume")
    proof = path(target/"volumes"/RESTORE_RECORD)
    require(stat.S_ISREG(proof.lstat().st_mode), "missing legacy volume restore proof")
    proof_bytes = proof.read_bytes()
    record = json.loads(proof_bytes)
    require(isinstance(record, dict) and
            (record.get("snapshot"), record.get("authority"), record.get("cluster"),
             record.get("target"), record.get("roots")) ==
            (pair["backupSha256"], authority, cluster, "volumes",
             [[str(value) for value in identity] for identity in target_roots[1:]]),
            "legacy volume restore proof differs from the approved backup, authority, cluster or volume")
    return {"format": "orca-team-managed-rollback-v1", "planSha256": plan_pin,
            "volumeScopeSha256": sha256(canonical(scope)).hexdigest(), "authoritySha256": authority,
            "cluster": cluster, "current": {"path": str(current), "directories": current_roots,
                                          "restoreSha256": digest(current/"restore.json")},
            "target": {"path": str(target), "directories": target_roots,
                       "restoreSha256": digest(target/"restore.json"),
                       "volumeProofSha256": sha256(proof_bytes).hexdigest()}}


def write_rollback_state(target, value):
    with tempfile.NamedTemporaryFile(dir=target, prefix=".rollback-state-", delete=False) as pending:
        temporary = Path(pending.name)
        try:
            pending.write(canonical(value))
            pending.flush()
            os.fsync(pending.fileno())
            os.replace(temporary, target/ROLLBACK_STATE)
            directory_fd = os.open(target, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        finally:
            temporary.unlink(missing_ok=True)


def launch_managed_rollback(args, current, target, leases, plan, scope, inventory, binding):
    with recovery_attempt(current, target):
        write_rollback_state(target, {**binding, "state": "active", "inventory": inventory})
        label = sha256(os.fsencode(target)).hexdigest()+"-scope"
        with private_postgres(target/"volumes", label, plan["database"]) as (docker, cid, _):
            observed = verify_catalog(docker, cid, plan["database"], plan["organization"], scope, inventory)
        run_legacy_cli(target/"runtime", target, current, leases, plan)
    # The frozen launcher only returns after readiness and normal stop. The
    # enclosing attempt must also have confirmed resource cleanup. Check the
    # evidence while both leases are still held and before making it reopenable.
    try:
        approved, pair, approved_volume = deployment_plan(args)
        require(approved == plan and approved_volume == scope, "the original approved plan or volume scope changed")
        confirmed = sealed_inventory({"sourceProjectInventory": observed}, required=True,
                                     database=approved["database"], organization=approved["organization"],
                                     scope=approved_volume)
        require(inventory is None or confirmed == inventory, "the verified inventory differs from the original catalog")
        fresh = rollback_binding(current, target, approved, pair, approved_volume, args.plan_sha256,
                                 binding["authoritySha256"], binding["cluster"])
        require(fresh == binding, "the installation, restore receipt or staged proof digest changed")
    except (ValueError, OSError, KeyError, TypeError) as error:
        try:
            write_rollback_state(target, {**binding, "state": "stop-unconfirmed",
                                           "reason": "stop-bindings-unverified"})
        except OSError:
            print("PG recovery: could not update the stop record; keep the volume closed", file=sys.stderr)
        raise ValueError(f"managed rollback stop bindings could not be confirmed; "
                         f"keep the written volume and inspect {target/ROLLBACK_STATE}: {error}") from error
    write_rollback_state(target, {**fresh, "state": "stopped", "inventory": confirmed})


def checked_rollback_stop(args):
    """Revalidate a stopped rollback with both installation leases already held."""
    plan, pair, scope = deployment_plan(args)
    current, target = path(args.current), path(args.target)
    file = target/ROLLBACK_STATE
    require(os.path.lexists(file),
            "no managed rollback stop record; keep the written volume and verify its recovery history")
    metadata = file.lstat()
    require(stat.S_ISREG(metadata.st_mode) and metadata.st_uid == os.getuid() and
            stat.S_IMODE(metadata.st_mode) == 0o600, "invalid managed rollback stop record")
    raw = file.read_bytes()
    recorded = json.loads(raw)
    require(isinstance(recorded, dict) and recorded.get("state") == "stopped",
            "previous rollback stop not confirmed; keep the portal closed and verify its resources")
    authority, cluster = pin(recorded["authoritySha256"]), recorded["cluster"]
    require(isinstance(cluster, str) and re.fullmatch(r"[0-9]{1,20}", cluster),
            "invalid managed rollback cluster")
    binding = rollback_binding(current, target, plan, pair, scope, args.plan_sha256, authority, cluster)
    inventory = sealed_inventory({"sourceProjectInventory": recorded["inventory"]}, required=True,
                                 database=plan["database"], organization=plan["organization"], scope=scope)
    require(recorded == {**binding, "state": "stopped", "inventory": inventory},
            "managed rollback stop record differs from the original approval or installation")
    return plan, pair, scope, binding, inventory, sha256(raw).hexdigest()


def restart_rollback(args):
    current, target = path(args.current), path(args.target)
    require_separate(current, target)
    with runtime_lease(current) as current_lease, runtime_lease(target) as target_lease:
        plan, pair, scope, binding, inventory, _ = checked_rollback_stop(args)
        require_legacy_reference(pair, select_program(target/"runtime", pair))
        try:
            verify_current_authority(current, plan, binding["authoritySha256"], binding["cluster"])
        except (ValueError, IndexError, TypeError, OSError, KeyError, subprocess.SubprocessError) as error:
            raise ValueError(AUTHORITY_REFUSAL) from error
        launch_managed_rollback(args, current, target, {current: current_lease, target: target_lease},
                                plan, scope, inventory, binding)


def deploy(args):
    plan, pair, volume_scope = deployment_plan(args)
    program, backup, target = map(path, (args.program, args.backup, args.target))
    current = path(args.current) if args.current is not None else None
    release = select_program(program, pair)
    fixture_path = getattr(args, "offline_public_pi", None)
    provider_path = getattr(args, "public_provider", None)
    provider_pin = getattr(args, "public_provider_sha256", None)
    require((provider_path is None) == (provider_pin is None) and not (provider_path and fixture_path),
            "choose one public provider mode and supply its configuration digest")
    if args.member_qwen or args.account_recovery or args.project_git:
        require(args.slot == "candidate" and not args.stage_only, "R2 options require candidate startup")
    if fixture_path is not None or provider_path is not None:
        require(args.slot == "candidate", "offline public validation is available only for the candidate slot")
    scoped_restore = "bin/pg_restore_scope.py" in release["files"]
    legacy = args.slot == "rollback" and not scoped_restore
    if legacy:
        require_legacy_reference(pair, release)
    authority, cluster, _ = select_backup(backup, pair, verify_volume=False, plan=plan, scope=volume_scope)
    detached = offline_authority.checked_record(sys.modules[__name__], plan, pair, args.authority_record,
                                               scope=volume_scope, expected=authority, cluster=cluster)
    require((current is None) == (detached is not None),
            "Use --current for a live authority source or only --authority-record for an approved offline plan")
    stage_only = getattr(args,"stage_only",False)
    if stage_only:
        require(detached is not None and args.slot=="candidate" and not (fixture_path or provider_path),
                "--stage-only requires approved offline candidate recovery without a provider")
    if detached is not None and workbench_storage.ANCHOR in backup_index(backup,pair["backupSha256"])["files"]:
        require(stage_only,"managed workbench recovery requires deploy --stage-only, mount verification and run")
    if current is not None:
        for history in (program, backup):
            require(not (current.is_relative_to(history) or history.is_relative_to(current)),
                    "current installation must be separate from the selected program and backup")
    require(not target.exists() or (target.is_dir() and not any(target.iterdir())),
            "deployment requires an independent empty target")
    if args.slot == "candidate":
        require(digest(program/"bin/pg_offline.py") == digest(Path(__file__)), "candidate must use this deployment gate")
    source_guard = nullcontext((None, None)) if detached else current_authority(args, plan, authority, cluster)
    with source_guard as (lease, _):
        # The existing restore checks the actual selected DB, all sealed paths and receipts before activation.
        command = [sys.executable, "-B", program/"bin/pg_offline.py", "restore", "--target", target,
                   "--release-sha256", pair["releaseSha256"], "--team-image", pair["teamImage"],
                   "--backup", backup, "--backup-sha256", pair["backupSha256"], "--authority-sha256", authority,
                   "--database", plan["database"], "--organization", plan["organization"],
                   "--tls-cert", path(args.tls_cert), "--tls-key", path(args.tls_key)]
        if scoped_restore:
            command.extend(("--plan", path(args.plan), "--plan-sha256", args.plan_sha256, "--slot", args.slot))
        if detached:
            command.extend(("--authority-record", path(args.authority_record)))
        subprocess.run(command, check=True)
        if stage_only:
            return
        if legacy:
            inventory = sealed_inventory(backup_index(backup, pair["backupSha256"]), database=plan["database"],
                                         organization=plan["organization"], scope=volume_scope)
            with runtime_lease(target) as target_lease:
                binding = rollback_binding(current, target, plan, pair, volume_scope,
                                           args.plan_sha256, authority, cluster)
                launch_managed_rollback(args, current, target, {current: lease, target: target_lease},
                                        plan, volume_scope, inventory, binding)
            return
        with recovery_attempt(current if current is not None else target, target):
            runtime = target/"runtime"
            runtime_args = argparse.Namespace(target=target, release_sha256=pair["releaseSha256"],
                                              member_qwen=args.member_qwen, account_recovery=args.account_recovery,
                                              project_git=args.project_git,
                                              offline_public_pi=fixture_path, public_provider=provider_path,
                                              public_provider_sha256=provider_pin, authority_deadline=detached[1] if detached else None)
            if args.slot == "rollback":
                selected_run = run_path(str(runtime/"bin/pg_offline.py"))["run"]
                share_recovery_tracking(selected_run.__globals__)
                selected_run(runtime, runtime_args)
            else:
                run(runtime, runtime_args, (authority, cluster) if detached else None,
                    approved_backup=pair["backupSha256"] if detached else None)


def reopen(args, bundle):
    plan, pair, volume_scope = deployment_plan(args)
    install = path(args.target)
    require(args.slot == "candidate" and bundle == install/"runtime", "use deploy to select an independent rollback pair")
    select_program(bundle, pair)
    meta = JSON_file(install/"restore.json")
    require(meta["teamImage"] == pair["teamImage"] and meta["backupSha256"] == pair["backupSha256"] and
            meta["database"] == plan["database"] and meta["organization"] == plan["organization"],
            "restored installation does not match the approved deployment pair")
    scope_check(meta.get("volumeScopeSha256") == sha256(canonical(volume_scope)).hexdigest(),
                "The installation was not staged with this approved whole-volume scope")
    args.release_sha256 = pair["releaseSha256"]
    detached = offline_authority.checked_record(sys.modules[__name__], plan, pair, args.authority_record,
                                               scope=volume_scope, expected=pin(meta["authoritySha256"]))
    require((detached is not None) == (meta.get("authorityMode") == "offline-record")
            and (args.current is None) == (detached is not None),
            "Authority mode must match the approved restore and supply either --current or --authority-record")
    if detached:
        record, args.authority_deadline = detached
        with recovery_attempt(install, install):
            run(bundle, args, (record["authoritySha256"], record["cluster"]), approved_backup=pair["backupSha256"])
        return
    # Reopen also checks the actual staged database, not just the old restore receipt.
    with current_authority(args, plan, pin(meta["authoritySha256"])) as (_, (authority, cluster, _rows)):
        with recovery_attempt(path(args.current), install):
            run(bundle, args, (authority, cluster))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command",required=True)
    public_status = sub.add_parser("public-mode-status", help="inspect local offline Pi substitute prerequisites")
    public_status.add_argument("--offline-public-pi", type=Path)
    sealing = sub.add_parser("seal", help="seal a stopped source and record its project directory")
    sealing.add_argument("--close-sessions", action="store_true",
                         help="explicitly sign out existing portal sessions on the stopped source before sealing")
    for name in ("source", "target"):
        sealing.add_argument("--" + name, required=True, type=Path)
    for name in ("database", "organization", "release-sha256"):
        sealing.add_argument("--" + name, required=True)
    upgrade = sub.add_parser("prepare-a28-migration", help="migrate an approved copy of the pinned PostgreSQL reference")
    for name in ("current", "backup", "target", "plan"):
        upgrade.add_argument("--" + name, required=True, type=Path)
    upgrade.add_argument("--plan-sha256", required=True)
    export = sub.add_parser("export-authority", help="export a stopped installation's current authority record")
    export.add_argument("--current", required=True, type=Path)
    export.add_argument("--output", required=True, type=Path)
    scope_inspection = sub.add_parser("inspect-backup-scope", help="compare a sealed source inventory by its manifest digest")
    scope_inspection.add_argument("--backup", required=True, type=Path)
    scope_inspection.add_argument("--backup-sha256", required=True)
    staging = sub.add_parser("restore", help="verify and stage a backup without opening the portal")
    for name in ("target", "backup", "tls-cert", "tls-key"):
        staging.add_argument("--" + name, required=True, type=Path)
    for name in ("release-sha256", "backup-sha256", "authority-sha256", "database", "organization"):
        staging.add_argument("--" + name, required=True)
    staging.add_argument("--team-image", help="ID of the offline team image supplying this release")
    staging.add_argument("--authority-record", type=Path)
    reconciliation = sub.add_parser("reconcile", help="apply proved access reductions to a separate sealed backup")
    for name in ("current", "target", "backup", "password-file"):
        reconciliation.add_argument("--" + name, required=True, type=Path)
    for name in ("release-sha256", "team-image", "backup-sha256", "database", "organization", "operator"):
        reconciliation.add_argument("--" + name, required=True)
    for command in (staging, reconciliation):
        command.add_argument("--plan", required=True, type=Path)
        command.add_argument("--plan-sha256", required=True)
        command.add_argument("--slot", choices=("candidate", "rollback"), required=True)
    for action in ("select", "deploy", "run"):
        command = sub.add_parser(action)
        command.add_argument("--plan", required=True, type=Path)
        command.add_argument("--plan-sha256", required=True)
        command.add_argument("--slot", choices=("candidate", "rollback"), required=True)
        command.add_argument("--failed-export", type=Path)
        command.add_argument("--authority-record", type=Path)
        if action != "run":
            command.add_argument("--program", required=True, type=Path)
            command.add_argument("--backup", required=True, type=Path)
        if action != "select":
            command.add_argument("--target", required=True, type=Path)
            command.add_argument("--current", type=Path)
            command.add_argument("--offline-public-pi", type=Path,
                                 help="explicitly enable the pinned offline public Agent validation substitute")
            command.add_argument("--account-recovery", action="store_true", help="enable local account recovery")
            command.add_argument("--project-git", action="store_true", help="enable managed Git delivery")
            command.add_argument("--member-qwen", action="store_true", help="offer consent-based local edits for private project drafts")
            command.add_argument("--public-provider", type=Path)
            command.add_argument("--public-provider-sha256")
        if action == "deploy":
            command.add_argument("--stage-only",action="store_true",
                                 help="stage approved offline candidate recovery without opening the portal")
            command.add_argument("--tls-cert", required=True, type=Path)
            command.add_argument("--tls-key", required=True, type=Path)
    rollback_restart = sub.add_parser("restart-rollback", help="reopen a normally stopped managed legacy rollback")
    for name in ("plan", "current", "target"):
        rollback_restart.add_argument("--" + name, required=True, type=Path)
    rollback_restart.add_argument("--plan-sha256", required=True)
    rollback_restart.add_argument("--failed-export", type=Path)
    rollback_restart.set_defaults(slot="rollback")
    from pg_candidate import candidate_commands
    candidate_commands(sub)
    args = parser.parse_args()
    try:
        require(os.getuid()!=0,"run as the unprivileged owner")
        bundle = Path(__file__).resolve().parents[1]
        if args.command == "public-mode-status":
            docker = Docker({"HOME": "/nonexistent", "PATH": "/usr/bin:/bin", "LANG": "C"})
            _, mode = offline_public_dependencies(bundle, args.offline_public_pi, docker)
            print(json.dumps(mode, sort_keys=True))
        elif args.command == "seal":
            require(valid_database(args.database, args.organization), "invalid database or organization name")
            validate_payload(bundle, args.release_sha256)
            print(json.dumps(seal(args, bundle), sort_keys=True))
        elif args.command == "inspect-backup-scope":
            print(json.dumps(inspect_backup_scope(args), sort_keys=True))
        elif args.command == "prepare-a28-migration":
            from pg_a28_migration import prepare
            print(json.dumps(prepare(sys.modules[__name__], bundle, args), sort_keys=True))
        elif args.command == "export-authority":
            print(json.dumps(offline_authority.export_record(sys.modules[__name__], bundle, args), sort_keys=True))
        elif args.command == "restore":
            require(valid_database(args.database, args.organization), "invalid database or organization name")
            restore(bundle, args)
        elif args.command == "reconcile":
            from pg_authority import reconcile
            plan = read_deployment_plan(args.plan, args.plan_sha256)
            require("offlineAuthority" not in plan, "Reconcile on the source using a current-installation plan")
            require(valid_database(args.database, args.organization), "invalid database or organization name")
            validate_payload(bundle, args.release_sha256)
            reconcile(sys.modules[__name__], args)
        elif args.command == "select":
            pair, backup_read = selected(args)
            print(json.dumps({"slot": args.slot, "pairVerified": True, "portalOpened": False,
                              "releaseSha256": pair["releaseSha256"], "backupSha256": pair["backupSha256"],
                              "approval": pair["approval"], "components": pair["components"], "backupRead": backup_read}))
        elif args.command == "deploy":
            deploy(args)
        elif args.command == "run":
            reopen(args, bundle)
        elif args.command == "restart-rollback":
            restart_rollback(args)
        else:
            from pg_candidate import prepare_candidate, prepare_recovery, show_candidate
            commands = {"prepare-candidate": prepare_candidate, "prepare-recovery": prepare_recovery,
                        "candidate-status": show_candidate}
            print(json.dumps(commands[args.command](args), sort_keys=True))
    except subprocess.CalledProcessError:
        parser.exit(1,"PG offline blocked: a local maintenance command failed\n")
    except (ValueError,OSError,KeyError,TypeError,subprocess.TimeoutExpired) as error:
        parser.exit(1,f"PG offline blocked: {error}\n")


if __name__ == "__main__":
    main()
