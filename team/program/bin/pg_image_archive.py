"""Verify the locked Docker and OCI representations of a team image delivery."""
from hashlib import file_digest, sha256
import json
from pathlib import PurePosixPath
import re
import tarfile

from pg_offline import PG_ID, TEAM_RELEASE_LABEL, canonical, require


OCI_INDEX = "application/vnd.oci.image.index.v1+json"
OCI_MANIFEST = "application/vnd.oci.image.manifest.v1+json"
OCI_CONFIG = "application/vnd.oci.image.config.v1+json"
METADATA_LIMIT = 65536


def blob_name(identifier):
    require(re.fullmatch(r"sha256:[0-9a-f]{64}", identifier), "invalid archive content ID")
    return "blobs/sha256/" + identifier.removeprefix("sha256:")


def archive_metadata(archive):
    sizes, documents = {}, {}
    with tarfile.open(archive, mode="r|*") as files:
        for item in files:
            name = PurePosixPath(item.name)
            require(not name.is_absolute() and ".." not in name.parts, "unsafe image archive path")
            if item.isdir():
                continue
            key = str(name)
            require(item.isfile() and key not in sizes, "image archive has a duplicate or special entry")
            sizes[key] = item.size
            with files.extractfile(item) as stream:
                if name.parts[:2] == ("blobs", "sha256"):
                    if item.size <= METADATA_LIMIT:
                        content = stream.read()
                        found = sha256(content).hexdigest()
                        try:
                            value = json.loads(content)
                        except (ValueError, UnicodeError):
                            value = None
                        if isinstance(value, dict):
                            documents[key] = value
                    else:
                        found = file_digest(stream, "sha256").hexdigest()
                    require(key == blob_name("sha256:" + found), "archive content failed digest verification")
                elif key in {"manifest.json", "index.json", "oci-layout", "repositories"}:
                    require(item.size <= METADATA_LIMIT, "oversized image archive metadata")
                    documents[key] = json.load(stream)
    return sizes, documents


def index_for_archive(archive, expected_ids, release, *, complete=False):
    """Root both verified OCI manifests from the ordered Docker image list."""
    sizes, documents = archive_metadata(archive)
    require(documents.get("oci-layout") == {"imageLayoutVersion": "1.0.0"}, "expected an OCI image layout")
    require(not documents.get("repositories"), "image archive must not install tags")
    docker_images = documents.get("manifest.json")
    require(isinstance(docker_images, list) and len(docker_images) == len(expected_ids),
            "unexpected Docker image archive members")
    index = documents.get("index.json", {})
    require(index.get("schemaVersion") == 2 and index.get("mediaType") == OCI_INDEX
            and isinstance(index.get("manifests"), list), "invalid OCI index")
    by_config = {}
    for key, doc in documents.items():
        if key.startswith("blobs/sha256/") and doc.get("mediaType") == OCI_MANIFEST:
            by_config.setdefault(doc["config"]["digest"], []).append((key, doc))

    counts, descriptors = {}, {}
    for entry in docker_images:
        require(not entry.get("RepoTags"), "image archive must not install tags")
        config_file = entry["Config"]
        image_id = "sha256:" + PurePosixPath(config_file).name
        require(image_id in expected_ids and image_id not in counts and config_file == blob_name(image_id),
                "unexpected image configuration")
        config = documents[config_file]
        require(config["architecture"] == "arm64" and config["os"] == "linux", "unexpected image platform")
        if image_id != PG_ID:
            require(config["config"]["Labels"].get(TEAM_RELEASE_LABEL) == release, "image release label differs")
        manifests = by_config.get(image_id, [])
        require(len(manifests) == 1, "expected exactly one OCI manifest for each Docker image")
        manifest_file, manifest = manifests[0]
        require(manifest.get("schemaVersion") == 2 and manifest["config"].get("mediaType") == OCI_CONFIG
                and manifest["config"]["size"] == sizes[config_file] and not manifest["config"].get("urls"),
                "invalid OCI configuration descriptor")
        layers = entry["Layers"]
        descriptors_for_layers = manifest["layers"]
        diff_ids = config["rootfs"]["diff_ids"]
        require(len(layers) == len(descriptors_for_layers) == len(diff_ids) and bool(layers),
                "archive layer counts differ")
        for name, layer, diff_id in zip(layers, descriptors_for_layers, diff_ids):
            layer_name = blob_name(layer["digest"])
            require(name == layer_name and sizes.get(layer_name) == layer["size"] > 0 and not layer.get("urls"),
                    "archive layer differs between Docker and OCI")
            if layer["mediaType"] == "application/vnd.oci.image.layer.v1.tar":
                require(layer["digest"] == diff_id, "uncompressed layer differs from rootfs layer ID")
        manifest_id = "sha256:" + PurePosixPath(manifest_file).name
        platform = {key: config[key] for key in ("os", "architecture", "variant") if key in config}
        descriptors[manifest_id] = {"mediaType": OCI_MANIFEST, "digest": manifest_id,
                                    "size": sizes[manifest_file], "platform": platform}
        counts[image_id] = len(layers)

    present = set()
    for descriptor in index["manifests"]:
        identifier = descriptor["digest"]
        expected = descriptors.get(identifier)
        require(expected is not None and identifier not in present and not descriptor.get("urls")
                and not descriptor.get("annotations", {}).get("org.opencontainers.image.ref.name")
                and all(descriptor.get(key) == expected[key] for key in ("mediaType", "size"))
                and descriptor.get("platform", expected["platform"]) == expected["platform"],
                "existing OCI index descriptor differs from the verified archive")
        descriptors[identifier] = {**descriptor, "platform": expected["platform"]}
        present.add(identifier)

    if complete:
        require(present == descriptors.keys(), "OCI index does not include every locked image")
    return canonical({**index, "manifests": list(descriptors.values())}), counts
