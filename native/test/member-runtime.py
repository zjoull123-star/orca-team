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


# Member egress proxy: the start script, the proxy config and the firewall agree
# on one bridge address and port, loopback stays direct, internal ranges are refused.
start = (root / "team/program/services/runtime-manager/personal-start.sh").read_text()
proxy = (root / "platform/site/egress-proxy.yaml").read_text()
fw = (root / "platform/site/egress-firewall").read_text()
assert "${ORCA_TEAM_EGRESS_PROXY-http://172.30.250.1:3128}" in start
assert "NO_PROXY=127.0.0.1,localhost,::1" in start and "no_proxy=127.0.0.1,localhost,::1" in start
assert start.index("egress_proxy=") < start.index("exec orca-ide serve")
assert "port: 3128\n" in proxy and "bind-address: 172.30.250.1\n" in proxy and "  - 172.30.250.0/24\n" in proxy
assert "mixed-port" not in proxy and "socks-port" not in proxy and 'external-controller: ""' in proxy
for net in ("0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12",
            "192.0.0.0/24", "192.168.0.0/16", "198.18.0.0/15", "224.0.0.0/4", "240.0.0.0/4"):
    assert f"  - IP-CIDR,{net},REJECT\n" in proxy and net in fw, net
assert proxy.index("REJECT") < proxy.index("GEOIP,CN,DIRECT") < proxy.index("MATCH,OUT")
assert "no-resolve" not in proxy
assert "GW=172.30.250.1" in fw and "PROXY_PORT=3128" in fw
assert '-s "$NET" -d "$GW" -p tcp --dport "$PROXY_PORT" -m conntrack --ctstate NEW -j ACCEPT' in fw
print("PASS egress proxy: bridge-only listener, loopback direct, internal ranges refused")
