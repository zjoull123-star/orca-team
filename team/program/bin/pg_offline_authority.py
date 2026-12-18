"""Export stopped Team authority and verify it against an owner-pinned recovery plan."""
from datetime import datetime, timezone
from hashlib import sha256
import json
import os
import re
import stat

from pg_restore_scope import project_set

FORMAT = "orca-team-offline-authority-v1"
UTC_TIME = "%Y-%m-%dT%H:%M:%SZ"
UUID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
REVOCATIONS = """
SELECT jsonb_build_object(
 'disabledAccounts', coalesce((SELECT jsonb_agg(actor ORDER BY actor)
   FROM team.org_users WHERE NOT enabled), '[]'::jsonb),
 'revokedProjectMemberships', coalesce((SELECT jsonb_agg(jsonb_build_object('project',space,'actor',actor)
   ORDER BY space,actor) FROM team.memberships m JOIN team.portal_projects p ON (p.org,p.id)=(m.org,m.space)
   WHERE m.role='revoked'), '[]'::jsonb));
"""


def epoch(value):
    if not isinstance(value, str):
        raise ValueError("authority timestamps must use UTC with whole seconds")
    parsed = datetime.strptime(value, UTC_TIME).replace(tzinfo=timezone.utc)
    if parsed.strftime(UTC_TIME) != value:
        raise ValueError("authority timestamps must use UTC with whole seconds")
    return parsed.timestamp()


def validate_pin(gate, descriptor):
    gate.scope_check(isinstance(descriptor, dict) and set(descriptor) == {"recordSha256", "validUntil"},
                     "Offline authority needs a separately approved record digest and validity time")
    gate.pin(descriptor["recordSha256"])
    epoch(descriptor["validUntil"])


def load_record(gate, filename, expected):
    file = gate.path(filename)
    info = file.lstat()
    gate.scope_check(stat.S_ISREG(info.st_mode) and 0 < info.st_size <= 16 * 1024 * 1024,
                     "Offline authority must be a bounded regular record file")
    with file.open("rb") as stream:
        raw = stream.read(16 * 1024 * 1024 + 1)
    gate.scope_check(len(raw) <= 16 * 1024 * 1024, "Offline authority record exceeds its size limit")
    gate.scope_check(sha256(raw).hexdigest() == gate.pin(expected), "Offline authority record digest differs")
    record = json.loads(raw)
    gate.scope_check(isinstance(record, dict) and set(record) == {
        "format","capturedAt","sourceMaterial","cluster","authoritySha256","sourceProjectInventory",
        "revocations","quiescent"}, "Offline authority record is incomplete")
    gate.scope_check(record["format"] == FORMAT and record["quiescent"] is True and
                     re.fullmatch(r"[0-9]{1,20}", record["cluster"]), "Offline authority identity is invalid")
    gate.pin(record["authoritySha256"])
    epoch(record["capturedAt"])
    revocations = record["revocations"]
    gate.scope_check(isinstance(revocations, dict) and set(revocations) == {
        "disabledAccounts", "revokedProjectMemberships"}, "Offline authority revocation evidence is incomplete")
    project_set(revocations["disabledAccounts"])
    memberships = revocations["revokedProjectMemberships"]
    gate.scope_check(isinstance(memberships, list) and all(isinstance(row, dict) and set(row) == {"project","actor"}
                     and UUID.fullmatch(row["project"]) and UUID.fullmatch(row["actor"]) for row in memberships),
                     "Offline authority membership evidence is invalid")
    gate.scope_check(len({(row["project"],row["actor"]) for row in memberships}) == len(memberships),
                     "Offline authority membership evidence contains duplicates")
    return record


def checked_record(gate, plan, pair, filename, *, scope=None, manifest=None, expected=None, cluster=None):
    descriptor = plan.get("offlineAuthority")
    if descriptor is None:
        gate.scope_check(filename is None, "Offline authority requires an owner-approved recovery record")
        return None
    gate.scope_check(filename is not None, "The approved offline authority record is required")
    validate_pin(gate, descriptor)
    record = load_record(gate, filename, descriptor["recordSha256"])
    deadline = epoch(descriptor["validUntil"])
    gate.scope_check(epoch(record["capturedAt"]) <= datetime.now(timezone.utc).timestamp() < deadline,
                     "Offline authority is expired or its capture time is in the future")
    material = {key:pair[key] for key in ("releaseSha256", "teamImage")}
    gate.scope_check(record["sourceMaterial"] == material, "Offline authority belongs to another release")
    inventory = gate.sealed_inventory(record, database=plan["database"], organization=plan["organization"],
                                      scope=scope, required=True)
    gate.scope_check(all(row["project"] in inventory["projects"] for row in record["revocations"]["revokedProjectMemberships"]),
                     "Offline revocation evidence differs from its project inventory")
    if manifest is not None:
        gate.scope_check(inventory == manifest.get("sourceProjectInventory"),
                         "Offline authority has another source organization or project directory")
        expected, cluster = manifest["authority"], manifest["cluster"]
    gate.scope_check((expected is None or expected == record["authoritySha256"]) and
                     (cluster is None or cluster == record["cluster"]),
                     "Backup or restored data differs from independently recorded current revocations or cluster")
    return record, deadline


def export_record(gate, bundle, args):
    source, output = gate.path(args.current), gate.path(args.output)
    gate.directory(output.parent)
    gate.require(not output.is_relative_to(source) and not output.is_relative_to(bundle),
                 "authority output must be separate from the installed source and product")
    gate.require(not os.path.lexists(output), "authority record output must be new")
    with gate.runtime_lease(source):
        installed = gate.JSON_file(source/"restore.json")
        release = gate.digest(bundle/"SHA256.json")
        gate.validate_payload(bundle, release)
        material = {"releaseSha256":release, "teamImage":installed["teamImage"]}
        gate.require(installed["format"] == gate.FORMAT and installed["releaseSha256"] == release
                     and re.fullmatch(r"sha256:[a-f0-9]{64}", material["teamImage"]),
                     "stopped authority source does not match this release")
        database, organization = installed["database"], installed["organization"]
        gate.require(gate.valid_database(database, organization), "invalid authority source scope")
        with gate.private_postgres(source/"volumes", "offline-authority-export", database) as (docker, cid, _):
            gate.local_images(docker, release, material["teamImage"])
            authority, cluster, rows = gate.authority_query(docker, cid, database,
                gate.FENCE + ";" + gate.catalog_projection(organization) + REVOCATIONS)
            gate.require(len(rows) == 3 and rows[0] == "t",
                         "authority source must be stopped and all sessions, device grants and workbench grants closed")
            inventory = gate.catalog_inventory(database, organization, json.loads(rows[1]))
            document = {"format":FORMAT, "capturedAt":datetime.now(timezone.utc).strftime(UTC_TIME),
                        "sourceMaterial":material, "cluster":cluster, "authoritySha256":authority,
                        "sourceProjectInventory":inventory, "revocations":json.loads(rows[2]), "quiescent":True}
        with output.open("xb") as stream:
            stream.write(gate.canonical(document))
    return {"status":"pending", "authorityRecordSha256":gate.digest(output),"capturedAt":document["capturedAt"],
            "projectCount":len(inventory["projects"]), "portalOpened":False}
