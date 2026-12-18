"""Verify a source export offline. With .git present, check the proposed Git index."""
import argparse
import collections
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess as sp
import tempfile
import unicodedata

ROOT = Path(__file__).resolve().parents[1]
UPSTREAM = "native/upstream/"
MANDATORY = (
    "README.md", "native/upstream/LICENSE", "native/upstream/pnpm-lock.yaml",
    "native/upstream/mobile/pnpm-lock.yaml", "native/upstream/src/main/runtime/rpc/server/pairing/verified-device-link.ts",
    "native/source/native24/adapter.ts", "native/accounts/service.ts", "native/bridge/native.mjs",
    "team/program/services/team-api/postgres/collaboration.sql",
    "team/program/services/access-gateway/portal.mjs", "team/program/package-lock.json",
    "team/guest/wb-maint2/storage.py", "team/release/team-release", "platform/project/access.mjs",
    "src/account-directory.mjs", "src/gbos.mjs", "src/provider-proxy.mjs", "native/bridge/provider.mjs", "src/accounts-ui.mjs", "ops/switch",
    "build/upstream.json", "build/inputs.lock.json", "scripts/rebuild.py", "scripts/compile",
)
DENY = {"node_modules", ".git", ".ssh", ".gnupg", ".aws", ".secrets", "__pycache__", ".lab",
        "auth.json", "roster.json", "credentials.json", "identity.sha256", "enrollment-email", "id_rsa",
        "id_ed25519", ".env", ".npmrc", ".netrc", ".DS_Store"}
PRIVATE = {"private", "conf", "state", "db", "logs", "proof", "evidence", "home", "backup", "tmp"}
SUFFIXES = (".key", ".pem", ".pfx", ".p12", ".jks", ".sqlite", ".sqlite3", ".parquet", ".db",
            ".sqlite-shm", ".sqlite-wal", ".log", ".har", ".qcow2", ".img", ".pyc", ".tar", ".tar.gz",
            ".tgz", ".zip", ".zst", ".node", ".exe", ".deb", ".dll", ".dylib", ".so", ".bundle")
MAIL = re.compile(rb"[\w.+-]+@[\w.-]+\.(?:com|net|org|io|cn|ae)\b", re.I)


def require(ok, detail):
    if not ok:
        raise SystemExit(detail)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def inventory():
    if (ROOT / ".git").exists():
        records = sp.check_output(["git", "ls-files", "-s", "-z"], cwd=ROOT).split(b"\0")
        for line in records:
            if not line:
                continue
            meta, name = line.split(b"\t", 1)
            mode, oid, stage = meta.decode().split()
            require(mode in ("100644", "100755") and stage == "0", f"Unexpected Git entry {name!r}")
            yield name.decode(), mode, oid
    else:
        for path in ROOT.rglob("*"):
            require(not path.is_symlink(), f"Unexpected link {path}")
            if not path.is_dir():
                yield path.relative_to(ROOT).as_posix(), None, None


def scan(binary):
    # Flag every change to a reviewed upstream file. Never store a matched value or line.
    baseline = json.loads((ROOT / "build/upstream-scan.json").read_text())
    expected = collections.Counter((f["path"], f["line"], f["rule"], f["sha256"]) for f in baseline["records"])
    require(all(p.startswith(UPSTREAM) for p, *_ in expected), "Invalid scan baseline")
    with tempfile.TemporaryDirectory() as tmp:
        result = Path(tmp) / "report.json"
        args = [binary, "dir", "--no-banner", "--no-color", "--redact=100", "--exit-code=20",
                "--report-format=json", "--report-path", str(result), str(ROOT)]
        proc = sp.run(args, stdout=sp.PIPE, stderr=sp.STDOUT, cwd=ROOT)
        require(proc.returncode in (0, 20) and result.is_file(), "Gitleaks failed to complete")
        hits = collections.Counter()
        for row in json.loads(result.read_bytes()):
            p = (ROOT / row["File"]).resolve()
            hits[(p.relative_to(ROOT).as_posix(), row["StartLine"], row["RuleID"], sha(p))] += 1
        for path, line, rule, _ in hits - expected:
            print("Review", path, line, rule)
        require(not hits - expected, "Review new findings before publishing")
        print(f"Gitleaks: {sum(hits.values())} previously reviewed upstream findings, 0 new")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--gitleaks", metavar="EXECUTABLE", help="Optional local Gitleaks binary")
    parser.add_argument("--snapshot", action="store_true", help="Check the R2 snapshot pinned in build/")
    args = parser.parse_args()
    os.chdir(ROOT)
    files = set()
    names = {}
    total = 0
    largest = 0
    upstream_files = 0
    for name, mode, oid in inventory():
        path = Path(name)
        parts = path.parts
        vendor = name.startswith(UPSTREAM)
        require(not path.is_absolute() and ".." not in parts and not DENY.intersection(parts), name)
        require(not name.endswith(SUFFIXES) and not path.name.startswith(".env."), name)
        require(vendor or not PRIVATE.intersection(parts), name)
        canonical = unicodedata.normalize("NFC", name).casefold()
        require(canonical not in names, f"Case collision: {name}")
        names[canonical] = name
        st = path.lstat()
        require(stat.S_ISREG(st.st_mode) and st.st_size <= 8 * 1024**2, f"Review non-file or large blob: {name}")
        content = path.read_bytes()
        require(not content.startswith((b"\x7fELF", b"MZ\x90\x00", b"SQLite format 3\0", b"version https://git-lfs.github.com/spec/v1")),
                f"Review binary input: {name}")
        if mode:
            require((mode == "100755") == bool(st.st_mode & 0o100), f"Executable mode: {name}")
            algo = hashlib.sha1 if len(oid) == 40 else hashlib.sha256
            digest = algo(f"blob {len(content)}\0".encode() + content).hexdigest()
            require(digest == oid, f"Index differs from working tree: {name}")
        if vendor:
            upstream_files += 1
        elif not name.endswith("bubblewrap-copyright"):
            require(not MAIL.search(content), f"Review email address: {name}")
            require(not re.search(rb"-----BEGIN [A-Z ]*PRIVATE KEY-----", content), f"Review private material: {name}")
        files.add(name)
        total += len(content)
        largest = max(largest, len(content))
    require(set(MANDATORY) <= files, f"Missing files: {set(MANDATORY)-files}")
    if args.snapshot:
        data = json.loads(Path("build/upstream.json").read_bytes())
        reference = json.loads(Path("build/release-reference.json").read_bytes())
        require(sha(Path("patches/orca-1.4.310-team.patch")) == reference["patch"], "Patch digest mismatch")
        changed = json.loads(Path("build/upstream-changes.json").read_bytes())
        require(upstream_files == data["sourceFiles"] + 1, "Check vendored tree and nested ignore exception")
        require(len(changed) == data["edits"] + data["additions"], "Change count mismatch")
        for path, expected in changed.items():
            require(UPSTREAM + path in files and sha(Path(UPSTREAM + path)) == expected["after"], path)
        handlers = UPSTREAM + "src/main/runtime/rpc/methods/orchestration/worker/release/"
        require(sum(k.startswith(handlers) for k in files) == 12, "Missing release handlers")
    print(f"Verified {len(files)} files, {total} bytes, largest {largest} bytes")
    if args.gitleaks:
        scan(args.gitleaks)


if __name__ == "__main__":
    main()
