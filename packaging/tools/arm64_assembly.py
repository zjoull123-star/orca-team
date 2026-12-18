"""Build a tag-free candidate without reading or writing an image engine."""
import gzip
from hashlib import file_digest, sha256
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
import sys
import tarfile
import tempfile

FROZEN = "6ebf9c36459f7746713c2f04b44250e527d6fbd9396be6a858c078a2914ee75f"
ORIGINAL_ARCHIVE = "3a1a9e0b0921f57e168bf4eca4e4210ba10173984daa9c2ab26f691c43861626"
TEAM_BASE_LAYER = "blobs/sha256/e498b0c13eee7d628bf277d9c0849e3952b0f91338922868f4d2428465814136"
REVIEWED = "21a0efea22d22cfb7f200ef1235f51afe6d818afb7e10c1dc936a5dc2aa11b1c"
BUILD_ID = "orca-team-device-link-v1.4.310-21a0efea"
LAYER_MEDIA = "application/vnd.oci.image.layer.v1.tar"
BUILD_SCOPE = "org.orca-team.offline.build-scope"
BUILD_LABEL = "org.orca-team.build-identity"


def checksum(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def canonical(data):
    return (json.dumps(data, ensure_ascii=False, indent=2, sort_keys=True) + "\n").encode()


def branded_program(program, provenance):
    import pg_offline as frozen
    lockfile = program / "share/upstream-lock.json"
    lock = json.loads(lockfile.read_text())
    # Official release archives stay under assets with their original provenance.
    # Local build files have their own provenance and never claim official asset URLs.
    lock.update(
        team_optional_patch=provenance["identity"],
        team_build_artifacts=provenance["artifacts"],
        team_build_inputs=provenance["inputs"],
        build=provenance["toolchain"],
        web_bundle_digest="sha256:" + provenance["artifacts"]["web"]["sha256"],
        team_image_digest=None,
        validation="Independent ARM64 Team optional patch candidate; structural verification only",
        server={"orcad": provenance["orcadVersion"], "bundled_node": provenance["nodeRuntimeVersion"],
                "terminal_host": provenance["terminalHostVersion"]},
        production_approved=False,
    )
    lockfile.write_bytes(canonical(lock))
    native = {
        "orcaVersion": "1.4.310",
        "serverArchiveSha256": provenance["artifacts"]["server"]["sha256"],
        "webBundleSha256": provenance["artifacts"]["web"]["sha256"],
    }
    gate = program / "bin/pg_offline.py"
    original = gate.read_text()
    assert original.count('contract.update(native=NATIVE, components=') == 1
    source = original.replace("AUTHORITY = ", f'PATCHED_NATIVE = {native!r}\nPATCHED_LOCK = {provenance["identity"]!r}\n\nAUTHORITY = ', 1)
    source = source.replace(
        '        contract.update(native=NATIVE, components=',
        '''        lock = root/"share/upstream-lock.json"
        patch = JSON_file(lock).get("team_optional_patch") if lock.is_file() else None
        require(patch is None or patch == PATCHED_LOCK, "unrecognized Team optional patch")
        native = PATCHED_NATIVE if patch is not None else NATIVE
        contract.update(native=native, components=''',
    )
    gate.write_text(source)

    candidate = program / "bin/pg_candidate.py"
    source = candidate.read_text()
    statement = '    require(native and record["tag"] == "v" + native["orcaVersion"]'
    assert source.count(statement) == 1
    source = source.replace(statement, '''    patch = record.get("team_optional_patch")
    if patch is not None:
        deliveries = record["team_build_artifacts"]
        require(patch.get("kind") == "team-optional-source-patch" and not record["production_approved"],
                "invalid Team optional patch provenance")
        assets = ["sha256:" + deliveries["server"]["sha256"]]
''' + statement)
    candidate.write_text(source)

    manifest = {**frozen.CAPABILITIES, "files": frozen.payload_files(program), "native": native}
    manifest["components"] = [*manifest["components"], "project-workbench"]
    manifest["files"].pop("SHA256.json", None)
    (program / "SHA256.json").write_bytes(frozen.canonical(manifest))
    return native, checksum(program / "SHA256.json")


def add_file(archive, name, data):
    member = tarfile.TarInfo(name)
    member.size = len(data)
    member.mode = 0o644
    archive.addfile(member, io.BytesIO(data))


def extract_regular_tree(source, target, prefix=""):
    with tarfile.open(source) as archive:
        entries = archive.getmembers()
        seen = set()
        for item in entries:
            name = PurePosixPath(item.name)
            if name.as_posix() == ".":
                continue
            assert not name.is_absolute() and ".." not in name.parts
            if prefix:
                assert name.parts[0] == prefix
                name = PurePosixPath(*name.parts[1:])
                if name.as_posix() == ".":
                    continue
            assert name not in seen and (item.isdir() or item.isfile())
            seen.add(name)
            dest = target / name
            if item.isdir():
                dest.mkdir(parents=True, exist_ok=True)
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                with archive.extractfile(item) as source_data, dest.open("xb") as output:
                    shutil.copyfileobj(source_data, output)
            dest.chmod(item.mode & 0o777)
    target.chmod(0o755)


def set_payload_modes(program):
    for node in program.rglob("*"):
        mode = node.lstat().st_mode
        assert stat.S_ISDIR(mode) or stat.S_ISREG(mode), node
        node.chmod(0o755 if stat.S_ISDIR(mode) or mode & 0o111 else 0o644)


def image_archive(parent, output, program, metadata, release, created):
    from pg_image_archive import archive_metadata, blob_name, index_for_archive
    source = parent / "candidate/images/images.tar.gz"
    assert checksum(source) == metadata["archiveSha256"] == ORIGINAL_ARCHIVE
    _, documents = archive_metadata(source)
    entries = documents["manifest.json"]
    index = documents["index.json"]
    team = next(row for row in entries if row["Config"] == blob_name(metadata["teamImage"]))
    pg = next(row for row in entries if row["Config"] == blob_name(metadata["postgresImage"]))
    team_index = next(row for row in index["manifests"]
                      if documents[blob_name(row["digest"])]["config"]["digest"] == metadata["teamImage"])
    pg_index = next(row for row in index["manifests"]
                    if documents[blob_name(row["digest"])]["config"]["digest"] == metadata["postgresImage"])
    team_manifest = documents[blob_name(team_index["digest"])]
    team_config = documents[team["Config"]]
    # The rollback image contributes only base and PG bytes. Preserve the
    # historical Docker COPY metadata from the immediately preceding build.
    assert team_config['config']['Image']=='sha256:8c6de786de453bca71b9a6a50b88d5a026f5ecab67e3c90fb8a60ceb8b3ec692'
    for k in ('config','container_config'):
        team_config[k]['Image']='sha256:08a0a609f048897024266ab9ff1e48bea6ae641aabaebdc6044adc00fa8fe4e3'
    team_config['container_config']['Cmd']=['/bin/sh','-c','#(nop) COPY dir:52c285abc1a6bf9124c585f6544a888410df2f4b73be8ce0aa299ff4b64c2c4b in /release/ ']
    assert team["Layers"][0] == TEAM_BASE_LAYER
    keep = {TEAM_BASE_LAYER, pg["Config"], blob_name(pg_index["digest"]), *pg["Layers"], "oci-layout"}

    with tempfile.TemporaryFile(dir=output.parent) as stream:
        with tarfile.open(fileobj=stream, mode="w", format=tarfile.PAX_FORMAT) as tar:
            def root_owned(item):
                item.uid = item.gid = item.mtime = 0
                item.uname = item.gname = ""
                if item.name == "release":
                    item.mode = 0o755
                assert item.isdir() or item.isfile()
                return item
            tar.add(program, "release", filter=root_owned)
        size = stream.tell()
        stream.seek(0)
        layer_id = "sha256:" + file_digest(stream, "sha256").hexdigest()
        stream.seek(0)
        layer = {"mediaType": LAYER_MEDIA, "size": size, "digest": layer_id}
        scope = sha256(canonical([BUILD_ID, release, layer_id, created])).hexdigest()[:32]
        labels = {metadata["releaseLabel"]: release, BUILD_SCOPE: scope, BUILD_LABEL: BUILD_ID}
        team_config["config"]["Labels"].update(labels)
        if "Labels" in team_config.get("container_config", {}):
            team_config["container_config"]["Labels"].update(labels)
        team_config.update(created=created, history=[
            team_config["history"][0], {"created": created, "created_by": BUILD_ID + " complete /release"},
        ])
        team_config["rootfs"]["diff_ids"] = [team_config["rootfs"]["diff_ids"][0], layer_id]
        new_config = canonical(team_config)
        config_id = "sha256:" + sha256(new_config).hexdigest()
        team_manifest["config"].update(digest=config_id, size=len(new_config))
        team_manifest["layers"] = [team_manifest["layers"][0], layer]
        new_manifest = canonical(team_manifest)
        manifest_id = "sha256:" + sha256(new_manifest).hexdigest()
        team_index.update(digest=manifest_id, size=len(new_manifest))
        team.update(Config=blob_name(config_id), Layers=[TEAM_BASE_LAYER, blob_name(layer_id)])
        if "LayerSources" in team:
            team["LayerSources"] = {d["digest"]: d for d in team_manifest["layers"]}
        with output.open("xb") as target, gzip.GzipFile(filename="", fileobj=target, mode="wb", mtime=0, compresslevel=1) as zipped:
            with tarfile.open(fileobj=zipped, mode="w|") as archive, tarfile.open(source, mode="r|*") as original:
                retained = set()
                for member in original:
                    if member.name in keep:
                        if member.name == TEAM_BASE_LAYER:
                            assert member.mtime == 1797384182
                            member.mtime=1797384634  # same blob, direct-parent archive timestamp
                        archive.addfile(member, original.extractfile(member))
                        retained.add(member.name)
                assert retained == keep
                add_file(archive, "index.json", canonical(index))
                add_file(archive, "manifest.json", canonical(entries))
                add_file(archive, blob_name(config_id), new_config)
                add_file(archive, blob_name(manifest_id), new_manifest)
                member = tarfile.TarInfo(blob_name(layer_id))
                member.size, member.mode = size, 0o644
                archive.addfile(member, stream)
    _, counts = index_for_archive(output, {config_id, metadata["postgresImage"]}, release, complete=True)
    assert counts[config_id] == 2
    return {**metadata, "teamImage": config_id, "buildScope": scope, "releaseSha256": release,
            "archiveSha256": checksum(output), "imageLayers": counts}, manifest_id


def main():
    os.umask(0o077)
    suite, parent, staged, target = (Path(value).resolve() for value in sys.argv[1:])
    assert not target.exists() and not target.is_relative_to(parent) and checksum(parent / "SHA256SUMS") == FROZEN
    sys.path.insert(0, str(parent / "candidate/program/bin"))
    provenance = json.loads((suite / "artifacts/provenance.json").read_text())
    assert provenance["identity"]["name"] == BUILD_ID and provenance["identity"]["reviewedSha256"] == REVIEWED
    for record in provenance["artifacts"].values():
        assert re.fullmatch(r"[a-zA-Z0-9._-]+", record["file"])
        file = suite / "artifacts" / record["file"]
        assert file.stat().st_size == record["size"] and checksum(file) == record["sha256"]
    target.mkdir(mode=0o700)
    for entry in parent.iterdir():
        if entry.name in {"candidate", "SHA256SUMS"}:
            continue
        if entry.is_dir():
            shutil.copytree(entry, target / entry.name)
        else:
            shutil.copy2(entry, target / entry.name)
    program = target / "candidate/program"
    shutil.copytree(staged, program, ignore=shutil.ignore_patterns("__pycache__"))
    for directory in ("orca", "web"):
        shutil.rmtree(program / directory)
        (program / directory).mkdir(mode=0o755)
    artifact = provenance["artifacts"]["server"]
    extract_regular_tree(suite / "artifacts" / artifact["file"], program / "orca", artifact["root"])
    extract_regular_tree(suite / "artifacts" / provenance["artifacts"]["web"]["file"], program / "web")
    set_payload_modes(program)
    native, release = branded_program(program, provenance)
    images = target / "candidate/images"
    images.mkdir(mode=0o700)
    old_image = json.loads((parent / "candidate/images/images.json").read_text())
    desc, manifest_id = image_archive(parent, images / "images.tar.gz", program, old_image, release, provenance["created"])
    (images / "images.json").write_bytes(canonical(desc))
    materials = json.loads((target / "MATERIALS.json").read_text())
    materials["candidate"].update(
        native=native, releaseSha256=release, teamImage=desc["teamImage"], imageArchiveSha256=desc["archiveSha256"],
        imagesJsonSha256=checksum(images / "images.json"), buildIdentity=BUILD_ID,
    )
    (target / "MATERIALS.json").write_bytes(canonical(materials))
    fields = ("releaseSha256", "imagesJsonSha256", "imageArchiveSha256", "teamImage", "postgresImage")
    (target / "VERSIONS.tsv").write_text("物料\t程序清单 SHA-256\t镜像描述 SHA-256\t镜像归档 SHA-256\t团队镜像 ID\tPG 镜像 ID\n"
       + "".join("\t".join([name]+[materials[name][k] for k in fields]) + "\n"
                 for name in ("candidate","rollback-reference")))
    release_lock = {"format":"orca-team-upstream-lock-v1","provenance":provenance,
                    "candidate":{"status":"pending","releaseSha256":release,"archiveSha256":desc["archiveSha256"],
                                 "descriptorSha256":checksum(images / "images.json"),"teamConfigDigest":desc["teamImage"],
                                 "teamManifestDigest":manifest_id,"postgresImage":desc["postgresImage"]},
                    "rollbackReference":materials["rollback-reference"], "productionApproved":False}
    (target / "upstream.lock.json").write_bytes(canonical(release_lock))
    for extra in ("OPTIONAL-DEVICE-LINK.md",):
        shutil.copy2(suite / extra, target / extra)
    paths = [line.split("  ",1)[-1] for line in (parent / "SHA256SUMS").read_text().splitlines()]
    paths += ["upstream.lock.json", "OPTIONAL-DEVICE-LINK.md"]
    (target / "SHA256SUMS").write_text("".join(f"{checksum(target / name)}  {name}\n" for name in paths))
    print(json.dumps(release_lock["candidate"], sort_keys=True))


if __name__ == "__main__":
    main()
