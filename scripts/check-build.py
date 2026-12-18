"""Verify the offline release outputs, including every file covered by the web catalog."""
import hashlib
import json
from pathlib import Path
import sys

base = Path(sys.argv[1]).resolve(strict=True)
dist = base / "stage/dist"
version = (base / "native/lab/program/orca/orcad/.version").read_text().strip()
catalog = json.loads((dist / "catalog.json").read_bytes())


def digest(path):
    if path.is_symlink() or not path.is_file() or path.resolve() != path:
        raise SystemExit(f"Unexpected build file: {path}")
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def match(actual, expected, key):
    if actual != expected:
        raise SystemExit(f"Unexpected {key}: {actual}")


match(list(catalog), [version], "catalog versions")
key = catalog[version]
if len(key) != 64 or any(c not in "0123456789abcdef" for c in key):
    raise SystemExit("Malformed web manifest ID")
web = dist / key
match(digest(web / "manifest.json"), key, "web digest")
manifest = json.loads((web / "manifest.json").read_bytes())
match(manifest["artifact"], version, "version")
match(manifest["desktopVersion"], "1.4.310", "desktop")
if any(f.is_symlink() for f in web.rglob("*")):
    raise SystemExit("Link inside generated assets")
paths = {f.relative_to(web).as_posix() for f in web.rglob("*") if f.is_file()} - {"manifest.json"}
if paths != set(manifest["files"]) or not {"desktop/web-index.html", "mobile/web-index.html", "choose.js"} <= paths:
    raise SystemExit("Incomplete desktop/mobile bundle")
for name in paths:
    match(digest(web / name), manifest["files"][name], name)
for f in ["native/upstream/out/cli/index.js", "native/account-runtime/service.cjs", "src/accounts-client.mjs", "src/subscription-native.cjs",
          "native/lab/program/orca/orcad/orcad-server.js", "native/lab/program/orca/orcad/orcad.js",
          "team/web03/edge/provider-links.mjs", "src/agy-guard", "team/program/services/team-api/postgres/r2-code.sql"]:
    print(digest(base / f), f)
print(f"{version} {len(paths)} desktop and mobile files verified, catalog {key}")

if sys.argv[2:] == ["--snapshot"]:
    repo = Path(__file__).resolve().parents[1]
    refs = json.loads((repo / "build/release-reference.json").read_text())
    match(catalog, refs["webCatalog"], "catalog")
    for path, expected in refs["files"].items():
        match(digest(base / path), expected, path)
    for folder, rule in refs["trees"].items():
        d = base / folder
        prefixes = rule["firstLevel"]
        members = sorted(p for p in d.rglob("*") if p.is_file() and
                         (not prefixes or p.relative_to(d).parts[0] in prefixes))
        lines = "".join(f"{digest(p)}  {p.relative_to(d).as_posix()}\n" for p in members)
        match(len(members), rule["count"], folder)
        match(hashlib.sha256(lines.encode()).hexdigest(), rule["sha256"], folder)
        print("Matched", folder, len(members))
elif sys.argv[2:]:
    raise SystemExit("Expected an output directory and optional --snapshot")
