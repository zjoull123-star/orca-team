"""Check release data, modes and frozen hashes, independent of mutable project data."""
from pathlib import Path
import os,stat,hashlib,json,sys
root=Path(__file__).resolve().parent
sha=lambda f:hashlib.sha256(f.read_bytes()).hexdigest()
digest=lambda d:hashlib.sha256(json.dumps(d,sort_keys=True,separators=(',',':'),ensure_ascii=False).encode()).hexdigest()
def check(value,what):
    if not value:raise ValueError(what)
def tree(folder):
    items={}
    check(not folder.is_symlink() and folder.is_dir(),folder.name)
    for f in folder.rglob('*'):
        s=f.lstat()
        check(s.st_uid==os.getuid() and (stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode)),'unexpected release entry')
        items[str(f.relative_to(folder))]=[stat.S_IMODE(s.st_mode),sha(f) if stat.S_ISREG(s.st_mode) else None]
    return items
def verify():
    base=root/'release/program'
    spec=json.loads((root/'source-freeze.json').read_bytes())
    check(sha(base/'SHA256.json')==spec['program'],'version mismatch')
    files=tree(base)
    files.pop('SHA256.json')
    check(files==json.loads((base/'SHA256.json').read_bytes())['files'],'release file mismatch')
    check((base/'orca/orcad/.version').read_text().strip()==spec['orcad'],'native identity mismatch')
    for section in ('edge','dist'):
        check(digest(tree(root/'stage'/section))==spec[section],section+' mismatch')
    print('Release',spec['program'],'files and directories',len(files),'edge and both clients match')
if __name__=='__main__':verify()
