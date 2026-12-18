"""Reconcile a sealed PG backup with a stopped authoritative installation."""

from collections import Counter
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import tempfile

import cold_volume as cold

# Only existing project relationships and accounts are candidates. Everything
# else still participates in the complete authority digest checked before sealing.
PROJECTION = """
SELECT jsonb_build_object(
    'accounts', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'actor',u.actor,'name',a.name,'enabled',u.enabled,'admin',a.admin) ORDER BY u.actor)
        FROM team.org_users u JOIN team.portal_accounts a USING(org,actor)
        JOIN team.portal_orgs o USING(org) WHERE o.slug='{org}'), '[]'),
    'members', COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'space',m.space,'actor',m.actor,'role',m.role,'lead',m.portal_lead,
        'revision',m.portal_revision::text) ORDER BY m.space,m.actor)
        FROM team.memberships m JOIN team.portal_projects p ON (p.org,p.id)=(m.org,m.space)
        JOIN team.portal_orgs o ON o.org=m.org WHERE o.slug='{org}'), '[]')
);
"""


def access_reductions(gate, before, current, operator):
    accounts = {row["actor"]:row for row in before["accounts"]}
    authority = {row["actor"]:row for row in current["accounts"]}
    old_operator = next((row for row in accounts.values() if row["name"] == operator), None)
    current_operator = next((row for row in authority.values() if row["name"] == operator), None)
    gate.require(old_operator and current_operator and old_operator["enabled"] and current_operator["enabled"]
                 and old_operator["actor"] == current_operator["actor"],
                 "operator is not the same enabled account in the backup and current installation")

    def members(view):
        return {(row["space"], row["actor"]): row for row in view["members"]}

    def role(row):
        return "lead" if row["lead"] else row["role"]

    ranks = {"lead": 3, "writer": 2, "reader": 1, "revoked": 0}
    current_members = members(current)
    actions = []
    for key, previous in members(before).items():
        authoritative = current_members.get(key)
        if authoritative and ranks[role(authoritative)] < ranks[role(previous)]:
            lead = current_members.get((previous["space"], current_operator["actor"]))
            gate.require(lead and lead["lead"], "operator is no longer the current lead for a changed project")
            actions.append({"kind":"member", "project":previous["space"], "actor":previous["actor"],
                            "revision":previous["revision"], "role":role(authoritative)})
    for actor, previous in accounts.items():
        authoritative = authority.get(actor)
        if authoritative and previous["enabled"] and not authoritative["enabled"]:
            gate.require(current_operator["admin"], "operator is no longer a current administrator")
            gate.require(previous["name"] == authoritative["name"], "disabled account identity changed")
            actions.append({"kind":"account", "name":previous["name"]})
    return actions


def apply_reductions(gate, docker, socket, args, password, actions):
    _, image = gate.local_images(docker, args.release_sha256, args.team_image)
    payload = gate.canonical({"org": args.organization, "database": args.database,
                              "operator": args.operator, "actions": actions}).decode()
    reply = docker.call("run", "--rm", "-i", "--pull=never", "--network=none", "--read-only",
                        "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=64",
                        "--memory=256m", "--user", f"{os.getuid()}:{os.getgid()}",
                        "--mount", f"type=bind,source={socket},destination=/pg,readonly",
                        "--mount", f"type=bind,source={password},destination=/operator-password,readonly",
                        image, "/release/node/bin/node",
                        "/release/services/team-api/postgres/offline-reconcile.mjs",
                        input=payload, check=False, timeout=60)
    gate.require(reply.returncode == 0 and json.loads(reply.stdout) == {"applied": len(actions)},
                 "normal product login or authorization update failed; verify the current operator's permissions")


