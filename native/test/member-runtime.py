"""Offline: per-member egress and native CLI mount. No Docker."""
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

