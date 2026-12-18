import json,hashlib,sys
from pathlib import Path
def hashof(f):
 with f.open('rb') as d:return hashlib.file_digest(d,'sha256').hexdigest()
def snap(path):
 return {str(f.relative_to(path)):[f.stat().st_mode&511, hashof(f) if f.is_file() else None] for f in sorted(path.rglob('*'))}
p=Path('lab/program')
t=snap(p)
key=p/'SHA256.json'
prod=json.loads(key.read_text())['files']
delta={k:t[k] for k in t if k!='SHA256.json' and prod.get(k)!=t[k]}
assert set(delta)=={'orca/bin/claude','orca/bin/fixture.cjs'} and set(t).issuperset(prod),list(delta)[:10]
web=Path('lab/web03')
cat=json.loads((web/'dist/catalog.json').read_text())
release=next(iter(cat.values()))
out=web/'dist'/release
assert hashof(out/'manifest.json')==release
assert all(hashof(out/k)==h for k,h in json.loads((out/'manifest.json').read_text())['files'].items())
def digest(obj):return hashlib.sha256(json.dumps(obj,sort_keys=True,separators=(',',':')).encode()).hexdigest()
identity=dict(candidate=hashof(key),testProgram=digest(t),testWeb=digest(snap(web)),overlays=delta,release=release,orcad=next(iter(cat)))
Path('evidence/identity.json').write_text(json.dumps(identity,sort_keys=True,indent=2)+'\n')
print('checked',identity['candidate'],identity['testProgram'])
