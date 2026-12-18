def owned(p):
 try:
  paths=(p.parent.parent,p.parent,p)
  return all(i.resolve()==i and i.stat().st_uid==1000 and not i.stat().st_mode&0o077 for i in paths) and p.is_socket()
 except OSError:return False
import subprocess, pathlib, json, re, sys
P=pathlib.Path
root=P('/srv/orca-team')
target=root/'state/installed'
g=sys.argv[1]
assert re.fullmatch('[0-9a-f-]{36}',g)
record=target/'volumes/workspace/state/native/registry'/g/'ready'
r=json.loads(record.read_bytes())
cid=r['container']
assert r['generation']==g and re.fullmatch('[0-9a-f]{64}',cid)
status=subprocess.check_output(['/usr/bin/docker','--host','unix:///var/run/docker.sock','inspect','--format','{{.State.Status}}',cid],timeout=5).strip()
if status==b'running':sys.exit(0)
assert status==b'exited'
routes=[p for p in P('/tmp').glob('orca-pg-ctl.*/https/portal.sock') if owned(p)]
assert len(routes)==1
subprocess.run([root/'release/team-release','workbench-wake',target,routes[0],g],check=True,timeout=60)
