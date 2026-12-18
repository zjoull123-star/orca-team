"""Build a child manifest from intact aa369bb4, never rewrite the existing release."""
from pathlib import Path
import json,hashlib,stat,os,sys
a=Path(__file__).resolve().parents[1]
p=Path((a/'state/project-root').read_text())
def sha(path):return hashlib.sha256(path.read_bytes()).hexdigest()
def fail(s):raise SystemExit(s)
def check(x,s):
    if not x:fail(s)
base=p/'release/program/SHA256.json'
parent='aa369bb493b05e5429f4f402384588c4129751cf0055c9d11973328b6df8595e'
check(sha(base)==parent,'Unexpected baseline')
doc=json.loads(base.read_bytes())
root=a/'team/program'
paths={}
for file in root.rglob('*'):
    if file==root/'SHA256.json':continue
    s=file.lstat()
    check(s.st_uid==os.getuid() and (stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode)),'Unexpected file')
    paths[str(file.relative_to(root))]=[stat.S_IMODE(s.st_mode),sha(file) if file.is_file() else None]
check(paths.keys()==doc['files'].keys(),'Missing or added component')
changed={n for n in paths if paths[n]!=doc['files'][n]}
check(changed=={'services/access-gateway/'+x+'.mjs' for x in ('portal','postgres-gateway','project-text')},'Unexpected program changes')
doc.update(parent=parent,files=paths)
doc['components'].extend(['company-subscription-admin-link','project-workspace-subscriptions'])
canonical=(json.dumps(doc,sort_keys=True,separators=(',',':'))+'\n').encode()
lock=root/'SHA256.json'
if sys.argv[1]=='build':
    check(lock.read_bytes()==base.read_bytes(),'Child exists')
    lock.write_bytes(canonical)
    (a/'state/child-program').write_text(sha(lock))
check(lock.read_bytes()==canonical and sha(lock)==(a/'state/child-program').read_text(),'Child manifest mismatch')
print('Project overlay matches',len(paths),'entries, three changes',sha(lock))
