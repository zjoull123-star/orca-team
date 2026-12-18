"""Cold snapshot of disposable PG and workspace volumes for the local recovery probe."""
import argparse
from contextlib import contextmanager, nullcontext
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import tempfile
from threading import Timer

import workbench_storage as storage

PARTS = ("pgdata", "workspace")
WORKSPACE = {"work", "state", "in", "out"}
HEX = re.compile(r"[0-9a-f]{64}")
RESTORE_RECORD = ".import-restore.json"


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fd_manifest(root_fd, restored):
    """Build the allowlist from the opened tree without opening file content."""
    allowed = set(PARTS) | ({RESTORE_RECORD} if restored else set())
    if set(os.listdir(root_fd)) != allowed:
        raise ValueError("volume set is incomplete")

    result = {}

    def walk(parent_fd, name, relative, *, directory_required=False):
        entry = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        mode = stat.S_IMODE(entry.st_mode)
        if not directory_required and stat.S_ISREG(entry.st_mode) and entry.st_nlink == 1:
            result[relative] = ["f", mode, entry.st_size, None]
            return
        if not stat.S_ISDIR(entry.st_mode):
            raise ValueError("unsupported volume entry")
        with storage.open_storage(name, root_fd=parent_fd, is_directory=True,
                                  require_private=False) as fd:
            opened = os.fstat(fd)
            if (opened.st_dev, opened.st_ino, opened.st_mode) != (entry.st_dev, entry.st_ino, entry.st_mode):
                raise ValueError("volume directory changed during inspection")
            children = os.listdir(fd)
            if relative == "workspace" and set(children) != WORKSPACE:
                raise ValueError("workspace set is incomplete")
            if relative == "pgdata" and "postmaster.pid" in children:
                raise ValueError("PostgreSQL must be stopped")
            result[relative] = ["d", mode]
            for child in children:
                walk(fd, child, f"{relative}/{child}", directory_required=relative == "workspace")

    for part in PARTS:
        walk(root_fd, part, part, directory_required=True)
    return result


def verify_named_volume(root, root_fd):
    # The pathname is used for loop ownership and must still name this same tree.
    with storage.open_storage(root, is_directory=True) as current_fd:
        if (not os.path.samestat(os.fstat(root_fd), os.fstat(current_fd))
                or storage.mount_id(root_fd) != storage.mount_id(current_fd)):
            raise ValueError("volume root identity changed")


def check_file_metadata(info, entry, device):
    _, mode, size, _ = entry
    if (not stat.S_ISREG(info.st_mode) or info.st_dev != device or info.st_nlink != 1
            or stat.S_IMODE(info.st_mode) != mode or info.st_size != size):
        raise ValueError("sealed file metadata changed before read")


def volume_manifest(root, restored=False, *, metadata_only=False):
    """Manifest each persistent path, including empty directories and executable bits."""
    with storage.open_storage(root, is_directory=True) as root_fd:
        result = fd_manifest(root_fd, restored)
        if metadata_only:
            verify_named_volume(root,root_fd)
            return result
        image_sizes = storage.cold_check(root_fd,result)
        if image_sizes:
            storage.require_detached(root)
        device = os.fstat(root_fd).st_dev
        for name,entry in result.items():
            if entry[0] != "f":
                continue
            managed = storage.ANCHOR in result and storage.managed_cold_path(name)
            with read_sealed_file(root_fd,name,managed=managed) as stream:
                before = os.fstat(stream.fileno())
                check_file_metadata(before,entry,device)
                if managed:
                    check_managed_file(name,before,image_sizes)
                entry[3] = hashlib.file_digest(stream,"sha256").hexdigest()
                after = os.fstat(stream.fileno())
                if managed:
                    check_managed_file(name,after,image_sizes)
                if (before.st_ctime_ns,before.st_mtime_ns)!=(after.st_ctime_ns,after.st_mtime_ns):
                    raise ValueError("sealed file changed during hash")
        check_sealed_metadata(root_fd,result,restored=restored)
        verify_named_volume(root,root_fd)
        if image_sizes:
            storage.require_detached(root)
    return result


