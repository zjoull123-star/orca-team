"""Prepare and install a first-use Team deployment, without a source installation."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
from tempfile import mkdtemp
from uuid import uuid4

import pg_offline as gate
from pg_candidate import PENDING_APPROVAL, pinned_images, upstream_lock

PLAN_FORMAT = "orca-team-first-install-v1"
SCHEMAS = ("schema portal workbench personal-workbench personal-provision project-board project-provision "
           "artifacts workbench-pairing artifact-maintenance workbench-pair-capacity artifact-retrieval "
           "threads public-execution public-execution-review artifact-receipt-restore member-invitations workbench-recovery workbench-device-link workbench-idle collaboration "
           "r2-public-input r2-accounts r2-code").split()
ROLES = ("team_web team_control team_identity team_portal team_workbench_worker "
         "team_artifact_worker team_artifact_queue team_artifact_processor team_public_ai_worker team_public_ai_quota").split()
NAME = re.compile(r"[a-z][a-z0-9_-]{2,63}")
IMAGE = re.compile(r"sha256:[a-f0-9]{64}")


def candidate(program):
    release = gate.digest(program / "SHA256.json")
    gate.validate_payload(program, release)
    manifest = gate.JSON_file(program / "SHA256.json")
    native = manifest.get("native")
    gate.require(native and upstream_lock(program, native), "the candidate needs its own verified upstream lock")
    return release


def load_plan(filename, expected):
    filename = gate.path(filename)
    gate.require(gate.digest(filename) == gate.pin(expected), "first-install plan digest differs from the approval")
    plan = gate.JSON_file(filename)
    gate.require(set(plan) == {"format", "database", "organization", "administrator", "candidate", "approval"}
                 and plan["format"] == PLAN_FORMAT, "invalid first-install plan")
    gate.require(gate.valid_database(plan["database"], plan["organization"]) and NAME.fullmatch(plan["administrator"]),
                 "invalid first-install identity")
    pair = plan["candidate"]
    gate.require(set(pair) == {"releaseSha256", "teamImage", "imagesJsonSha256", "imageArchiveSha256"}
                 and IMAGE.fullmatch(pair["teamImage"]), "invalid first-install candidate")
    for key in ("releaseSha256", "imagesJsonSha256", "imageArchiveSha256"):
        gate.pin(pair[key])
    approval = plan["approval"]
    gate.require(set(approval) == {"status", "reference"} and approval["status"] == "approved-local"
                 and isinstance(approval["reference"], str) and 0 < len(approval["reference"].strip()) <= 160,
                 "first installation requires the owner-approved plan for this candidate")
    return plan


def prepare(program, args):
    gate.require(gate.valid_database(args.database, args.organization) and NAME.fullmatch(args.administrator),
                 "invalid first-install database, organization or administrator")
    output = gate.path(args.output)
    gate.directory(output.parent)
    release = candidate(program)
    images = program.parent / "images"
    descriptor_pin = gate.digest(images / "images.json")
    descriptor = pinned_images(images, descriptor_pin, release)
    plan = {"format": PLAN_FORMAT, "database": args.database, "organization": args.organization,
            "administrator": args.administrator, "approval": PENDING_APPROVAL,
            "candidate": {"releaseSha256": release, "teamImage": descriptor["teamImage"],
                          "imagesJsonSha256": descriptor_pin, "imageArchiveSha256": descriptor["archiveSha256"]}}
    with output.open("xb") as stream:
        stream.write(gate.canonical(plan))
    return {"approval": "pending", "planSha256": gate.digest(output), "portalOpened": False}


def empty_target(target):
    gate.directory(target.parent)
    if os.path.lexists(target):
        gate.directory(target)
        gate.require(not any(target.iterdir()), "first installation requires an empty target; existing data preserved")


def hash_admin_password(program):
    gate.require(not sys.stdin.isatty(), "supply the administrator password on private stdin")
    password = sys.stdin.buffer.read(259)
    gate.require(len(password) <= 258, "invalid administrator password input")
    try:
        output = subprocess.run([program / "node/bin/node", "--input-type=module", "-e",
            r"""import {readFileSync} from 'node:fs';
               import {pathToFileURL} from 'node:url';
               const {passwordHash} = await import(pathToFileURL(process.argv[1]));
               console.log(passwordHash(readFileSync(0,'utf8').replace(/\r?\n$/, '')));""",
            program / "services/team-api/account-credentials.mjs"], input=password,
            capture_output=True, check=True, timeout=10, env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"})
    except subprocess.CalledProcessError:
        raise ValueError("administrator password is invalid") from None
    hashed = output.stdout.decode("ascii").strip()
    gate.require(re.fullmatch(r"[a-f0-9]{32}:[a-f0-9]{128}", hashed), "password hashing failed")
    return hashed


def receipt_setup(schemas):
    # The maintenance login is admitted only on the offline HBA. The runtime HBA never admits it.
    return """CREATE ROLE team_receipt_exec NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
