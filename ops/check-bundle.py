"""Check both native clients and the content digest used by the existing Orcad."""
from pathlib import Path
import hashlib,json,os,stat
base=Path(__file__).resolve().parents[1]
def read(p):return p.read_text().strip()
project=Path(read(base/'state/project-root'))
site=Path(read(project/'deploy/personal'))
version=read(site/'support/server/orcad/.version')
dist=base/'stage/dist'
catalog=json.loads((dist/'catalog.json').read_bytes())
assert set(catalog)=={version}
release=catalog[version]
assert {p.name for p in dist.iterdir()}=={'catalog.json',release}
def sha(p):
    assert p.is_file() and p.resolve()==p
    return hashlib.sha256(p.read_bytes()).hexdigest()
root=dist/release
assert sha(root/'manifest.json')==release
manifest=json.loads((root/'manifest.json').read_bytes())
assert manifest['artifact']==version and manifest['desktopVersion']=='1.4.310'
assert set(manifest['files'])=={str(p.relative_to(root)) for p in root.rglob('*') if p.is_file()}-{'manifest.json'}
for k,v in manifest['files'].items():assert sha(root/k)==v
for mode in ('desktop','mobile'):
    assert (root/mode/'web-index.html').exists()
for p in [base,base/'state',base/'state/profiles',base/'state/tmp']:
    assert p.resolve()==p and p.is_dir() and stat.S_IMODE(p.stat().st_mode)==0o700 and p.stat().st_uid==os.getuid()
for cli in ('.local/bin/claude','.local/bin/agy','.npm-global/bin/codex'):
    assert os.access(base.parent/cli,os.X_OK)
print('Orca',version,'desktop + Expo',release,len(manifest['files']),'files verified')
