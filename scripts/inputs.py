"""Copy the allowlisted offline build inputs outside the checkout, or verify them."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import stat

ROOT = Path(__file__).resolve().parents[1]
LOCK = ROOT / "build" / "inputs.lock.json"


def require(condition, message):
    if not condition:
        raise SystemExit(message)


def file_digest(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def safe(root, name):
    rel = Path(name)
    require(not rel.is_absolute() and ".." not in rel.parts, "Unexpected path in lock")
    f = root / rel
    require(f.resolve() == f, f"Links are not allowed in pinned paths: {rel}")
    return f


def check(inputs, roots=None):
    items = json.loads(LOCK.read_text())
    require(inputs.is_dir() and not inputs.is_relative_to(ROOT) and not ROOT.is_relative_to(inputs),
            "Use a build cache outside the checkout")
    require(inputs.stat().st_uid == os.getuid() and not (inputs.stat().st_mode & 0o077),
            "Use a private cache directory owned by the builder")
    for dest, (source, digest, mode) in items.items():
        target = safe(inputs, dest)
        if roots:
            key, rel = source.split("/", 1)
            origin = safe(roots[key], rel)
            require(origin.is_file(), f"Missing {source}")
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with origin.open("rb") as reader, target.open("xb") as writer:
                shutil.copyfileobj(reader, writer, length=1024*1024)
            target.chmod(mode)
        require(target.is_file() and stat.S_IMODE(target.stat().st_mode) == mode and
                file_digest(target) == digest, f"Unexpected content or mode for {dest}")
    actual = set()
    for p in inputs.rglob("*"):
        require(not p.is_symlink() and (p.is_dir() or p.is_file()), "Unexpected object in build cache")
        if p.is_file():
            actual.add(p.relative_to(inputs).as_posix())
    require(actual == set(items), "Build cache contains unregistered paths")
    print(f"Verified {len(items)} offline build inputs", flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--kit", type=Path, help="Extracted 681f kit with the locked tools and offline stores")
    parser.add_argument("--program", type=Path, help="R2 candidate/lab/program, with the original worker binaries")
    parser.add_argument("--inputs", type=Path, required=True, help="Private directory outside this checkout")
    args = parser.parse_args()
    require(bool(args.kit) == bool(args.program), "Supply both archives or neither")
    dest = args.inputs.resolve()
    roots = None
    if args.kit:
        roots = {"kit": args.kit.resolve(strict=True), "program": args.program.resolve(strict=True)}
        require(not dest.is_relative_to(ROOT) and not any(dest.is_relative_to(root) for root in roots.values()),
                "Use a fresh directory outside the sources and inputs")
        dest.mkdir(mode=0o700, exist_ok=False)
    check(dest, roots)