def read_scope(rig):
    control = rig / "scope.json"
    if not stat.S_ISREG(control.lstat().st_mode):
        raise ValueError("missing isolated scope marker")
    scope = json.loads(control.read_text())
    if set(scope) != {"parent", "postgres", "case"} or not all(HEX.fullmatch(v) for v in scope.values()):
        raise ValueError("invalid scope marker")
    return scope


@contextmanager
def exclusive(rig):
    if (rig.resolve() != rig or rig.parent != Path("/tmp") or not rig.name.startswith("orca-pg16.")
            or rig.stat().st_uid != os.getuid() or stat.S_IMODE(rig.stat().st_mode) != 0o700):
        raise ValueError("use a new private local recovery fixture")
    descriptor = os.open(rig / ".recovery.lock", os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, "wb") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield read_scope(rig)


def child(rig, name):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,39}", name):
        raise ValueError("expected a simple fixture name")
    return rig / name


def exists(path):
    return path.exists() or path.is_symlink()


def check_sealed_metadata(root_fd, files, *, restored=False):
    expected = {name: (entry[:3] + [None] if entry[0] == "f" else entry) for name, entry in files.items()}
    if fd_manifest(root_fd, restored) != expected:
        raise ValueError("backup metadata differs from its sealed allowlist; no unlisted file content read")


@contextmanager
def read_sealed_file(root_fd, relative, *, managed=False):
    with storage.open_storage(relative, root_fd=root_fd, require_private=managed) as fd:
        with os.fdopen(os.dup(fd), "rb") as stream:
            yield stream


def check_managed_file(name, info, image_sizes):
    if name in image_sizes:
        storage.check_image(info,image_sizes[name])
    else:
        storage.check_receipt(info)


def read_sealed_volume(source, files, *, destination=None, restored=False):
    """Validate the sealed tree before any source content read, then read only listed files."""
    report = {"scope": "sealed-full-volume", "files": 0, "bytes": 0, "areas": {}}
    directories = [(name, entry[1]) for name, entry in sorted(files.items()) if entry[0] == "d"]
    with storage.open_storage(source, is_directory=True) as root_fd:
        check_sealed_metadata(root_fd, files, restored=restored)
        device = os.fstat(root_fd).st_dev
        image_sizes=storage.cold_check(root_fd,files)
        if image_sizes:
            storage.require_detached(source)
        if destination is not None:
            destination.mkdir(mode=0o700)
            for name, _mode in directories:
                (destination / name).mkdir(mode=0o700)
        for name, entry in sorted(files.items()):
            if entry[0] == "d":
                continue
            _kind, mode, size, expected = entry
            target = destination / name if destination is not None else None
            managed=storage.ANCHOR in files and storage.managed_cold_path(name)
            with read_sealed_file(root_fd, name, managed=managed) as stream:
                before = os.fstat(stream.fileno())
                check_file_metadata(before,entry,device)
                if managed:
                    check_managed_file(name,before,image_sizes)
                checksum = hashlib.sha256()
                remaining = size
                with (target.open("xb") if target is not None else nullcontext()) as output:
                    while remaining:
                        data = stream.read(min(remaining, 1024 * 1024))
                        if not data:
                            raise ValueError("sealed file ended before its recorded size")
                        checksum.update(data)
                        if output is not None:
                            output.write(data)
                        remaining -= len(data)
                after = os.fstat(stream.fileno())
                if managed:
                    check_managed_file(name,after,image_sizes)
                if ((before.st_mtime_ns, before.st_ctime_ns) != (after.st_mtime_ns, after.st_ctime_ns)
                        or checksum.hexdigest() != expected):
                    raise ValueError("sealed file changed or differs from its digest")
            if target is not None:
                target.chmod(mode)
                os.utime(target, ns=(before.st_atime_ns, before.st_mtime_ns))
            parts = Path(name).parts
            area = "pgdata" if parts[0] == "pgdata" else "/".join(parts[:2])
            counts = report["areas"].setdefault(area, {"files": 0, "bytes": 0})
            counts["files"] += 1
            counts["bytes"] += size
            report["files"] += 1
            report["bytes"] += size
        check_sealed_metadata(root_fd, files, restored=restored)
        storage.cold_check(root_fd,files)
        verify_named_volume(source,root_fd)
        if image_sizes:
            storage.require_detached(source)
    if destination is not None:
        for name, mode in reversed(directories):
            (destination / name).chmod(mode)
    return report


