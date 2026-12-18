"""Compose the current, project and personal program sources in separate build directories."""
from pathlib import Path
import json
import shutil

ROOT = Path(__file__).resolve().parents[1]
OMIT = json.loads((ROOT / "profiles/omit.json").read_text())
CODE = {"services", "scripts", "bin", "packages", "share"}
IGNORE = shutil.ignore_patterns(".git", ".cache", "node_modules", "__pycache__", "dist", "*.pyc", "out",
                                ".env", ".env.*", "*.sqlite", "*.sqlite-*", "accounts-client.mjs", "agy-guard")


def compose(name, target):
    """Reconstruct a profile without altering the active Team sources."""
    if name not in OMIT:
        raise ValueError(name)
    overrides = ROOT / "profiles" / name / "program"
    current = ROOT / "team/program"
    removed = set(OMIT[name])
    files = {p.relative_to(current).as_posix(): p for d in CODE for p in (current / d).rglob("*") if p.is_file()}
    if not removed.issubset(files):
        raise ValueError("Unknown path in profile")
    for f in sorted(overrides.rglob("*")):
        if f.is_file():
            rel = f.relative_to(overrides)
            if rel.parts[0] not in CODE or rel.as_posix() in removed:
                raise ValueError(f"Profile collision at {rel}")
            files[rel.as_posix()] = f
    target.mkdir(parents=True, exist_ok=False)
    for dest in sorted(set(files) - removed):
        f = files[dest]
        if f.is_symlink():
            raise ValueError(f"Unexpected link {dest}")
        name_to_write = target / dest
        name_to_write.parent.mkdir(exist_ok=True, parents=True)
        shutil.copy2(f, name_to_write)


def assemble(work):
    for name in ("src", "team", "native", "stage", "lab", "platform", "ops", "profiles", "rollout", "packaging"):
        shutil.copytree(ROOT / name, work / name, ignore=IGNORE)
    compose("personal", work / "native/lab/program")
    compose("project", work / "profiles/base/program")
    # The original revision belongs to the vendored Orca snapshot. The parent Team
    # repository HEAD has a different identity and changes on each subsequent commit.
    pin = json.loads((ROOT / "build/upstream.json").read_text())["commit"]
    if len(pin) != 40 or any(c not in "0123456789abcdef" for c in pin):
        raise ValueError("Invalid upstream identity")
    entry = work / "native/upstream/config/scripts/build-identity/build-source-commit.mjs"
    text = entry.read_text()
    expression = "execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()"
    if text.count(expression) != 1:
        raise ValueError("Check upstream build identity helper")
    entry.write_text(text.replace(expression, repr(pin)))


if __name__ == "__main__":
    assemble(Path.cwd())
