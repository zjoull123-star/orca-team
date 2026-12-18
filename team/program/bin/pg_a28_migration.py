"""Prepare an approved, independent physical clone of the pinned A28 PG source."""

import json
import os
import re
import stat
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

import cold_volume as cold


FORMAT = "orca-team-a28-pg-migration-v1"
PARENT_PACKAGE = "398a4ae9888c2f586f09e26ef449e3ad4a9fd1b0c7f34fdb1e59cd2a81ee8c02"
SCHEMAS = {
    "public-execution.sql": "3b8c15de5b0677626fd670d5b42be345bca5b2b371a62cffb2e6739682aa455d",
    "member-invitations.sql": "7a278f3c494aac70d0fa704d23413ce7c75fd8394811cc8258eb54b969bb4f99",
    "workbench-device-link.sql": "db3c553ef4549533922d27913bfa2717759a345514fcf685cc2064c1597a6e0d",
    "workbench-idle.sql": "314b2dd794946a5c285d660e58e54c18d1f942d1a2397c1b6e5fea31c1f3aed0",
}
OLD_SCHEMA = """SELECT to_regprocedure('team.ai_worker_next(uuid)') IS NOT NULL
 AND to_regprocedure('team.ai_worker_next(uuid,boolean)') IS NULL
 AND to_regprocedure('team.capture_receipt_inventory()') IS NOT NULL
 AND to_regclass('team.member_invites') IS NULL
 AND NOT EXISTS (SELECT FROM pg_attribute
                  WHERE attrelid='team.devices'::regclass AND attname='authenticated_device' AND NOT attisdropped)
 AND to_regprocedure('team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid)') IS NULL"""
TASKS = """SELECT count(*) || '|' || encode(sha256(convert_to(COALESCE(
    jsonb_agg(t ORDER BY t.org,t.project,t.id)::text,'[]'),'UTF8')),'hex') FROM team.project_tasks t"""


def migration_sql(gate, program):
    sql = {}
    for name, pin in SCHEMAS.items():
        data = (program/"services/team-api/postgres"/name).read_bytes()
        gate.require(sha256(data).hexdigest() == pin, "unsupported A28 migration SQL")
        sql[name] = data.decode()
    public = sql.pop("public-execution.sql")
    start = public.index("CREATE FUNCTION team.ai_worker_next(p_claim uuid,p_single_slot boolean)")
    end = public.index("CREATE FUNCTION team.ai_worker_gate", start)
    public = public[start:end].replace("CREATE FUNCTION team.ai_worker_next(p_claim uuid)\n",
                                      "CREATE OR REPLACE FUNCTION team.ai_worker_next(p_claim uuid)\n")
    statements = ["BEGIN;", "SET LOCAL lock_timeout='4s';", "SET LOCAL statement_timeout='25s';", public,
                  """GRANT CREATE ON SCHEMA team TO team_identity;
ALTER FUNCTION team.ai_worker_next(uuid,boolean) OWNER TO team_identity;
REVOKE CREATE ON SCHEMA team FROM team_identity;
REVOKE ALL ON FUNCTION team.ai_worker_next(uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION team.ai_worker_next(uuid,boolean) TO team_public_ai_worker;"""]
    for script in sql.values():
        start = script.index("\nBEGIN;\n") + len("\nBEGIN;\n")
        gate.require(script.rstrip().endswith("COMMIT;"), "unexpected migration transaction boundary")
        statements.append(script.rstrip()[:-len("COMMIT;")][start:])
    return "\n".join([*statements, "COMMIT;"])


def material(pair):
    return {key: pair[key] for key in ("releaseSha256", "teamImage")}