def copy_and_check(source, destination, files, *, restored=False):
    report = read_sealed_volume(source, files, destination=destination, restored=restored)
    read_sealed_volume(destination, files)
    return report


def encode(metadata):
    return (json.dumps(metadata, sort_keys=True, separators=(",", ":")) + "\n").encode()


def import_path(receipt):
    if not HEX.fullmatch(receipt["workbench"]) or not re.fullmatch(
        r"v[1-9][0-9]*-[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.txt", receipt["filename"]
    ):
        raise ValueError("invalid import path in sealed receipt")
    return Path("workspace/in") / receipt["workbench"] / receipt["filename"]


def directory_identity(path):
    entry = path.lstat()
    if not stat.S_ISDIR(entry.st_mode):
        raise ValueError("restore directory is unavailable")
    return [str(entry.st_dev), str(entry.st_ino)]


def object_identity(root, receipt):
    relative = import_path(receipt)
    for parent in relative.parents:
        directory_identity(root / parent)
    file = root / relative
    if not stat.S_ISREG(file.lstat().st_mode):
        raise ValueError("import entry is unavailable")
    fd = os.open(file, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "rb") as stream:
        before = os.fstat(stream.fileno())
        size = receipt["size"]
        if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 <= size <= 65536
                or before.st_size != size):
            raise ValueError("import object attributes changed")
        contents = stream.read(size + 1)
        after = file.lstat()
        observed = (before.st_dev, before.st_ino, before.st_ctime_ns, before.st_mtime_ns)
        if (observed != (after.st_dev, after.st_ino, after.st_ctime_ns, after.st_mtime_ns)
                or len(contents) != size or hashlib.sha256(contents).hexdigest() != receipt["digest"]):
            raise ValueError("import object bytes or identity changed")
        return [str(v) for v in observed]


def captured_imports(source, receipts):
    proved, skipped = [], []
    for receipt in receipts:
        disposition = receipt.get("disposition", "eligible")
        if disposition == "eligible":
            try:
                recorded = object_identity(source, receipt)
            except FileNotFoundError:
                disposition = "source_object_missing"
            except ValueError:
                disposition = "source_object_unverified"
            else:
                if recorded[:2] == [receipt["old_dev"], receipt["old_ino"]]:
                    proved.append(receipt)
                    continue
                disposition = "source_object_identity_changed"
        skipped.append({"id": receipt["id"], "disposition": disposition})
    return proved, skipped


def publish_seal(stage, destination, document):
    index = stage / "manifest.json"
    index.write_bytes(encode(document))
    index_pin = digest(index)
    destination.mkdir(mode=0o700)
    try:
        (stage / "volumes").rename(destination / "volumes")
        index.rename(destination / "manifest.json")
    except OSError:
        shutil.rmtree(destination)
        raise
    return index_pin


def seal_volume(source, destination, scope, authority, receipts=None, cluster=None, *, inventory=None, restored=False,
                source_material=None, migration=None):
    if exists(destination):
        raise ValueError("snapshot destination already exists")
    files = volume_manifest(source, restored=restored)
    proven = captured_imports(source, receipts) if receipts is not None else None
    if inventory is not None and (proven is None or proven[1]):
        raise ValueError("complete qualified receipt inventory is required to seal the source volume")
    with tempfile.TemporaryDirectory(dir=destination.parent, prefix=".capture-") as temporary:
        stage = Path(temporary)
        copy_and_check(source, stage / "volumes", files, restored=restored)
        document = {"scope": scope, "authority": authority, "files": files}
        if receipts is not None:
            if captured_imports(source, receipts) != proven:
                raise ValueError("source import identity changed during capture")
            document["cluster"] = cluster
            document["receipts"], document["skipped"] = proven
        if inventory is not None:
            document["sourceProjectInventory"] = inventory
        if source_material is not None:
            document["sourceMaterial"] = source_material
        if migration is not None:
            document["migration"] = migration
        return publish_seal(stage, destination, document)