def reconcile(gate, args):
    plan, pair, volume_scope = gate.approved_source(args)
    gate.scope_check((args.release_sha256, args.team_image) == (pair["releaseSha256"], pair["teamImage"]),
                     "The reconciliation program or image differs from the approved pair")
    backup, target, current, password = map(gate.path, (args.backup, args.target, args.current, args.password_file))
    gate.require(re.fullmatch(r"[a-z][a-z0-9_-]{2,63}", args.operator), "invalid reconciliation operator")
    for left, right in ((backup, current), (backup, target), (current, target)):
        gate.require(not (left.is_relative_to(right) or right.is_relative_to(left)),
                     "backup, new snapshot and authoritative installation must be separate")
    gate.directory(target.parent)
    gate.require(not target.exists(), "reconciliation requires a new snapshot path; existing data preserved")
    stat_info = password.lstat()
    gate.require(stat.S_ISREG(stat_info.st_mode) and stat_info.st_uid == os.getuid() and
                 not stat_info.st_mode & 0o077 and 0 < stat_info.st_size <= 1024,
                 "operator password input must be a private regular file owned by the operator")

    pin = gate.pin(args.backup_sha256)
    manifest = gate.backup_index(backup, pin)
    gate.require_recovery_source(plan, pair, manifest)
    gate.sealed_inventory(manifest, database=args.database, organization=args.organization, scope=volume_scope)
    scope, sealed, cluster = manifest["scope"], manifest["authority"], manifest["cluster"]
    gate.require(set(scope) == {"parent", "postgres", "case"} and scope["parent"] in {gate.PARENT, gate.OLD_SCHEMA_RELEASE}
                 and scope["postgres"] == gate.PG_DIGEST and gate.HEX.fullmatch(scope["case"]),
                 "incompatible backup scope")
    gate.pin(sealed)
    gate.require(isinstance(manifest["receipts"], list) and manifest["skipped"] == [] and
                 re.fullmatch(r"[0-9]{1,20}", cluster), "complete offline receipt lineage is required")
    source = gate.path(backup/"volumes")
    projection = PROJECTION.format(org=args.organization)
    with gate.current_authority(args, plan, None, cluster, projection) as (_, (observed, _, current_rows)):
        gate.require(observed != sealed, "backup authorization is already current; use the existing approval path")
        with tempfile.TemporaryDirectory(prefix=".orca-reconcile.", dir=target.parent) as temporary:
            stage = Path(temporary)
            volume = stage/"volumes"
            backup_read = cold.copy_and_check(source, volume, manifest["files"])
            record = cold.restore_record(volume, "volumes", manifest, pin)
            proof = volume/cold.RESTORE_RECORD
            proof.write_bytes(gate.canonical(record))
            proof_hash = gate.digest(proof)
            rebind = cold.verify_record(volume, record, manifest, pin, proof_hash)
            label = sha256(os.fsencode(stage)).hexdigest() + "-reconcile"
            with gate.private_postgres(volume, label, args.database, maintenance_portal=True) as (docker, cid, sock):
                gate.verify_catalog(docker, cid, args.database, args.organization, volume_scope)
                actual, actual_cluster, rows = gate.authority_query(docker, cid, args.database, projection)
                gate.require((actual, actual_cluster) == (sealed, cluster) and
                             docker.sql(cid, args.database, gate.FENCE) == "t",
                             "staged backup authorization or quiescent state differs from its seal")
                actions = access_reductions(gate, json.loads(rows[0]), json.loads(current_rows[0]), args.operator)
                gate.require(actions, "current authority has no supported reduction; reconcile unsupported changes offline")
                apply_reductions(gate, docker, sock, args, password, actions)
                # The private staging copy had no sessions; only its maintenance login was issued here.
                docker.sql(cid, args.database, "DELETE FROM team.sessions")
                gate.require(gate.authority_query(docker, cid, args.database)[:2] == (observed, cluster),
                             "current authorization still differs after replay; reconcile remaining changes offline")
                gate.require(docker.sql(cid, args.database, gate.FENCE) == "t", "staged backup is not quiescent")
                gate.reconcile_receipts(docker, cid, args.database, rebind, manifest["receipts"])
                cold.verify_record(volume, cold.restore_record(volume, "volumes", manifest, pin),
                                   manifest, pin, proof_hash)
                final_authority, final_cluster, project_inventory = gate.observed_source(docker, cid, args.database,
                                                                                       args.organization)
                gate.require((final_authority, final_cluster) == (observed, cluster) and
                             project_inventory["projects"] == volume_scope["inventoryProjects"],
                             "the reconciled source differs from its observed authority or approved project scope")
            inventory = [dict(row, old_dev=record["objects"][row["id"]][0], old_ino=record["objects"][row["id"]][1])
                         for row in manifest["receipts"]]
            gate.require(cold.captured_imports(volume, inventory) == (inventory, []),
                         "reconciled import objects cannot be verified")
            proof.unlink()
            counts = dict(Counter(action["kind"] for action in actions))
            document = {"scope": scope, "authority": observed, "cluster": cluster, "files": cold.volume_manifest(volume),
                        "receipts": inventory, "skipped": [], "sourceProjectInventory": project_inventory,
                        "reconciliation": {"previousBackupSha256": pin, "changes": counts}}
            if "sourceMaterial" in manifest:
                document["sourceMaterial"] = manifest["sourceMaterial"]
            new_pin = cold.publish_seal(stage, target, document)
    print(json.dumps({"sealed": True, "previousBackupSha256": pin, "backupSha256": new_pin, "changes": counts,
                      "approval": "pending", "portalOpened": False, "backupRead": backup_read,
                      "sourceProjectCount": len(project_inventory["projects"])}))
