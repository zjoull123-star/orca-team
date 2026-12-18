"""Freeze checks before opening and after retiring the isolated R2 instances."""
from pathlib import Path
from hashlib import sha256, file_digest
import sys, subprocess, json, re, stat

def digest(path):
    with path.open('rb') as src:
        return file_digest(src, 'sha256').hexdigest()

import os
lab=Path(os.environ['N4_PACKAGE'])
program=lab/'program'
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'review'))
from build import tree,digest as tree_hash
lock=json.loads((lab.parent/'manifest.json').read_text())
assert digest(program/'SHA256.json')==lock['program']
assert tree_hash(tree(lab/'web03/edge'))==lock['edge'] and tree_hash(tree(lab/'web03/dist'))==lock['dist']
files=json.loads((program/'SHA256.json').read_text())['files']
assert tree(program)=={**files,'SHA256.json':[0o644,lock['program']]}
print('PASS frozen',lock['program'],len(files),'program objects')
if len(sys.argv)>1:
    from init import sql
    root=Path(sys.argv[1])
    assert re.fullmatch(r'/tmp/orca-n4\.[a-zA-Z0-9]{8}',str(root)) and root.resolve()==root
    scope=sha256(str(root/'workspace/state/native').encode()).hexdigest()
    assert not subprocess.check_output(['docker','ps','-aq','--filter','label=orca-team.personal.scope='+scope]).strip()
    assert sql(root,"""SELECT count(*) FROM team.runtimes WHERE state<>'retired';
        SELECT count(*) FROM team.cleanup_jobs WHERE completed_at IS NULL;
        SELECT count(*) FROM team.sessions""").split()==['0','0','0']
    print('PASS retired and no remaining scoped containers, cleanup jobs or sessions')
