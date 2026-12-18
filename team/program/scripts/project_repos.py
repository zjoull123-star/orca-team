"""Pinned local Git inputs and per-workbench checkout preparation."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import time


def git(*args, cwd, timeout=30):
    env = dict(PATH=os.defpath, GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL="/dev/null", GIT_TERMINAL_PROMPT="0",
               GIT_ALLOW_PROTOCOL="file", LC_ALL="C",
               GIT_AUTHOR_DATE="2026-12-15T00:00:00Z", GIT_COMMITTER_DATE="2026-12-15T00:00:00Z")
    return subprocess.check_output(["git", "-c", "core.hooksPath=/dev/null", *args], cwd=cwd, env=env,
                                   stderr=subprocess.PIPE, text=True, timeout=timeout).strip()


def sources(base):
    config = base / "project-repos.json"
    if not config.exists():
        return {}
    inputs = base / "repositories"
    rows = json.loads(config.read_text())
    result = {}
    for row in rows:
        org, project, commit = (row[key] for key in ("org", "project", "commit"))
        if not all(re.fullmatch(r"[a-z0-9_-]{1,64}", key) for key in (org, project)):
            raise ValueError("invalid project source key")
        source = inputs / org / project
        if source.resolve() != source or not re.fullmatch(r"[a-f0-9]{40}", commit):
            raise ValueError("invalid local project source")
        if git("rev-parse", "--verify", commit + "^{commit}", cwd=source) != commit:
            raise ValueError("pinned commit missing from local source")
        if (org, project) in result:
            raise ValueError("duplicate local project source")
        result[org, project] = source, commit
    return result


def seed_copy(root, source, commit, *, deadline=None, work=None):
    work = root / "work" if work is None else work
    repo = work / "repo"
    marker = root / "project-source"
    def run(*args, cwd):
        remaining = 30 if deadline is None else deadline - time.monotonic()
        if remaining <= 0:
            raise RuntimeError("Project checkout deadline elapsed")
        return git(*args, cwd=cwd, timeout=remaining)

    if marker.exists():
        if (marker.read_text() != commit or repo.is_symlink()
                or (repo / ".git").is_symlink() or not (repo / ".git").is_dir()):
            raise RuntimeError("project checkout or source changed")
        return
    # The controller owns the lock and marker outside the writable runtime mounts.
    # An interruption after rename but before publishing the marker is recoverable.
    if not repo.exists():
        with tempfile.TemporaryDirectory(prefix=".seed-", dir=work) as tmp:
            stage = Path(tmp) / "repo"
            stage.mkdir()
            run("init", "--template=", "-q", cwd=stage)
            run("fetch", "--no-tags", "--depth=1", "--no-write-fetch-head", str(source), commit, cwd=stage)
            run("checkout", "-qb", "workbench", commit, cwd=stage)
            stage.rename(repo)
    if repo.is_symlink() or run("rev-parse", "HEAD", cwd=repo) != commit or run("status", "--porcelain", cwd=repo):
        raise RuntimeError("incomplete project checkout")
    temporary = marker.with_suffix(".tmp")
    temporary.write_text(commit)
    temporary.replace(marker)


def fixture_sources(base):
    rows = []
    for project, marker in (("harbor", "harbor-shared-seed"), ("summit", "summit-shared-seed")):
        source = base / "repositories/lab" / project
        source.mkdir(parents=True)
        filename = "README.md" if project == "harbor" else "sample.txt"
        (source / filename).write_text(marker + "\n")
        git("init", "--template=", "-q", cwd=source)
        git("add", filename, cwd=source)
        git("-c", "user.name=Lab", "-c", "user.email=lab@example.test", "commit", "-qm", "Seed project", cwd=source)
        rows.append(dict(org="lab", project=project, commit=git("rev-parse", "HEAD", cwd=source)))
    (base / "project-repos.json").write_text(json.dumps(rows))
    (base / "project-links").mkdir(mode=0o700)
    return rows