def read_plan(gate, filename, pin):
    with gate.workbench_storage.open_storage(gate.path(filename)) as fd:
        mode = os.fstat(fd)
        gate.require(stat.S_ISREG(mode.st_mode) and mode.st_uid == os.getuid()
                     and not mode.st_mode & 0o077, "migration plan must be owner-private")
        with os.fdopen(os.dup(fd), "rb") as stream:
            raw = stream.read()
    gate.require(sha256(raw).hexdigest() == gate.pin(pin), "migration plan digest differs")
    plan = json.loads(raw)
    gate.require(set(plan) == {"format","parentPackageSha256","database","organization","source","candidate","approval"}
                 and plan["format"] == FORMAT and plan["parentPackageSha256"] == PARENT_PACKAGE
                 and gate.valid_database(plan["database"], plan["organization"]),
                 "unsupported A28 migration plan")
    approval = plan["approval"]
    gate.require(set(approval) == {"status","reference"} and approval["status"] == "approved-local"
                 and isinstance(approval["reference"], str) and 0 < len(approval["reference"].strip()) <= 160,
                 "A28 migration requires original local approval")
    source, candidate = plan["source"], plan["candidate"]
    gate.require(set(source) == {"releaseSha256","teamImage","backupSha256","restoreSha256","volumeScope","components"}
                 and material(source) == {"releaseSha256":gate.A28_REFERENCE_RELEASE,
                                          "teamImage":gate.A28_REFERENCE_IMAGE},
                 "A28 source must be the pinned PostgreSQL reference")
    gate.require(set(candidate) == {"releaseSha256","teamImage"} and
                 candidate["releaseSha256"] != source["releaseSha256"] and
                 candidate["teamImage"] != source["teamImage"] and
                 re.fullmatch(r"sha256:[a-f0-9]{64}",candidate["teamImage"]), "invalid A28 candidate material")
    for value in (source["backupSha256"], source["restoreSha256"], candidate["releaseSha256"]):
        gate.pin(value)
    return plan, gate.approved_scope(plan, source)


def copy_and_migrate(gate, db, org, info, source, volume, pin, scope, script):
    files = info["files"]
    gate.workbench_storage.cold_ready(source, files)
    cold.copy_and_check(source, volume, files)
    proof = volume/cold.RESTORE_RECORD
    proof.write_bytes(gate.canonical(cold.restore_record(volume, "volumes", info, pin)))
    record = gate.JSON_file(proof)
    proof_hash = gate.digest(proof)
    rebind = cold.verify_record(volume, record, info, pin, proof_hash)
    expected = info["authority"], info["cluster"], info["sourceProjectInventory"]
    label = sha256(os.fsencode(volume)).hexdigest() + "-a28-migration"
    with gate.private_postgres(volume, label, db) as (docker, cid, _):
        gate.require(gate.observed_source(docker, cid, db, org) == expected
                     and docker.sql(cid, db, OLD_SCHEMA) == "t",
                     "the clone does not match the stopped reference schema and authority")
        tasks = docker.sql(cid, db, TASKS)
        gate.reconcile_receipts(docker, cid, db, rebind, info["receipts"])
        docker.sql(cid, db, script)
        gate.require(gate.observed_source(docker, cid, db, org) == expected
                     and gate.verify_catalog(docker, cid, db, org, scope, expected[2]) == expected[2]
                     and docker.sql(cid, db, TASKS) == tasks,
                     "migration changed source authority, approved scope or task rows")
        cold.verify_record(volume, cold.restore_record(volume, "volumes", info, pin), info, pin, proof_hash)
        with gate.fenced_receipt_logins(docker, cid, db):
            migrated = json.loads(docker.sql(cid, db, "SELECT team.capture_receipt_inventory()",
                                             role="team_receipt_operator"))
    receipts = [dict(row, old_dev=record["objects"][row["id"]][0], old_ino=record["objects"][row["id"]][1])
                for row in info["receipts"]]
    gate.require(migrated == [dict(row, disposition="eligible") for row in receipts]
                 and not os.path.lexists(volume/"pgdata/postmaster.pid"),
                 "migrated receipts or PostgreSQL shutdown cannot be confirmed")
    return receipts


