"""Freeze checks before opening and after retiring the two test instances."""
from pathlib import Path
from hashlib import sha256, file_digest
import sys, subprocess, json, re, stat

def digest(path):
    with path.open('rb') as src:
        return file_digest(src, 'sha256').hexdigest()

program=Path('.lab/p1/built/release/candidate/program')
lock=json.loads(Path('review-p1/freeze-p1.json').read_text())
manifest=program/'SHA256.json'
assert digest(manifest)==lock['newRelease']
files=json.loads(manifest.read_text())['files']
assert {str(p.relative_to(program)) for p in program.rglob('*')}==set(files)|{'SHA256.json'}
for name,(mode,checksum) in files.items():
    path=program/name
    assert stat.S_IMODE(path.lstat().st_mode)==mode and not path.is_symlink()
    assert path.is_dir() if checksum is None else digest(path)==checksum
for name,(mode,checksum) in lock['p1Changes'].items():
    assert files[name]==[mode,checksum] and digest(Path('p1/source/program')/name)==checksum
meta=Path('review-p1/changes-p1.json')
assert digest(meta)==lock['sourceManifest']
source=json.loads(meta.read_text())
for name,(mode,checksum) in {**source['before'],**source['changes']}.items():
    if name.startswith('web03/edge/') and checksum:
        assert digest(Path('.lab')/name)==checksum
print('PASS frozen',lock['newRelease'],len(files),'program objects')
if len(sys.argv)>1:
    from init import sql
    root=Path(sys.argv[1])
    assert re.fullmatch(r'/tmp/orca-n1\.[a-zA-Z0-9]{8}',str(root)) and root.resolve()==root
    scope=sha256(str(root/'workspace/state/native').encode()).hexdigest()
    assert not subprocess.check_output(['docker','ps','-aq','--filter','label=orca-team.personal.scope='+scope]).strip()
    assert sql(root,"""SELECT count(*) FROM team.runtimes WHERE state<>'retired';
        SELECT count(*) FROM team.cleanup_jobs WHERE completed_at IS NULL;
        SELECT count(*) FROM team.sessions""").split()==['0','0','0']
    print('PASS retired and no remaining scoped containers, cleanup jobs or sessions')
