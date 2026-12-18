"""Operator-controlled registration for the public project's real Pi provider."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import UUID, NAMESPACE_URL, uuid5

import pg_offline as gate


def private_bytes(filename, bound):
    with os.fdopen(os.open(filename, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        gate.require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
                     not info.st_mode & 0o077 and info.st_nlink == 1 and info.st_size <= bound,
                     "expected a bounded, private owner-only provider file")
        return stream.read(bound + 1)


def locked_pi(program):
    required = {"binary", "sha256", "version"}
    manifest_fields = {"manifest", "manifestSha256"}
    gate.require(set(program) in (required, required | manifest_fields) and
                 re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", program["version"]),
                 "invalid pinned Pi executable")
    binary = gate.path(program["binary"])
    meta = binary.lstat()
    gate.require(stat.S_ISREG(meta.st_mode), "use a pinned standalone Linux ARM64 Pi executable")
    with binary.open("rb") as stream:
        elf = stream.read(20)
    gate.require(elf[:6] == b"\x7fELF\x02\x01" and elf[18:20] == b"\xb7\x00",
                 "use a pinned standalone Linux ARM64 Pi executable")
    gate.require(binary.is_file() and meta.st_uid == os.getuid() and not meta.st_mode & 0o022 and
                 meta.st_mode & 0o100 and gate.digest(binary) == gate.pin(program["sha256"]),
                 "Pi executable does not match its pin")
    locked = {**program, "binary":str(binary)}
    if "manifest" in program:
        manifest = gate.path(program["manifest"])
        raw = private_bytes(manifest, 64 * 1024)
        gate.require(sha256(raw).hexdigest() == gate.pin(program["manifestSha256"]),
                     "Pi package manifest does not match its pin")
        metadata = json.loads(raw)
        gate.require(metadata.get("name") == "@earendil-works/pi-coding-agent" and
                     metadata.get("version") == program["version"] and
                     metadata.get("piConfig", {}) in ({}, {"configDir":".pi"}),
                     "Pi package manifest does not match the locked version and profile")
        locked["manifest"] = str(manifest)
    return locked


def load(filename, expected, installed=None):
    filename = gate.path(filename)
    raw = private_bytes(filename, 64 * 1024)
    gate.require(sha256(raw).hexdigest() == gate.pin(expected), "public provider configuration digest differs")
    doc = json.loads(raw)
    if doc.get("format") == "orca-team-project-qwen-v1":
        # Separate provider namespace. The engine and model are fixed by the
        # release, not supplied by a member or a workspace configuration.
        gate.require(set(doc) == {"format","organization","projects"} and
                     gate.valid_database("orca", doc["organization"]) and
                     isinstance(doc["projects"],list) and 1 <= len(doc["projects"]) <= 64 and
                     len(set(doc["projects"])) == len(doc["projects"]), "invalid local project scope")
        scoped = {}
        for project in doc["projects"]:
            gate.require(str(UUID(project)) == project, "invalid project")
            identity = uuid5(NAMESPACE_URL, f"orca-team-public-qwen:{doc['organization']}:{project}")
            scoped[project] = {"identity":str(identity), "generation":str(uuid5(identity, expected))}
        return {"kind":"local-qwen","organization":doc["organization"],"projects":scoped}
    gate.require(set(doc) == {"format", "organization", "pi", "projects"} and
                 doc["format"] == "orca-team-public-openai-v1" and
                 gate.valid_database("orca", doc["organization"]), "invalid public provider configuration")
    program = locked_pi(doc["pi"])
    pi_files = [Path(program["binary"])]
    if "manifest" in program:
        pi_files.append(Path(program["manifest"]))
    gate.require(isinstance(doc["projects"], dict) and 1 <= len(doc["projects"]) <= 64,
                 "configure between one and 64 project identities")
    projects = {}
    keys = set()
    required = {"model", "credentialFile"}
    for project, item in doc["projects"].items():
        gate.require(str(UUID(project)) == project and isinstance(item, dict) and
                     set(item) in (required, required | {"executionMemoryMiB"}) and
                     re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}", item["model"]), "invalid project or model")
        memory = item.get("executionMemoryMiB", 768)
        gate.require(type(memory) is int and memory in (768, 1024), "invalid public Pi execution memory")
        key = gate.path(item["credentialFile"])
        metadata = key.lstat()
        gate.require(stat.S_ISREG(metadata.st_mode) and metadata.st_uid == os.getuid() and
                     not metadata.st_mode & 0o077 and metadata.st_nlink == 1 and
                     1 <= metadata.st_size <= 4096 and key not in keys, "project requires its own private credential file")
        gate.require(installed is None or all(not value.is_relative_to(installed) for value in (filename,key,*pi_files)),
                     "provider material must remain outside the installation and its backups")
        keys.add(key)
        identity = uuid5(NAMESPACE_URL, f"orca-team-public:{doc['organization']}:{project}")
        generation = uuid5(identity, expected)
        projects[project] = {**item, "credentialFile": str(key), "identity": str(identity), "generation": str(generation)}
    return {"organization":doc["organization"], "pi":program, "projects":projects}


def query_profiles(docker, cid, database, organization):
    return json.loads(docker.sql(cid, database, f"""
      SELECT coalesce(jsonb_object_agg(p.project,jsonb_build_array(p.identity,p.generation)),'{{}}'::jsonb)
      FROM team.public_ai_profiles p JOIN team.portal_orgs o USING(org)
      WHERE o.slug='{organization}' AND p.enabled
    """))


def matches(installed, database, configuration):
    with gate.private_postgres(installed/"volumes", "public-provider-check", database) as (docker,cid,_):
        actual = query_profiles(docker, cid, database, configuration["organization"])
    return actual == {project:[entry["identity"], entry["generation"]]
                      for project,entry in configuration["projects"].items()}


def configure(bundle, args, config):
    installed = gate.path(args.target)
    gate.directory(installed)
    meta = gate.JSON_file(installed/"restore.json")
    release = gate.digest(bundle/"SHA256.json")
    gate.require(meta["format"] == gate.FORMAT and meta["releaseSha256"] == release and
                 meta["organization"] == config["organization"] and
                 gate.valid_database(meta["database"], meta["organization"]),
                 "configuration does not match this candidate installation")
    gate.validate_payload(installed/"runtime", release)
    org = config["organization"]
    rows = ",".join(f"('{project}'::uuid,'{entry['identity']}'::uuid,'{entry['generation']}'::uuid)"
                    for project,entry in config["projects"].items())
    with gate.runtime_lease(installed):
        with gate.private_postgres(installed/"volumes", "public-provider-register", meta["database"]) as (docker,cid,_):
            if any(entry.get("executionMemoryMiB") == 1024 for entry in config["projects"].values()):
                available = docker.sql(cid, meta["database"], """
                    SELECT coalesce(has_function_privilege('team_public_ai_worker',
                      to_regprocedure('team.ai_worker_next(uuid,boolean)'), 'EXECUTE'),false);
                """)
                gate.require(available == "t", "1024 MiB requires a single-slot capable database")
            docker.sql(cid, meta["database"], f"""
              BEGIN;
              DO $scope$ BEGIN
                IF EXISTS(SELECT FROM team.public_ai_runs WHERE state IN ('queued','starting','running','review')
                          OR cleanup IN ('pending','retry')) THEN
                  RAISE EXCEPTION 'Resolve active reviews and outstanding execution receipts before replacing identities';
                END IF;
                IF (SELECT count(*) FROM team.portal_projects p JOIN team.portal_orgs o USING(org)
                    JOIN (VALUES {rows}) AS selected(project,identity,generation) ON selected.project=p.id
                    WHERE o.slug='{org}') <> {len(config["projects"])} THEN
                  RAISE EXCEPTION 'A configured project is absent from the approved organization';
                END IF;
              END $scope$;
              UPDATE team.public_ai_profiles p SET enabled=false
                 FROM team.portal_orgs o WHERE o.org=p.org AND o.slug='{org}' AND p.enabled;
              INSERT INTO team.public_ai_profiles(org,project,identity,generation,enabled)
                SELECT o.org,selected.project,selected.identity,selected.generation,true
                FROM team.portal_orgs o CROSS JOIN (VALUES {rows}) AS selected(project,identity,generation)
                WHERE o.slug='{org}' ON CONFLICT(org,project) DO UPDATE SET
                  identity=excluded.identity,generation=excluded.generation,enabled=true;
              COMMIT;
            """)
    return {"configuredProjects":len(config["projects"]), "defaultEnabled":False, "externalRequests":0}


def add_arguments(parser):
    parser.add_argument("--public-provider", type=Path, help="approved private project provider configuration")
    parser.add_argument("--public-provider-sha256")


def probe(bundle, args):
    gate.require(os.getuid() != 0, "use the dedicated installation owner")
    gate.require((args.pi_manifest is None) == (args.pi_manifest_sha256 is None),
                 "specify both the upstream Pi package manifest and its digest")
    program = {"binary":args.pi_binary, "sha256":args.pi_sha256, "version":args.pi_version}
    if args.pi_manifest is not None:
        program.update(manifest=args.pi_manifest, manifestSha256=args.pi_manifest_sha256)
    pi = locked_pi(program)
    gate.require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._:-]{0,95}", args.model), "invalid model identifier")
    release = gate.digest(bundle/"SHA256.json")
    gate.validate_payload(bundle, release)
    image = gate.JSON_file(bundle.parent/"images/images.json")
    gate.require(image["releaseSha256"] == release and image["platform"] == "linux/arm64" and
                 re.fullmatch(r"sha256:[a-f0-9]{64}", image["teamImage"]), "image must match this packaged program")
    with TemporaryDirectory(prefix="orca-pi-check.") as work:
        config = Path(work)/"probe.json"
        config.write_bytes(gate.canonical({"pi":pi, "model":args.model, "server":str(bundle/"orca"),
                                           "image":image["teamImage"]}))
        result = subprocess.run([bundle/"node/bin/node", bundle/"services/runtime-manager/public-pi-readiness.mjs", config],
                                capture_output=True, check=False, timeout=60,
                                env={"PATH":"/usr/bin:/bin","HOME":work,"LANG":"C.UTF-8"})
        report = json.loads(result.stdout)
        if report.get("compatible") is True and result.returncode == 0:
            gate.require(report.get("network") == "none" and report.get("promptSent") is False and
                         report.get("externalRequests") == 0 and report.get("structuredEmptyChatVerified") is True and
                         report.get("piRpcModelVerified") is True, "incomplete Pi dependency proof")
        else:
            gate.require(report.get("compatible") is False and result.returncode == 1 and
                         re.fullmatch(r"[a-z_-]{1,64}", report.get("reason", "")),
                         "Pi dependency probe failed before producing evidence")
    return report, result.returncode


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("inspect-public-provider", "configure-public-provider", "probe-public-pi"))
    parser.add_argument("--pi-binary")
    parser.add_argument("--pi-sha256")
    parser.add_argument("--pi-version")
    parser.add_argument("--pi-manifest", help="upstream package.json accompanying the pinned Pi executable")
    parser.add_argument("--pi-manifest-sha256")
    parser.add_argument("--model")
    add_arguments(parser)
    parser.add_argument("--target", type=Path)
    args = parser.parse_args()
    bundle = Path(__file__).resolve().parents[1]
    try:
        if args.command == "probe-public-pi":
            gate.require(all((args.pi_binary, args.pi_sha256, args.pi_version, args.model)) and
                         not (args.public_provider or args.public_provider_sha256 or args.target),
                         "a dependency probe uses only the Pi executable, version, digest and model")
            report, code = probe(bundle, args)
            print(json.dumps(report, sort_keys=True))
            return code
        gate.require(os.getuid() != 0 and args.public_provider and args.public_provider_sha256,
                     "use the installation owner and explicitly pin the provider configuration")
        if args.command == "configure-public-provider":
            gate.require(args.target is not None, "a stopped installation target is required")
        config = load(args.public_provider, args.public_provider_sha256, gate.path(args.target) if args.target else None)
        result = configure(bundle, args, config) if args.command == "configure-public-provider" else {
            "mode":config.get("kind","real-openai-via-native-pi"), "configuredProjects":len(config["projects"]),
            "piVersion":config.get("pi",{}).get("version"), "defaultEnabled":False, "externalRequests":0,
        }
        print(json.dumps(result, sort_keys=True))
        return 0
    except (OSError, ValueError, KeyError, AttributeError, TypeError) as error:
        # Do not print paths or parse diagnostics from operator-supplied material.
        parser.exit(1, "Public provider setup refused. Check the approved pins, file permissions, project scope and stopped installation.\n")
    except subprocess.SubprocessError:
        parser.exit(1, "Public provider setup refused. The local probe or database operation failed.\n")


if __name__ == "__main__":
    sys.exit(main())
