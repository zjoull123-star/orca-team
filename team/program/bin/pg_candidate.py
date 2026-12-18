"""Prepare an offline release handoff for separate owner approval."""
from hashlib import sha256
from pathlib import Path
import re
import shutil
import stat
import tarfile
import tempfile

from pg_offline import (
    DEPLOYMENT_FORMAT, RECOVERY_FORMAT, OLD_SCHEMA_RELEASE, PARENT, PG_DIGEST, PG_ID, PG_IMAGE, PORTAL_IMAGE,
    TEAM_RELEASE_LABEL, JSON_file, backup_index, canonical, digest, directory, path, pin,
    read_deployment_plan, require, require_recovery_source, sealed_inventory, select_backup, select_program, valid_database,
)

HANDOFF_FORMAT = "orca-team-candidate-handoff-v1"
IMAGE_FORMAT = "orca-team-offline-images-v1"
EVIDENCE_CHECKS = (
    "a20-same-version",
    "a20-older-web",
    "a20-newer-web",
    "a21-paired-rollback",
)
PENDING_APPROVAL = {"status": "pending", "reference": "Owner review required"}


def candidate_commands(subcommands):
    prepare = subcommands.add_parser("prepare-candidate", help="verify pinned inputs and submit a pending local handoff")
    pair_args = ("PROGRAM", "RELEASE_SHA256", "IMAGES", "IMAGES_JSON_SHA256", "BACKUP", "BACKUP_SHA256")
    for slot in ("candidate", "rollback"):
        prepare.add_argument("--" + slot, required=True, nargs=len(pair_args), metavar=pair_args)
    prepare.add_argument("--database", required=True)
    prepare.add_argument("--organization", required=True)
    prepare.add_argument("--output", required=True)
    prepare.add_argument("--evidence", action="append", default=[], nargs=3, metavar=("CHECK", "REPORT", "SHA256"),
                         help="existing evidence reference, never a release approval; repeat for " + ", ".join(EVIDENCE_CHECKS))
    recovery = subcommands.add_parser("prepare-recovery", help="prepare a pending same-version recovery plan")
    recovery.add_argument("--candidate", required=True, nargs=len(pair_args), metavar=pair_args)
    recovery.add_argument("--database", required=True)
    recovery.add_argument("--organization", required=True)
    recovery.add_argument("--output", required=True, help="new private pending plan file")
    recovery.add_argument("--authority-record", type=Path, help="separately exported current authority record")
    recovery.add_argument("--valid-until", help="approval window end in UTC (YYYY-MM-DDTHH:MM:SSZ)")
    status = subcommands.add_parser("candidate-status", help="verify a handoff and display its versions and review items")
    status.add_argument("--handoff", required=True)
    status.add_argument("--handoff-sha256", required=True)


def checked_file(filename, expected, reason):
    require(stat.S_ISREG(filename.lstat().st_mode) and digest(filename) == pin(expected), reason)
    return filename


def pinned_images(images, descriptor_pin, release_pin):
    from pg_image_archive import index_for_archive

    metadata = checked_file(images/"images.json", descriptor_pin, "image descriptor digest differs")
    descriptor = JSON_file(metadata)
    require(descriptor["format"] == IMAGE_FORMAT and descriptor["releaseSha256"] == release_pin
            and descriptor["platform"] == "linux/arm64" and descriptor["postgresImage"] == PG_ID
            and descriptor["postgresReferenceDigest"] == PG_DIGEST and descriptor["baseImage"] == PORTAL_IMAGE
            and descriptor["releaseLabel"] == TEAM_RELEASE_LABEL, "images are not locked to the selected release")
    team = descriptor["teamImage"]
    require(team != PG_ID and re.fullmatch(r"sha256:[a-f0-9]{64}", team), "invalid team image ID")
    archive = checked_file(images/"images.tar.gz", descriptor["archiveSha256"], "image archive digest differs")
    try:
        _, counts = index_for_archive(archive, {team, PG_ID}, release_pin, complete=True)
    except tarfile.TarError as error:
        raise ValueError("invalid image archive") from error
    require(counts == descriptor["imageLayers"], "archive layer counts differ from the descriptor")
    return descriptor


