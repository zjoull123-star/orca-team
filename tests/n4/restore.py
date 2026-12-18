"""Exercise the ordinary cold copy with the stopped synthetic test only."""
import os, re, stat, sys, tempfile, shutil, subprocess, json
from contextlib import contextmanager
from pathlib import Path
from hashlib import sha256
from init import pg, sql, program
import cold_volume as cold
from pg_offline import AUTHORITY, FENCE

def hash_text(s):
    return sha256(s.encode()).hexdigest()

@contextmanager
def cluster(rig,volume):
    sock=Path(tempfile.mkdtemp(dir=rig,prefix='sock-'))
    data=volume/'pgdata'
    assert not (data/'postmaster.pid').exists()
    pg(sock,'pg_ctl','-w','-D',data,'-l',sock/'server.log','-o',f"-k {sock} -p 55427 -h '' -c log_min_error_statement=panic",'start')
    try:
        yield lambda q:sql(sock,q).strip()
    finally:
        pg(sock,'pg_ctl','-w','-D',data,'-m','fast','stop')

def run(root):
    assert __debug__ and root.resolve()==root and re.fullmatch(r'/tmp/orca-n4\.[a-zA-Z0-9]{8}',str(root))
    assert stat.S_IMODE(root.stat().st_mode)==0o700 and root.stat().st_uid==os.getuid()
    assert not (root/'data/postmaster.pid').exists()
    rig=Path(tempfile.mkdtemp(dir='/tmp',prefix='orca-pg16.'))
    print('Private recovery fixture',rig)
    expected_org=(root/'org').read_text()
    assert re.fullmatch('[a-f0-9-]{36}',expected_org)
    meta=json.loads((program/'SHA256.json').read_text())
    scope={'parent':cold.digest(program/'SHA256.json'),'postgres':meta['postgres']['id'].removeprefix('sha256:'),
           'case':hash_text(expected_org)}
    (rig/'scope.json').write_bytes(cold.encode(scope))
    volume=rig/'source'
    volume.mkdir()
    shutil.copytree(root/'data',volume/'pgdata',symlinks=True)
    control=root/'workspace/state/native/control'
    def skip_socket(where,items):
        return ['controller.sock'] if Path(where)==control and (control/'controller.sock').is_socket() else []
    shutil.copytree(root/'workspace',volume/'workspace',symlinks=True,ignore=skip_socket)
    for part in ('out','work'):
        (volume/'workspace'/part).mkdir(exist_ok=True)
    return continue_recovery(rig,volume,expected_org,scope)

def continue_recovery(rig,volume,expected_org,scope):
    def evidence(q):
        assert q('SELECT org FROM team.portal_orgs')==expected_org
        assert q(FENCE)=='t'
        assert q("SELECT count(*) FROM team.code_requests WHERE state IN ('pushing','merging')")=='0'
        assert q("SELECT count(*) FROM team.public_ai_runs WHERE state IN ('queued','starting','running','review') OR cleanup IN ('pending','retry')")=='0'
        assert q("SELECT count(*) FROM team.artifact_imports")=='0'
        counts=[int(q('SELECT count(*) FROM team.'+table)) for table in
                ['text_drafts','public_messages','artifact_versions','account_events','code_requests']]
        assert all(n>0 for n in counts)
        assert q("SELECT count(*) FROM team.account_events e JOIN team.org_users u ON u.actor=e.target WHERE e.event='rejoined' AND NOT u.enabled")=='1'
        assert q("SELECT count(*) FROM team.public_ai_decisions WHERE published_sequence IS NOT NULL")=='1'
        assert q("SELECT count(*) FROM team.public_ai_runs WHERE answer IS NOT NULL")=='0'
        commit=q("SELECT git_commit FROM team.project_tasks WHERE git_commit IS NOT NULL")
        assert re.fullmatch('[a-f0-9]{40}',commit)
        project=q("SELECT id FROM team.portal_projects")
        assert re.fullmatch('[a-f0-9-]{36}',project)
        hashes=[hash_text(q("SELECT to_jsonb(t)::text FROM team."+name+" t ORDER BY 1")) for name in [
            'code_requests','text_drafts','project_tasks','account_events','artifact_versions','public_messages','public_ai_runs','public_ai_decisions']]
        return q(AUTHORITY),counts,commit,project,hashes
    with cluster(rig,volume) as read:
        before=evidence(read)
    key=cold.capture(rig,'source','snapshot',before[0])
    try:
        cold.restore(rig,'snapshot','blocked','0'*64,key)
    except ValueError:
        assert not (rig/'blocked').exists()
    else:
        raise AssertionError('stale authority unexpectedly accepted')
    assert cold.restore(rig,'snapshot','restored',before[0],key)=='restored'
    restored=rig/'restored'
    assert cold.volume_manifest(restored)==cold.volume_manifest(volume)
    assert cold.restore(rig,'snapshot','restored',before[0],key)=='unchanged'
    project=restored/'workspace/state/project-remotes'/expected_org/before[3]
    env={'HOME':str(rig),'PATH':'/usr/bin:/bin','GIT_CONFIG_NOSYSTEM':'1'}
    assert subprocess.check_output(['git','-C',project,'rev-parse','refs/heads/main'],text=True,env=env).strip()==before[2]
    assert 'reviewed' in subprocess.check_output(['git','-C',project,'show','main:src/note.ts'],text=True,env=env)
    with cluster(rig,restored) as read:
        assert evidence(read)==before
    print(json.dumps(dict(program=scope['parent'],coldSnapshot=key,tables=8,
        drafts=before[1][0],posts=before[1][1],versions=before[1][2],accountEvents=before[1][3],
        requests=before[1][4],main=before[2],staleAuthorityRefused=True,allFilesMatched=True,oldSessions=0,
        newRequests=0,reopen='unchanged',imports=0,synthetic=True)))

if __name__=='__main__':
    os.umask(0o077)
    run(Path(sys.argv[1]))