CREATE ROLE team_receipt_operator LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS;
GRANT USAGE ON SCHEMA team TO team_receipt_exec,team_receipt_operator;
GRANT team_receipt_exec TO postgres WITH INHERIT TRUE, SET TRUE;
""" + (schemas / "artifact-receipt-maintenance.sql").read_text() + """
REVOKE team_receipt_exec FROM postgres;"""


def initialize(program, volume, control, label, plan, hashed):
    for name in ("pgdata", "workspace/work", "workspace/in", "workspace/out", "workspace/state/project-repositories"):
        (volume / name).mkdir(mode=0o700, parents=True)
    passwd = control / "init-passwd"
    passwd.write_text(f"root:x:0:0:root:/root:/bin/false\nteam-init:x:{os.getuid()}:{os.getgid()}::/tmp:/bin/false\n")
    socket = control / "socket"
    socket.mkdir(mode=0o700)
    with gate.docker_env(control) as env:
        docker = gate.Docker(env)
        pg, _ = gate.local_images(docker, plan["candidate"]["releaseSha256"], plan["candidate"]["teamImage"])
        docker.call("run", "--rm", "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL",
                    "--security-opt=no-new-privileges", "--tmpfs", "/tmp", "--user", f"{os.getuid()}:{os.getgid()}",
                    "--label", f"orca-team.pg-offline={label}",
                    "--mount", f"type=bind,source={volume / 'pgdata'},destination={gate.PGDATA}",
                    "--mount", f"type=bind,source={passwd},destination=/etc/passwd,readonly",
                    "--entrypoint", "/usr/lib/postgresql/17/bin/initdb", pg,
                    "-D", gate.PGDATA, "-A", "trust", "-U", "postgres", "--no-locale", "-E", "UTF8", timeout=90)
        database = plan["database"]
        try:
            server = docker.postgres(volume, socket, control, label, database, image=pg, maintenance=True)
            gate.require(docker.sql(server, "postgres", "SHOW server_version_num") == str(gate.PG_VERSION),
                         "local PostgreSQL version differs from the candidate")
            docker.sql(server, "postgres", f'CREATE DATABASE "{database}" TEMPLATE template0')
            docker.sql(server, database, "\n".join(
                f"CREATE ROLE {role} {'LOGIN' if role in gate.RUNTIME_ROLES else 'NOLOGIN'} "
                "NOINHERIT NOSUPERUSER NOBYPASSRLS;" for role in ROLES))
            schemas = program / "services/team-api/postgres"
            for name in SCHEMAS:
                docker.sql(server, database, (schemas / f"{name}.sql").read_text())
            docker.sql(server, database, receipt_setup(schemas))
            org, actor = uuid4(), uuid4()
            docker.sql(server, database, f"""BEGIN;
