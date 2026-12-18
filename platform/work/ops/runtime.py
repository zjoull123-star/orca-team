"""Freeze and atomically replace only the test instance's binary overlay, preserving its mounts."""
from pathlib import Path
import hashlib,json,os,stat,sys,subprocess as sp,tempfile
if not __debug__: raise SystemExit('checks must be enabled')
os.umask(0o077)
pkg=Path(__file__).resolve().parents[1]
project=Path((pkg/'state/project-root').read_text().strip())
site=Path((project/'deploy/personal').read_text().strip())
assert site==Path('/home/orca/.ot28-EXAMPLE0') and site.resolve()==site and site.stat().st_uid==os.getuid() and site.stat().st_mode&0o077==0
root=site/'support/server'
data=pkg/'rollout'
names=('prior','next')
keys=('refresh.mjs','receipt.py','checks/site.sha256')
version={'prior':'0.1.0+c305ba3bbebb','next':'0.1.0+97bdd03e3878'}
server=lambda n:pkg/'native/builds'/n
src=lambda n,k:server(n)/k[15:] if k.startswith('support/server/') else data/n/k
def sha(p):
    with p.open('rb') as s:return hashlib.file_digest(s,'sha256').hexdigest()
def identity(p):
    s=p.lstat()
    assert s.st_uid==os.getuid() and (stat.S_ISDIR(s.st_mode) or stat.S_ISREG(s.st_mode)) and s.st_mode&0o022==0
    return [stat.S_IMODE(s.st_mode),None if p.is_dir() else sha(p)]
def scan(r,base):
    assert r.resolve()==r and base.resolve()==base and r.is_dir()
    return {**{'support/server/'+p.relative_to(r).as_posix():identity(p) for p in r.rglob('*')},
            **{k:identity(base/k) for k in keys}}
def inventory(n):return scan(server(n),data/n)
def build():
    assert sha(data/'prior/checks/site.sha256')=='efeb726cb52d5a0c7de8d7630a442dff0922fddda510005a774e11089fda8cca'
    for k in keys[:2]:
        prior=src('prior',k).read_text()
        assert prior.count(version['prior'])==1
        src('next',k).write_text(prior.replace(version['prior'],version['next']))
    assert stage()=={version['next']:next(iter(stage().values()))}
    index=dict(line.split('  ',1)[::-1] for line in src('prior',keys[-1]).read_text().splitlines())
    for k,digest in index.items():assert sha(site/k)==digest,k
    for k in list(keys[:2])+['support/server/'+p.relative_to(server('next')).as_posix() for p in server('next').rglob('*') if p.is_file()]:
        index[k]=sha(src('next',k))
    src('next',keys[-1]).write_text(''.join(f'{v}  {k}\n' for k,v in index.items()))
    trees={n:inventory(n) for n in names}
    for n in names:
        assert (server(n)/'orcad/.version').read_text().strip()==version[n]
    assert scan(root,site)==trees['prior']
    for p in (pkg/'native/bridge').iterdir():
        assert identity(p)==identity(server('next')/'bin'/p.name)
    with (data/'runtime-lock.json').open('x') as f:json.dump(trees,f,sort_keys=True,indent=1)
def stage():return json.loads((pkg/'stage/dist/catalog.json').read_bytes())
def verify(n):
    assert n in names
    assert scan(root,site)==trees[n],'Runtime or overlay does not match frozen release'
    sp.run(['/usr/bin/sha256sum','-c','--quiet','checks/site.sha256'],cwd=site,check=True)
    if n=='next':
        assert list(stage())==[version[n]]
        node=project/'release/program/node/bin/node'
        sp.run([node,'--input-type=module','-e',"await import('./stage/edge/local.mjs')"],cwd=pkg,check=True)
    print('Verified',n,version[n],len(trees[n]),'registered paths')
def install(n):
    assert n in names
    for service in ['orca-r2-test-engine','orca-r2-test-site']:
        assert sp.check_output(['/usr/bin/systemctl','--user','show','-p','ActiveState','--value',service],text=True).strip()=='inactive'
    assert sp.check_output(['/usr/bin/python3','-IB','checks/cid.py','--status'],cwd=site,text=True).strip()=='exited'
    old=scan(root,site)
    assert inventory(n)==trees[n]
    assert all(old.get(k) in (trees['prior'].get(k),trees['next'].get(k)) for k in old.keys()|changed)
    assert all(old.get(k)==v for k,v in trees['prior'].items() if k not in changed)
    for k in sorted(changed-set(keys))+list(keys):
        if old.get(k)==trees[n].get(k):continue
        p=site/k
        assert p.resolve()==p and p.parent.resolve()==p.parent and not p.is_symlink()
        if k not in trees[n]:
            assert n=='prior' and k.startswith('support/server/bin/') and identity(p)==trees['next'][k]
            p.unlink()
        else:
            inp=src(n,k)
            assert identity(inp)==trees[n][k]
            with tempfile.NamedTemporaryFile(dir=p.parent,prefix='.gbos-',delete=False) as f:
                f.write(inp.read_bytes())
                f.flush()
                os.fchmod(f.fileno(),trees[n][k][0])
                os.fsync(f.fileno())
            os.replace(f.name,p)
        fd=os.open(p.parent,os.O_DIRECTORY)
        try:os.fsync(fd)
        finally:os.close(fd)
    verify(n)
if sys.argv[1]=='build':build()
trees=json.loads((data/'runtime-lock.json').read_bytes())
changed={k for k in trees['prior'].keys()|trees['next'].keys() if trees['prior'].get(k)!=trees['next'].get(k)}
expected={'support/server/'+s for s in ['VERSION','orcad/.version','orcad/orcad.js','orcad/orcad-server.js',
          'bin/agy','bin/claude','bin/cloud-response.mjs','bin/drivers.mjs','bin/native.mjs','bin/routes.json','bin/team-models.json']}|set(keys)
assert changed==expected and trees['prior'].keys()<=trees['next'].keys()
if sys.argv[1]=='install':install(sys.argv[2])
elif sys.argv[1]=='verify':verify(sys.argv[2])
elif sys.argv[1]=='frozen':
    for n in names:assert inventory(n)==trees[n]
    print('Binary overlay and recovery inventory verified.')
elif sys.argv[1]=='build':verify('prior')
else:raise SystemExit('Unexpected runtime mode')