def upstream_lock(program, native):
    relative = "share/upstream-lock.json"
    lock = program/relative
    if not lock.exists():
        return None
    record = JSON_file(lock)
    assets = [asset["digest"] for asset in record["assets"] if asset["name"] == "orca-server-linux-arm64.tar.gz"]
    patch = record.get("team_optional_patch")
    if patch is not None:
        deliveries = record["team_build_artifacts"]
        require(patch.get("kind") == "team-optional-source-patch" and not record["production_approved"],
                "invalid Team optional patch provenance")
        assets = ["sha256:" + deliveries["server"]["sha256"]]
    require(native and record["tag"] == "v" + native["orcaVersion"]
            and assets == ["sha256:" + native["serverArchiveSha256"]]
            and record["web_bundle_digest"] == "sha256:" + native["webBundleSha256"]
            and re.fullmatch(r"[a-f0-9]{40}", record["commit"]), "upstream lock does not match the native components")
    return {"tag": record["tag"], "commit": record["commit"], "build": record["build"],
            "agentCliVersions": record["agent_cli_versions"], "sha256": digest(lock)}


def pair_record(raw, output, database, organization):
    program, release_pin, images, descriptor_pin, backup, backup_pin = raw
    program, images, backup = map(path, (program, images, backup))
    for source in (program, images, backup):
        require(not output.is_relative_to(source), "handoff output must be separate from its inputs")
    for source, other in ((program, backup), (images, backup)):
        require(not (source.is_relative_to(other) or other.is_relative_to(source)),
                "program, image delivery and backup must be separate from the data volume")

    manifest = JSON_file(checked_file(program/"SHA256.json", release_pin, "release manifest digest differs"))
    components = {"postgres": manifest["postgres"], "native": manifest.get("native"),
                  "nodeSha256": manifest["files"]["node/bin/node"][1]}
    entry = {"releaseSha256": release_pin, "backupSha256": pin(backup_pin), "components": components,
             "approval": PENDING_APPROVAL}
    select_program(program, entry)
    require(components["native"] and components["postgres"]["reference"] == PG_IMAGE,
            "a native team candidate needs the compatible PostgreSQL and workbench components")
    lock = upstream_lock(program, components["native"])

    _, cluster, backup_read = select_backup(backup, entry, verify_volume=False)
    sealed = backup_index(backup, backup_pin)
    project_inventory = sealed_inventory(sealed, database=database, organization=organization)
    scope = sealed["scope"]
    require(set(scope) == {"parent", "postgres", "case"} and scope["parent"] in {PARENT, OLD_SCHEMA_RELEASE}
            and scope["postgres"] == PG_DIGEST and re.fullmatch(r"[a-f0-9]{64}", scope["case"])
            and sealed["files"].get("pgdata/PG_VERSION", [None])[-1] == sha256(b"17\n").hexdigest()
            and isinstance(sealed["receipts"], list) and sealed["skipped"] == [],
            "selected snapshot is not a complete compatible PostgreSQL backup")
    descriptor = pinned_images(images, descriptor_pin, release_pin)
    adapter = {name: details for name, details in manifest["files"].items()
               if name.startswith("packages/orca-adapter/")}
    entry["teamImage"] = descriptor["teamImage"]
    summary = {"upstream": lock, "adapterSha256": sha256(canonical(adapter)).hexdigest(),
               "imageDescriptorSha256": descriptor_pin, "imageArchiveSha256": descriptor["archiveSha256"],
               "backupRead": backup_read}
    if project_inventory is not None:
        summary["sourceProjectCount"] = len(project_inventory["projects"])
    return entry, summary, cluster


def prepare_recovery(args):
    require(valid_database(args.database, args.organization), "invalid recovery database or organization name")
    output = path(args.output)
    directory(output.parent)
    require(not output.exists(), "recovery plan output must be new")
    entry, summary, _ = pair_record(args.candidate, output, args.database, args.organization)
    require(summary["upstream"] is not None, "recovery payload is missing its upstream lock")
    plan = {"format": RECOVERY_FORMAT, "database": args.database, "organization": args.organization,
            "candidate": entry}
    backup, backup_pin = args.candidate[-2:]
    manifest = backup_index(path(backup), backup_pin)
    require_recovery_source(plan, entry, manifest)
    authority_record = getattr(args, "authority_record", None)
    valid_until = getattr(args, "valid_until", None)
    require((authority_record is None) == (valid_until is None), "Specify both --authority-record and --valid-until")
    if authority_record is not None:
        import pg_offline as gate
        import pg_offline_authority as offline_authority

        plan["offlineAuthority"] = {"recordSha256": digest(path(authority_record)), "validUntil": valid_until}
        offline_authority.checked_record(gate, plan, entry, authority_record, manifest=manifest)
    with output.open("xb") as stream:
        stream.write(canonical(plan))
    return {"status": "pending", "planSha256": digest(output), "versions": summary, "portalOpened": False,
            **({"offlineAuthority":plan["offlineAuthority"]} if authority_record is not None else {}),
            "productionApproved": False}


