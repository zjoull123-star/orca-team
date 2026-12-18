"""Recover one real import from the dedicated N4_SCOPE=imports disposable fixture."""
from contextlib import contextmanager
from pathlib import Path
from hashlib import sha256
import json, os, re, shutil, stat, subprocess, sys, tempfile
from init import program, pg
import pg_offline as gate
import cold_volume as cold
import project_source as project

# Only the PG transport is replaced. The server uses no TCP, and normal users
# are fenced at the same points as in pg_offline. All data is synthetic.
class PrivatePG:
    def __init__(self,sock):
        self.sock=sock
    def sql(self,cid,db,body,role='postgres'):
        assert db=='n1' and role in ('postgres','team_receipt_operator')
        return pg(self.sock,'psql','-XqAt','-h',self.sock,'-p','55427','-U',role,
                  '-d',db,'-v','ON_ERROR_STOP=1',input=body).strip()

@contextmanager
def cluster(rig,volume):
    sock=Path(tempfile.mkdtemp(dir=rig,prefix='sock-'))
    data=volume/'pgdata'
    assert not (data/'postmaster.pid').exists()
    try:
        pg(sock,'pg_ctl','-w','-D',data,'-l',sock/'server.log','-o',
           f"-k {sock} -p 55427 -h '' -c log_min_error_statement=panic",'start')
        yield PrivatePG(sock)
    finally:
        if (data/'postmaster.pid').exists():
            pg(sock,'pg_ctl','-w','-D',data,'-m','fast','stop')

def inventory(server):
    with gate.fenced_receipt_logins(server,None,'n1'):
        raw=server.sql(None,'n1','SELECT team.capture_receipt_inventory()',role='team_receipt_operator')
    return json.loads(raw)

def observed(server):
    return gate.observed_source(server,None,'n1','lab')

def check(server,volume,n):
    original=json.loads(server.sql(None,'n1',project.INVENTORY))
    assert project.reconcile(volume,original)==1
    assert int(server.sql(None,'n1','SELECT count(*) FROM team.artifact_receipt_restorations'))==n
    assert server.sql(None,'n1',gate.FENCE)=='t'

def run(root):
    assert __debug__ and re.fullmatch(r'/tmp/orca-n4\.[a-zA-Z0-9]{8}',str(root)) and root.resolve()==root
    assert root.stat().st_uid==os.getuid() and stat.S_IMODE(root.stat().st_mode)==0o700
    assert not (root/'data/postmaster.pid').exists()
    fixture=json.loads((root/'cold-fixture.json').read_bytes())
    assert fixture['org']==(root/'org').read_text()
    assert fixture['program']==cold.digest(program/'SHA256.json')
    assert fixture['digest']==sha256('R2 导入收据冷恢复'.encode()).hexdigest()
    scope_id=sha256(str(root/'workspace/state/native').encode()).hexdigest()
    assert not subprocess.check_output(['docker','ps','-aq','--filter','label=orca-team.personal.scope='+scope_id]).strip()
    rig=Path(tempfile.mkdtemp(dir='/tmp',prefix='orca-pg16.'))
    print('Private receipt fixture',rig,flush=True)
    scope={'parent':gate.PARENT,'postgres':gate.PG_DIGEST,'case':os.urandom(32).hex()}
    (rig/'scope.json').write_bytes(cold.encode(scope))
    volume=rig/'source'
    volume.mkdir()
    shutil.copytree(root/'data',volume/'pgdata',symlinks=True)
    ws=root/'workspace'
    src=ws/'in'
    copy=volume/'workspace/in'
    assert src.is_dir() and src.resolve()==src and not copy.exists()
    def skip(where,files):
        if Path(where)==ws: return ['in']
        if Path(where)==ws/'state/native/control' and (Path(where)/'controller.sock').is_socket():
            return ['controller.sock']
        return []
    shutil.copytree(ws,volume/'workspace',symlinks=True,ignore=skip)
    for name in ('work','out'): (volume/'workspace'/name).mkdir(exist_ok=True)
    # Preserve the newly generated receipt's file identity while assembling the
    # cold volume. Restore the original inbox name even if sealing is refused.
    src.rename(copy)
    try:
        with cluster(rig,volume) as server:
            before=observed(server)
            auth,cluster_id,catalog=before
            assert catalog['projects']==[fixture['project']] and catalog['organizationId']==fixture['org']
            rows=inventory(server)
            assert len(rows)==1 and rows[0]['digest']==fixture['digest'] and rows[0]['disposition']=='eligible'
            check(server,volume,0)
            assert before==observed(server)
        key=cold.seal_volume(volume,rig/'snapshot',scope,auth,rows,cluster_id,inventory=catalog)
        info=cold.sealed_snapshot(rig/'snapshot',scope,auth,key)
        assert info['skipped']==[] and info['receipts']==rows
        assert info['files']==cold.volume_manifest(volume)
    finally:
        assert not src.exists()
        copy.rename(src)
    assert cold.object_identity(root,rows[0])[:2]==[rows[0]['old_dev'],rows[0]['old_ino']]
    try:
        cold.restore(rig,'snapshot','blocked','0'*64,key)
    except ValueError:
        assert not (rig/'blocked').exists()
    else: raise AssertionError('stale authority allowed')
    assert cold.restore(rig,'snapshot','restored',auth,key)=='restored'
    restored=rig/'restored'
    assert cold.volume_manifest(restored,restored=True)==info['files']
    assert cold.restore(rig,'snapshot','restored',auth,key)=='unchanged'
    proof=cold.digest(restored/cold.RESTORE_RECORD)
    plan=cold.rebind_plan(rig,'snapshot','restored',auth,key,proof,cluster_id,stopped=True)
    assert len(plan['receipts'])==1
    item=plan['receipts'][0]
    assert (item['old_dev'],item['old_ino'])!=(item['new_dev'],item['new_ino'])
    with cluster(rig,restored) as server:
        assert observed(server)==before
        assert inventory(server)==rows
        try:
            project.reconcile(restored,json.loads(server.sql(None,'n1',project.INVENTORY)))
        except ValueError: pass
        else: raise AssertionError('changed file identity not detected')
        profile=gate.reconcile_receipts(server,None,'n1',plan,rows)
        assert profile=='scoped-maintenance'
        check(server,restored,1)
        current=inventory(server)
        assert current==[dict(rows[0],old_dev=item['new_dev'],old_ino=item['new_ino'])]
        with gate.fenced_receipt_logins(server,None,'n1'):
            data=gate.canonical(plan).decode().strip().replace("'","''")
            replay=server.sql(None,'n1',f"SELECT disposition FROM team.rebind_restored_imports('{data}'::jsonb)",
                              role='team_receipt_operator')
        assert replay=='replayed'
        check(server,restored,1)
        assert observed(server)==before
    with cluster(rig,restored) as server:
        assert observed(server)==before and inventory(server)==current
        check(server,restored,1)
    assert not (restored/'pgdata/postmaster.pid').exists()
    print(json.dumps(dict(program=fixture['program'],synthetic=True,backup=key,profile=profile,projects=1,
        sealed=1,skipped=0,rebound=1,auditRecords=1,replay=replay,receiptReadAfterRestart=True,
        wrongAuthorityRefused=True,oldFileIdentityRefused=True,contentDigest=fixture['digest'],
        filesAndModes=True,sourceReceiptUnchanged=True,authorityUnchanged=True,modelCalls=0)))
if __name__=='__main__':
    os.umask(0o077)
    run(Path(sys.argv[1]))