def capture(rig, source_name, snapshot_name, authority, receipts=None, cluster=None):
    with exclusive(rig) as scope:
        return seal_volume(child(rig, source_name), child(rig, snapshot_name), scope, authority, receipts, cluster)


def sealed_snapshot(snapshot, scope, authority, expected):
    index = snapshot / "manifest.json"
    if snapshot.is_symlink() or index.is_symlink() or digest(index) != expected:
        raise ValueError("snapshot manifest digest mismatch")
    info = json.loads(index.read_text())
    if info.get("scope") != scope or info.get("authority") != authority:
        raise ValueError("snapshot scope or current authority differs")
    return info


def roots_of(volume):
    return [directory_identity(volume / p) for p in (".", "pgdata", "workspace")]


def restore(rig, snapshot_name, target_name, current_authority, expected):
    with exclusive(rig) as scope:
        snapshot, target = child(rig, snapshot_name), child(rig, target_name)
        info = sealed_snapshot(snapshot, scope, current_authority, expected)
        source = snapshot / "volumes"
        files = info["files"]
        record_bound = "cluster" in info
        if exists(target):
            try:
                read_sealed_volume(source, files)
            except ValueError as error:
                raise ValueError(f"snapshot data digest mismatch: {error}") from error
            if target.is_symlink() or volume_manifest(target, restored=record_bound) != files:
                raise ValueError("target has different data, preserve it")
            if record_bound:
                record = restore_record(target, target_name, info, expected)
                verify_record(target, record, info, expected, digest(target / RESTORE_RECORD))
            return "unchanged"
        with tempfile.TemporaryDirectory(dir=rig, prefix=".restore-") as staging:
            volume = Path(staging) / "volumes"
            try:
                copy_and_check(source, volume, files)
            except ValueError as error:
                raise ValueError(f"snapshot data digest mismatch: {error}") from error
            if record_bound:
                record = restore_record(volume, target_name, info, expected)
                with (volume / RESTORE_RECORD).open("xb") as stream:
                    os.fchmod(stream.fileno(), 0o600)
                    stream.write(encode(record))
                    stream.flush()
                    os.fsync(stream.fileno())
            volume.rename(target)
        return "restored"


def restore_record(volume, name, info, manifest):
    return {"snapshot": manifest, "scope": info["scope"], "authority": info["authority"],
            "cluster": info["cluster"], "target": name, "roots": roots_of(volume),
            "objects": {row["id"]: object_identity(volume, row) for row in info["receipts"]}}


def verify_record(target, observed, info, snapshot_hash, proof_hash):
    path = target / RESTORE_RECORD
    try:
        entry = path.lstat()
    except FileNotFoundError as error:
        raise ValueError("restore record missing") from error
    if (not stat.S_ISREG(entry.st_mode) or entry.st_nlink != 1 or
            entry.st_uid != os.getuid() or stat.S_IMODE(entry.st_mode) != 0o600 or
            digest(path) != proof_hash or path.read_bytes() != encode(observed)):
        raise ValueError("restore record missing, altered or bound to a different volume")
    return {"snapshot": snapshot_hash, "proof": proof_hash, "cluster": info["cluster"],
            "receipts": [dict(row, new_dev=observed["objects"][row["id"]][0],
                              new_ino=observed["objects"][row["id"]][1]) for row in info["receipts"]]}


def verified_plan(rig, scope, snapshot_name, target_name, authority, manifest, proof, cluster):
    info = sealed_snapshot(child(rig, snapshot_name), scope, authority, manifest)
    if info.get("cluster") != cluster or "receipts" not in info:
        raise ValueError("no verified import lineage for this PostgreSQL cluster")
    target = child(rig, target_name)
    record = restore_record(target, target_name, info, manifest)
    return verify_record(target, record, info, manifest, proof)


def rebind_plan(rig, snapshot_name, target_name, authority, manifest, proof, cluster, *, stopped=False):
    with exclusive(rig) as scope:
        if stopped and exists(child(rig, target_name) / "pgdata/postmaster.pid"):
            raise ValueError("prepare the independent restoration plan before PostgreSQL starts")
        return verified_plan(rig, scope, snapshot_name, target_name, authority, manifest, proof, cluster)