def prepare_candidate(args):
    require(valid_database(args.database, args.organization), "invalid database or organization name")
    output = path(args.output)
    directory(output.parent)
    require(not output.exists(), "handoff output must be new")
    evidence = {}
    for check, filename, expected in args.evidence:
        require(check in EVIDENCE_CHECKS and check not in evidence, "unknown or repeated evidence check")
        report = checked_file(path(filename), expected, "supplied evidence digest differs")
        evidence[check] = (report, expected)

    candidate, candidate_summary, cluster = pair_record(args.candidate, output, args.database, args.organization)
    rollback, rollback_summary, rollback_cluster = pair_record(args.rollback, output, args.database, args.organization)
    require(cluster == rollback_cluster, "rollback snapshot belongs to a different PostgreSQL cluster")
    for key in ("releaseSha256", "teamImage", "backupSha256"):
        require(candidate[key] != rollback[key], "rollback must select a distinct old program and pre-upgrade backup")
    # Preparation cannot know what a later failed release will write.
    rollback["failedWrites"] = {"status": "unassessed"}
    plan = {"format": DEPLOYMENT_FORMAT, "database": args.database, "organization": args.organization,
            "candidate": candidate, "rollback": rollback}
    summaries = {"candidate": candidate_summary, "rollback": rollback_summary}
    require(candidate_summary["upstream"] is not None, "candidate payload is missing its upstream lock")

    with tempfile.TemporaryDirectory(prefix=".candidate-handoff.", dir=output.parent) as temp:
        stage = path(temp)
        (stage/"evidence").mkdir()
        for check, (report, expected) in evidence.items():
            saved = stage/"evidence"/(check + ".report")
            shutil.copyfile(report, saved)
            checked_file(saved, expected, "supplied evidence changed while preparing the handoff")
        (stage/"plan.json").write_bytes(canonical(plan))
        record = {"format": HANDOFF_FORMAT, "status": "pending", "planSha256": digest(stage/"plan.json"),
                  "versions": summaries, "evidenceReferences": {key: value[1] for key, value in evidence.items()}}
        (stage/"handoff.json").write_bytes(canonical(record))
        # Publish the handoff marker last and never replace an existing output.
        output.mkdir(mode=0o700)
        try:
            for name in ("evidence", "plan.json", "handoff.json"):
                (stage/name).rename(output/name)
        except OSError:
            shutil.rmtree(output)
            raise

    return candidate_status(output, digest(output/"handoff.json"))


def candidate_status(directory_path, expected):
    record = JSON_file(checked_file(directory_path/"handoff.json", expected, "candidate handoff digest differs"))
    require(record["format"] == HANDOFF_FORMAT and record["status"] == "pending", "invalid candidate handoff")
    plan = read_deployment_plan(directory_path/"plan.json", record["planSha256"])
    require(all(plan[slot]["approval"] == PENDING_APPROVAL for slot in ("candidate", "rollback"))
            and plan["rollback"]["failedWrites"] == {"status": "unassessed"},
            "submission is not an untouched pending plan")
    evidence = record["evidenceReferences"]
    for check, expected_report in evidence.items():
        require(check in EVIDENCE_CHECKS, "invalid evidence reference")
        checked_file(path(directory_path/"evidence"/(check + ".report")), expected_report, "attached evidence digest differs")
    return {**record, "handoffSha256": expected, "plan": plan, "portalOpened": False, "productionApproved": False,
            "missingEvidence": [check for check in EVIDENCE_CHECKS if check not in evidence],
            "reviewRequired": [
                "evidence-applicability-to-the-selected-pair",
                "isolated-upgrade-and-official-compatibility-results",
                "two-internal-users-one-business-day-canary",
                "owner-approval-on-the-selected-pair-and-current-revocations",
                "rollback-verify-and-reconcile-any-failed-writes",
            ] + ([] if record["versions"]["rollback"]["upstream"] else ["rollback-upstream-lock"])}


def show_candidate(args):
    return candidate_status(path(args.handoff), args.handoff_sha256)
