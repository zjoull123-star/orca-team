"""Offline: per-member egress, opt-in company credentials, native CLI mount. No Docker."""
import importlib.util, json, os, stat, sys, tempfile
from pathlib import Path
from types import SimpleNamespace
root = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("pl", root / "team/program/services/runtime-manager/personal-local.py")
pl = importlib.util.module_from_spec(spec); spec.loader.exec_module(pl)
A, B = "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"

def runtime(tmp, actor=A, commit=None, **config):
    r = object.__new__(pl.Runtime)
    r.config = SimpleNamespace(**config)
    r.binding = {"actor": actor}
    r.commit = commit
    r.calls, r.networks = [], {"none": {}}
    r.inspect = lambda cid=None: {"NetworkSettings": {"Networks": r.networks}}
    r.docker = lambda *a, **k: r.calls.append(a)
    return r

with tempfile.TemporaryDirectory() as t:
    t = Path(t)
    policy = t / "egress.json"
    assert runtime(t).egress_wanted() == "none"
    assert runtime(t, egress_network="team-egress", egress_members=policy).egress_wanted() == "none"
    policy.write_text(json.dumps([A]))
    on = runtime(t, egress_network="team-egress", egress_members=policy)
    assert on.egress_wanted() == "team-egress"
    assert runtime(t, actor=B, egress_network="team-egress", egress_members=policy).egress_wanted() == "none"
    assert runtime(t, commit="0" * 40, egress_network="team-egress", egress_members=policy).egress_wanted() == "none"
    assert on.apply_egress("c") == "team-egress"
    assert on.calls == [("network", "disconnect", "--force", "none", "c"), ("network", "connect", "team-egress", "c")]
    on.networks, on.calls = {"team-egress": {}}, []
    on.apply_egress("c"); assert on.calls == []
    policy.write_text("[]")
    on.apply_egress("c")
    assert on.calls == [("network", "disconnect", "--force", "team-egress", "c"), ("network", "connect", "none", "c")]
    policy.write_text('{"not":"a list"}')
    try: on.egress_wanted(); raise AssertionError("bad policy accepted")
    except RuntimeError: pass
    print("PASS egress: default offline, listed actor only, projects offline, reversible")

    creds, state = t / "company", t / "state"
    creds.mkdir(); state.mkdir()
    target = state / "home/.config/orca-team/company.env"
    r = runtime(t, company_env=creds)
    assert r.sync_company_env(state) is False and not target.exists()
    (creds / (A + ".env")).write_text("# seat for one member\nCLAUDE_CODE_OAUTH_TOKEN=fixture.token_A-1\n")
    assert r.sync_company_env(state) is True
    assert target.read_text() == "CLAUDE_CODE_OAUTH_TOKEN=fixture.token_A-1\n"
    assert stat.S_IMODE(target.stat().st_mode) == 0o600
    assert runtime(t, actor=B, company_env=creds).sync_company_env(state) is False and not target.exists()
    for bad in ["PATH=/tmp\n", "OPENAI_API_KEY=$(id)\n", "LD_PRELOAD=x\n"]:
        (creds / (A + ".env")).write_text(bad)
        try: r.sync_company_env(state); raise AssertionError(bad)
        except RuntimeError: pass
    (creds / (A + ".env")).write_text("OPENAI_API_KEY=fixture\n")
    outside = t / "outside"; outside.mkdir()
    target.unlink(missing_ok=True); target.parent.rmdir()
    (state / "home/.config/orca-team").symlink_to(outside)
    try: r.sync_company_env(state); raise AssertionError("followed a member link")
    except RuntimeError: pass
    assert not any(outside.iterdir())
    print("PASS company env: opt-in per actor, allow-listed keys, 0600, removed on opt-out, no link following")