def prepare(gate, program, args):
    plan, scope = read_plan(gate, args.plan, args.plan_sha256)
    source, candidate = plan["source"], plan["candidate"]
    db, org = plan["database"], plan["organization"]
    gate.validate_payload(program, candidate["releaseSha256"])
    script = migration_sql(gate, program)
    current, backup, output = map(gate.path, (args.current, args.backup, args.target))
    gate.directory(output.parent)
    gate.require(not os.path.lexists(output), "migration output must be new")
    for a, b in ((current,backup),(output,current),(output,backup),(output,program),(current,program),(backup,program)):
        gate.require_separate(a,b)
    pin = source["backupSha256"]
    info = gate.backup_index(backup, pin)
    inventory = gate.sealed_inventory(info, database=db, organization=org, scope=scope, required=True)
    gate.require(info.get("sourceMaterial") == material(source) and info.get("skipped") == []
                 and isinstance(info.get("receipts"), list) and info["scope"]["postgres"] == gate.PG_DIGEST
                 and info["scope"]["parent"] == gate.PARENT
                 and gate.HEX.fullmatch(info["scope"]["case"]), "migration requires a complete seal from the pinned source")
    gate.pin(info["authority"])
    gate.require(re.fullmatch(r"[0-9]{1,20}", info["cluster"]), "invalid source cluster")
    with gate.runtime_lease(current), TemporaryDirectory(dir=output.parent, prefix=".a28-migrate.") as name:
        receipt = gate.path(current/"restore.json")
        gate.require(gate.digest(receipt) == source["restoreSha256"]
                     and material(gate.JSON_file(receipt)) == material(source), "source installation receipt differs")
        gate.require_legacy_reference(source, gate.select_program(gate.path(current/"runtime"), source))
        with gate.recovery_attempt(current, output):
            gate.verify_current_authority(current, plan, info["authority"], info["cluster"])
            # Verify the exact candidate image locally, without launching the gateway.
            with gate.control_directory(prefix="a28-pin.") as control, gate.docker_env(Path(control)) as env:
                gate.local_images(gate.Docker(env), candidate["releaseSha256"], candidate["teamImage"])
            volume = Path(name)/"clone"
            receipts = copy_and_migrate(gate, db, org, info, backup/"volumes", volume, pin, scope, script)
        gate.require(gate.digest(receipt) == source["restoreSha256"]
                     and gate.digest(backup/"manifest.json") == pin, "source receipt or seal changed during migration")
        # Publish an independent seal only after clean stop and full verification.
        lineage = {"format":FORMAT,"sourceBackupSha256":pin,"migrationPlanSha256":args.plan_sha256,
                   "sourceMaterial":material(source),"candidateMaterial":candidate}
        result = cold.seal_volume(volume, output, info["scope"], info["authority"], receipts, info["cluster"],
                                  inventory=inventory, restored=True, source_material=candidate, migration=lineage)
    return {"candidateBackupSha256":result,"rollbackBackupSha256":pin,"projects":len(inventory["projects"]),
            "receipts":len(receipts),"approval":"pending","portalOpened":False}


def verify_pair(gate, plan, manifest):
    lineage = manifest.get("migration")
    if lineage is None:
        gate.require(material(plan["rollback"]) != {"releaseSha256":gate.A28_REFERENCE_RELEASE,
                                                     "teamImage":gate.A28_REFERENCE_IMAGE},
                     "the pinned A28 upgrade requires its approved migrated candidate seal")
        return
    gate.require(set(lineage) == {"format","sourceBackupSha256","migrationPlanSha256","sourceMaterial","candidateMaterial"}
                 and lineage["format"] == FORMAT
                 and lineage["sourceBackupSha256"] == plan["rollback"]["backupSha256"]
                 and lineage["sourceMaterial"] == material(plan["rollback"])
                 and lineage["candidateMaterial"] == manifest["sourceMaterial"] == material(plan["candidate"]),
                 "the migrated candidate and original rollback seal are not the approved A28 pair")
    gate.pin(lineage["migrationPlanSha256"])