def apply_plan(rig, snapshot_name, target_name, authority, manifest, proof, cluster, plan_pin, command):
    """Hold the fixture lock through commit and check object identity on both sides of SQL."""
    with exclusive(rig) as scope:
        def observe():
            return verified_plan(rig, scope, snapshot_name, target_name, authority, manifest, proof, cluster)

        plan = observe()
        if hashlib.sha256(encode(plan)).hexdigest() != plan_pin:
            raise ValueError("prepared plan differs from the independent control pin")

        # The controller supplies the dedicated maintenance socket/pinned image.
        # psql stays in one transaction while workspace identity is rechecked.
        with subprocess.Popen([*command, "-v", "verified_plan=" + encode(plan).decode().strip()],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
                              start_new_session=True) as db:
            timeout = Timer(20, os.killpg, args=(db.pid, signal.SIGKILL))
            timeout.start()
            try:
                db.stdin.write("BEGIN ISOLATION LEVEL READ COMMITTED;\n"
                               "SET LOCAL statement_timeout='5s'; SET LOCAL lock_timeout='500ms';\n"
                               "SET LOCAL idle_in_transaction_session_timeout='15s';\n"
                               "SELECT receipt_id,disposition FROM team.rebind_restored_imports(:'verified_plan'::jsonb);\n"
                               "\\echo receipt-checkpoint\n")
                db.stdin.flush()
                result = []
                for line in db.stdout:
                    if line.rstrip() == "receipt-checkpoint":
                        break
                    result.append(line.rstrip())
                else:
                    raise ValueError("database declined receipt maintenance before commit")
                if observe() != plan:
                    raise ValueError("workspace changed before receipt commit")
                db.stdin.write("COMMIT;\n")
                db.stdin.close()
                if db.wait():
                    raise ValueError("receipt commit unconfirmed; reconcile with the same pinned plan")
            except BaseException:
                if not db.stdin.closed:
                    db.stdin.close()  # EOF rolls back an open transaction.
                raise
            finally:
                timeout.cancel()
        return result


def hex_digest(value):
    if not HEX.fullmatch(value):
        raise argparse.ArgumentTypeError("expected SHA-256")
    return value


if __name__ == "__main__":
    if Path(__file__).name == "cold_volume.py":
        raise SystemExit("Use pg_offline.py with an approved whole-volume plan for product recovery.")
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_subparsers(dest="action", required=True)
    for command in ("capture", "restore", "plan", "prepare", "apply"):
        sub = action.add_parser(command)
        sub.add_argument("rig", type=Path)
        sub.add_argument("source")
        sub.add_argument("destination")
        sub.add_argument("authority", type=hex_digest)
        if command != "capture":
            sub.add_argument("manifest", type=hex_digest)
        if command == "capture":
            sub.add_argument("--receipts", type=Path)
            sub.add_argument("--cluster")
        if command in ("plan", "prepare", "apply"):
            sub.add_argument("proof", type=hex_digest)
            sub.add_argument("cluster")
        if command == "apply":
            sub.add_argument("plan_pin", type=hex_digest)
            sub.add_argument("psql", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    try:
        parameters = (args.rig, args.source, args.destination, args.authority)
        if args.action == "capture":
            if bool(args.receipts) != bool(args.cluster):
                raise ValueError("receipt inventory and cluster identity must be supplied together")
            if args.cluster and not re.fullmatch(r"[0-9]{1,20}", args.cluster):
                raise ValueError("invalid PostgreSQL system identifier")
            receipts = json.loads(args.receipts.read_text()) if args.receipts else None
            print(capture(*parameters, receipts, args.cluster))
        elif args.action == "restore":
            print(restore(*parameters, args.manifest))
        elif args.action in ("plan", "prepare"):
            plan = rebind_plan(*parameters, args.manifest, args.proof, args.cluster, stopped=args.action == "prepare")
            print(encode(plan).decode().strip())
        else:
            rows = apply_plan(*parameters, args.manifest, args.proof, args.cluster, args.plan_pin, args.psql)
            for row in rows:
                print(row)
    except (ValueError, OSError) as error:
        parser.exit(1, f"Cold recovery refused: {str(error)}\n")
