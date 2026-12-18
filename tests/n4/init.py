"""Isolated R2 only. Create one socket-only PG cluster, TLS identity and local source."""
import os,sys,subprocess as sp,json,re
from pathlib import Path
from uuid import uuid4
os.umask(0o077)
base=Path(__file__).resolve().parents[1]
lab=Path(os.environ['N4_DEPS'])
program=Path(os.environ['N4_PACKAGE'])/'program'
sys.path.insert(0,str(program/'bin'))
from pg_first_install import ROLES,SCHEMAS,receipt_setup
from pg_offline import RUNTIME_ROLES

def pg(root,*args,input=None):
    env={'PATH':'/usr/bin:/bin','LANG':'C','HOME':str(root),
         'LD_LIBRARY_PATH':str(lab/'pg/usr/lib/aarch64-linux-gnu')}
    return sp.run([lab/'pg/usr/lib/postgresql/17/bin'/args[0],*args[1:]],env=env,
                  input=input,text=True,check=True,stdout=sp.PIPE).stdout

def sql(root,body,db='n1'):
    return pg(root,'psql','-XqAt','-h',root,'-p','55427','-U','postgres','-d',db,'-v','ON_ERROR_STOP=1',input=body)

def init(root):
    assert re.fullmatch(r'/tmp/orca-n4\.[a-zA-Z0-9]{8}',str(root)) and root.resolve()==root and not list(root.iterdir())
    assert root.stat().st_uid==os.getuid() and root.stat().st_mode & 0o077 == 0
    (root/'home').mkdir()
    (root/'tmp').mkdir()
    pg(root,'initdb','-D',root/'data','-L',lab/'pg/usr/share/postgresql/17','-U','postgres',
       '--no-locale','-E','UTF8','-A','trust')
    pg(root,'pg_ctl','-w','-D',root/'data','-l',root/'postgres.log','-o',f"-k {root} -p 55427 -h '' -c log_min_error_statement=panic",'start')
    sql(root,'CREATE DATABASE n1;', 'postgres')
    sql(root,'\n'.join(f"CREATE ROLE {r} {'LOGIN' if r in RUNTIME_ROLES else 'NOLOGIN'} NOINHERIT NOSUPERUSER NOBYPASSRLS;" for r in ROLES))
    if os.getenv('N4_MIGRATION')=='1':
        upgrade(root)
        return
    for schema in SCHEMAS:
        print(schema,flush=True)
        sql(root,(program/f'services/team-api/postgres/{schema}.sql').read_text())
    sql(root,receipt_setup(program/'services/team-api/postgres'))
    sp.run(['openssl','req','-x509','-newkey','rsa:2048','-days','1','-nodes','-subj','/CN=portal.team.test',
       '-addext','subjectAltName=DNS:portal.team.test,DNS:*.team.test','-keyout',root/'key','-out',root/'cert'],check=True,stderr=sp.DEVNULL)
    org=str(uuid4())
    pin='75a1cf9b7277312d9763dd5209579d492603bfe0'
    ws=root/'workspace'
    for folder in ['state/native','state/project-repositories','in']:
        (ws/folder).mkdir(parents=True)
    repo=ws/'state/project-repositories'/org/pin
    fixture=Path(os.environ.get('N1_SOURCE',base)).resolve()
    assert sp.check_output(['git','-C',fixture,'rev-parse','HEAD'],text=True).strip()==pin
    assert not sp.check_output(['git','-C',fixture,'ls-tree',pin])
    sp.run(['git','clone','--bare','--single-branch','--no-local','--no-tags','--depth=1','-q',str(fixture),str(repo)],
           env={'PATH':'/usr/bin:/bin','GIT_CONFIG_NOSYSTEM':'1','HOME':str(root)},check=True)
    sp.run(['git','-C',repo,'config','--remove-section','remote.origin'],check=True)
    (root/'org').write_text(org)
    print('schema ready')
def upgrade(root):
    import r2_schema as migration
    import pg_offline as gate
    from hashlib import sha256
    for schema in SCHEMAS[:-3]:
        sql(root,(program/f'services/team-api/postgres/{schema}.sql').read_text())
    sql(root,receipt_setup(program/'services/team-api/postgres'))
    assert sql(root,gate.FENCE).strip()=='t'
    assert sql(root,migration.BEFORE).strip()=='t'
    authority=sql(root,gate.AUTHORITY).strip()
    assert len(authority)==64
    try:
        sql(root,migration.transaction(program,'0'*64))
    except sp.CalledProcessError:
        assert sql(root,migration.BEFORE).strip()=='t'
    else:
        raise AssertionError('authority mismatch accepted')
    tx=migration.transaction(program,authority)
    sql(root,tx)
    assert sql(root,migration.AFTER).strip()=='t'
    assert sql(root,gate.AUTHORITY).strip()==authority
    print('PASS additive migration, authority mismatch atomic rollback, unchanged authority, enforced RLS',sha256(tx.encode()).hexdigest())

if __name__=='__main__': init(Path(sys.argv[1]))
