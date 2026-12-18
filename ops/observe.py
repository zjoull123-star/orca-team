"""Aggregate readiness only for the single registered test instance. No terminal args or text data."""
from pathlib import Path
from types import SimpleNamespace
import json,os,subprocess as sp,sys,stat,collections
package=Path(__file__).resolve().parents[1]
base=Path((Path((package/'state/project-root').read_text().strip())/'deploy/personal').read_text().strip())
assert base.resolve()==base and base.name=='.ot28-EXAMPLE0' and base.stat().st_uid==os.getuid()
sys.path.insert(0,str(base))
from controller import Personal,m,site,server,app,image,require,org,actor
def sql(cmd):
    return sp.run(['/bin/bash','pg.sh','sql'],cwd=base,input=cmd,text=True,stdout=sp.PIPE,check=True).stdout.strip()
mode=sys.argv[1]
assert mode in ('idle','online','probe','mount','before-entry')
gen=json.loads((base/'conf/directory-binding.json').read_bytes())['generation']
row=json.loads(sql("""SELECT json_agg(q) FROM (SELECT r.org,r.generation,r.host,r.actor,r.space,e.runtime,e.container,p.repo_commit FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation) JOIN team.personal_starts p USING(org,generation) WHERE r.state='ready') q;"""))
assert len(row)==1
row=row[0]
cid=sp.check_output(['/usr/bin/python3','-IB','checks/cid.py'],cwd=base,text=True).strip()
assert row['container']==cid and row['generation']==gen and row['org']==org and row['actor']==actor and not row['repo_commit']
version=(server/'orcad/.version').read_text().strip()
cfg=SimpleNamespace(root=site,server=server,image=image,manager=app/'services/runtime-manager',tools=app/'node',storage=None,artifact_version=version)
r=Personal(cfg,{'action':'observe','row':row})
with r.locked():
    r.require_no_storage_hold()
    rec=r.inspect()
    assert rec['Id']==cid and rec['State']['Running'] and not (r.record/'retired').exists() and not (r.record/'link-isolated').exists()
    if mode in ('idle','before-entry'):
        processes=collections.Counter(line.split()[1] for line in sp.check_output(['/usr/bin/docker','top',cid,'-eo','pid,comm'],text=True).splitlines()[1:])
        assert processes['docker-init']==1 and processes['MainThread']==3 and not (processes.keys()-{'docker-init','MainThread','bash','orca-agents','orca-terminal-h'}),'Runtime has active jobs'
    live=r.live_runtime(rec)
    if mode=='mount':
        print('Mounted runtime is ready, container and registered storage match.')
        sys.exit(0)
    old=m.private_json(r.record/'ready')
    assert old['container']==cid and old['generation']==gen and old['runtime']==row['runtime']
    # A cold start has a fresh process identity. Only the original site's
    # offline refresh.mjs can replace the receipt. Live checks still require
    # the published id, the native process and the registry to match.
    if mode!='before-entry':
        assert old['runtime']==live
    elif old['runtime']!=live:
        print('Same registered container has woken. Original site pre-start must publish the new process.')
    ds=r.devices({**old,'runtime':live})
    inventory=json.loads(sql("SELECT COALESCE(json_agg(device),'[]') FROM team.devices WHERE bound;"))
    assert all(d.get('lastSeenAt') for d in ds) and all(i in {d['deviceId'] for d in ds} for i in inventory)
    if mode in ('idle','before-entry'):
        assert sql("SELECT count(*) FROM team.devices WHERE NOT bound;")=='0'
        assert sql("SELECT count(*) FROM team.workbench_offers WHERE device IS NOT NULL OR expires>now();")=='0'
    if mode=='online':
        for name in ['claude','agy','codex']:
            out=sp.check_output(['/usr/bin/docker','exec',cid,'/server/bin/'+name,'--version'],text=True,timeout=8,stderr=sp.DEVNULL).strip()
            assert out and len(out)<120
        print('Three installed protocol entrypoints respond to --version.')
    print(json.dumps({'ready':True,'same_generation':True,'registered':len(inventory),'devices':len(ds),'version':version,'mode':mode}))