INSERT INTO team.portal_orgs VALUES('{org}', '{plan['organization']}');
INSERT INTO team.org_users(org, actor) VALUES('{org}', '{actor}');
INSERT INTO team.portal_accounts VALUES('{org}', '{actor}', '{plan['administrator']}', '{hashed}', true);
COMMIT;""")
        finally:
            docker.stop()
        gate.require(not docker.call("ps", "-aq", "--filter", f"label=orca-team.pg-offline={label}").stdout.strip(),
                     "first-install database container cleanup is unconfirmed")


def install(program, args):
    target = gate.path(args.target)
    empty_target(target)
    gate.require(not target.is_relative_to(program) and not program.is_relative_to(target),
                 "use a target separate from the package")
    plan = load_plan(args.plan, args.plan_sha256)
    pair = plan["candidate"]
    gate.require(candidate(program) == pair["releaseSha256"], "approved first-install program differs")
    images_file = program.parent / "images/images.json"
    gate.require(gate.digest(images_file) == pair["imagesJsonSha256"],
                 "approved first-install image descriptor differs")
    images = gate.JSON_file(images_file)
    gate.require((images["releaseSha256"], images["teamImage"], images["archiveSha256"], images["postgresImage"]) ==
                 (pair["releaseSha256"], pair["teamImage"], pair["imageArchiveSha256"], gate.PG_ID),
                 "approved first-install image binding differs")
    hashed = hash_admin_password(program)
    work = Path(mkdtemp(prefix=".orca-first-install.", dir=target.parent))
    stage, control = work / "installed", work / "control"
    try:
        stage.mkdir(mode=0o700)
        control.mkdir(mode=0o700)
        config = stage / "config"
        config.mkdir(mode=0o700)
        gate.tls_files(gate.path(args.tls_cert), gate.path(args.tls_key), config, native=True)
        runtime = stage / "runtime"
        shutil.copytree(program, runtime)
        gate.validate_payload(runtime, pair["releaseSha256"])
    except BaseException:
        shutil.rmtree(work)
        raise
    label = "first-" + sha256(os.fsencode(stage)).hexdigest()
    try:
        initialize(runtime, stage / "volumes", control, label, plan, hashed)
        receipt = {"format": gate.FORMAT, "installationMode": "first-install", "firstInstallPlanSha256": args.plan_sha256,
                   "releaseSha256": pair["releaseSha256"], "teamImage": pair["teamImage"],
                   "database": plan["database"], "organization": plan["organization"]}
        (stage / "restore.json").write_bytes(gate.canonical(receipt))
        empty_target(target)
        stage.rename(target)
    except BaseException:
        # A failed engine call can leave a container alive after its caller exits.
        # Preserve this independent staging directory for an operator to check.
        print(f"First-install staging preserved at {work} (owned container label {label}).", file=sys.stderr)
        raise
    shutil.rmtree(work)
    return {"installed": True, "initializationClosed": True, "portalOpened": False}


def start(program, args):
    target = gate.path(args.target)
    gate.directory(target)
    gate.require(program == target / "runtime", "run-first must use the installed runtime")
    plan = load_plan(args.plan, args.plan_sha256)
    pair = plan["candidate"]
    receipt = gate.JSON_file(target / "restore.json")
    expected = {"format": gate.FORMAT, "installationMode": "first-install", "firstInstallPlanSha256": args.plan_sha256,
                "releaseSha256": pair["releaseSha256"], "teamImage": pair["teamImage"],
                "database": plan["database"], "organization": plan["organization"]}
    gate.require(receipt == expected and candidate(program) == pair["releaseSha256"],
                 "installed first-use runtime differs from the approved plan")
    gate.run(program, argparse.Namespace(target=target, release_sha256=pair["releaseSha256"],
                                          member_qwen=args.member_qwen, account_recovery=args.account_recovery,
                                          project_git=args.project_git,
                                          public_provider=args.public_provider,
                                          public_provider_sha256=args.public_provider_sha256))


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    pending = commands.add_parser("prepare-first", help="prepare a first-install plan for separate owner approval")
    for name in ("database", "organization", "administrator", "output"):
        pending.add_argument("--" + name, required=True)
    installation = commands.add_parser("install-first", help="initialize the approved candidate in an empty target")
    startup = commands.add_parser("run-first", help="start an installed first-use deployment")
    for command in (installation, startup):
        for name in ("plan", "plan-sha256", "target"):
            command.add_argument("--" + name, required=True)
    for name in ("tls-cert", "tls-key"):
        installation.add_argument("--" + name, required=True)
    startup.add_argument("--account-recovery", action="store_true", help="enable local password rotation and isolated member re-enrolment")
    startup.add_argument("--project-git", action="store_true", help="enable managed task branches with independent review")
    startup.add_argument("--member-qwen", action="store_true", help="offer consent-based local edits for private project drafts")
    startup.add_argument("--public-provider", type=Path)
    startup.add_argument("--public-provider-sha256")
    args = parser.parse_args()
    program = Path(__file__).resolve().parents[1]
    try:
        gate.require(os.getuid() != 0, "run as the unprivileged installation owner")
        if args.command == "run-first":
            start(program, args)
        else:
            operation = prepare if args.command == "prepare-first" else install
            print(json.dumps(operation(program, args), sort_keys=True))
    except subprocess.CalledProcessError:
        parser.exit(1, "First install blocked. A local maintenance command failed.\n")
    except (ValueError, OSError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
        parser.exit(1, f"First install blocked. {error}\n")


if __name__ == "__main__":
    main()
