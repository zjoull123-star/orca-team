"""Remove only a stopped Orca Team runtime, preserving all installation data."""
import argparse
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys

import pg_offline as gate


MARKER = ".team-uninstalled.json"
STAGED = ".team-runtime-uninstall"
FORMAT = "orca-team-uninstall-v1"


def mounted_inside(root):
    # Linux mountinfo uses octal escapes for spaces, backslashes and line breaks.
    for line in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = Path(re.sub(r"\\([0-7]{3})", lambda match: chr(int(match[1], 8)), line.split()[4]))
        if mount.is_relative_to(root):
            return True
    return False


def verify_engine_stopped(docker, target):
    scope = sha256(os.fsencode(target)).hexdigest()
    native = sha256(os.fsencode(target/"volumes/workspace/state/native")).hexdigest()
    filters = {"orca-team.pg-offline":scope, "orca-team.personal.scope":native, "orca-team.public.scope":scope}
    for label, value in filters.items():
        gate.require(not docker.call("ps", "-aq", "--filter", f"label={label}={value}").stdout.strip(),
                     "a product container remains; use normal stop or managed cleanup first")
    containers = docker.call("ps","-aq","--no-trunc").stdout.splitlines()
    for cid in containers:
        gate.require(gate.HEX.fullmatch(cid), "unrecognized container identifier")
        mounts = json.loads(docker.call("inspect", "--type", "container", "--format", "{{json .Mounts}}", cid).stdout)
        for mount in mounts:
            if mount["Type"] != "bind":
                continue
            source = Path(mount["Source"]).resolve()
            gate.require(not (source.is_relative_to(target) or target.is_relative_to(source)),
                         "a container bind overlaps this installation; stop and verify its owner before proceeding")


def runtime_identity(root):
    st = root.lstat()
    gate.require(stat.S_ISDIR(st.st_mode) and st.st_uid == os.getuid() and not mounted_inside(root),
                 "runtime is not an owned, unmounted directory")
    return [st.st_dev, st.st_ino]


def write_marker(path, record):
    # Write the ownership proof before renaming. An interrupted marker write
    # fails closed and leaves the original committed runtime untouched.
    with path.open("xb") as stream:
        stream.write(gate.canonical(record))
        stream.flush()
        os.fsync(stream.fileno())
    fd = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def uninstall(program, target, apply, docker, *, rollback=None):
    gate.directory(target.parent)
    gate.directory(target)
    gate.require(not target.is_relative_to(program) and not program.is_relative_to(target),
                 "run from the separately delivered package")
    receipt = target/"restore.json"
    runtime, staged, marker = target/"runtime", target/STAGED, target/MARKER
    with ExitStack() as leases:
        if rollback is not None:
            current = gate.path(rollback.current)
            gate.require_separate(current, target)
            leases.enter_context(gate.runtime_lease(current))
        leases.enter_context(gate.runtime_lease(target))
        evidence = {}
        if rollback is not None:
            _, pair, _, _, _, stop_digest = gate.checked_rollback_stop(rollback)
            gate.require((pair["releaseSha256"], pair["teamImage"]) ==
                         (gate.A28_REFERENCE_RELEASE, gate.A28_REFERENCE_IMAGE),
                         "uninstall requires the pinned managed rollback material")
            release = pair["releaseSha256"]
            evidence["rollbackStopSha256"] = stop_digest
        else:
            gate.require(not os.path.lexists(target/gate.ROLLBACK_STATE),
                         "supply the original approved rollback plan and stopped current installation")
            release = gate.digest(program/"SHA256.json")
        meta = gate.JSON_file(receipt)
        gate.require(meta["format"] == gate.FORMAT and meta.get("teamImage") and meta["releaseSha256"] == release
                     and gate.valid_database(meta["database"],meta["organization"]),
                     "provide the package matching this installed Team runtime")
        gate.require(not os.path.lexists(target/"volumes/pgdata/postmaster.pid"),
                     "PostgreSQL shutdown state is not confirmed")
        verify_engine_stopped(docker,target)
        expected_record = {"format": FORMAT, "receiptSha256": gate.digest(receipt), **evidence}
        if os.path.lexists(marker):
            record = gate.JSON_file(marker)
            gate.require(isinstance(record, dict) and set(record) == {*expected_record, "runtimeIdentity"}
                         and all(record[key] == value for key, value in expected_record.items()),
                         "uninstall record differs")
        else:
            gate.require(not os.path.lexists(staged), "unowned uninstall staging path exists")
            identity = runtime_identity(runtime)
            if rollback is not None:
                gate.require_legacy_reference(pair, gate.select_program(runtime, pair))
            else:
                gate.validate_payload(runtime, release)
            record = {**expected_record, "runtimeIdentity": identity}
        if os.path.lexists(runtime):
            gate.require(not os.path.lexists(staged) and runtime_identity(runtime) == record["runtimeIdentity"],
                         "runtime ownership changed or removal is unresolved")
        if os.path.lexists(staged):
            gate.require(runtime_identity(staged) == record["runtimeIdentity"], "uninstall staging ownership changed")
        if apply:
            if not os.path.lexists(marker):
                write_marker(marker, record)
            if os.path.lexists(runtime):
                if rollback is not None:
                    gate.require_legacy_reference(pair, gate.select_program(runtime, pair))
                runtime.rename(staged)
            if os.path.lexists(staged):
                gate.require(runtime_identity(staged) == record["runtimeIdentity"], "uninstall staging ownership changed")
                shutil.rmtree(staged)
        return {"runtimeRemoved": not os.path.lexists(runtime) and not os.path.lexists(staged),
                "dataPreserved":True, "volumesOrImagesRemoved":False, "preview":not apply}


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target",type=Path,required=True)
    parser.add_argument("--apply", action="store_true", help="remove the verified program only after checking the preview")
    parser.add_argument("--current", type=Path, help="stopped current installation bound by a managed rollback")
    parser.add_argument("--plan", type=Path, help="original approved managed rollback plan")
    parser.add_argument("--plan-sha256", help="original approved plan digest")
    parser.add_argument("--failed-export", type=Path, help="original approved rollback export, if required")
    args = parser.parse_args()
    try:
        gate.require(os.getuid() != 0, "run as the installation owner")
        requested = any((args.current, args.plan, args.plan_sha256, args.failed_export))
        gate.require(not requested or all((args.current,args.plan,args.plan_sha256)),
                     "managed rollback uninstall requires --current, --plan and --plan-sha256")
        args.slot = "rollback"
        result = uninstall(Path(__file__).resolve().parents[1], gate.path(args.target), args.apply,
                           gate.Docker({"HOME":"/nonexistent","PATH":"/usr/bin:/bin","LANG":"C.UTF-8"}),
                           rollback=args if requested else None)
        print(json.dumps(result,sort_keys=True))
    except (ValueError, OSError, TypeError, KeyError, gate.subprocess.SubprocessError) as error:
        parser.exit(1, f"Team uninstall blocked. {error if isinstance(error, ValueError) else 'Check the stopped installation and its dedicated engine.'}\n")


if __name__ == "__main__":
    main()
