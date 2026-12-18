from pathlib import Path
import sys,subprocess,os,uuid
os.umask(0o077)
base=Path(__file__).resolve().parent
os.chdir(base)
program=base/'release/program'
sys.path.insert(0,str(program/'bin'))
from pg_first_install import ROLES,SCHEMAS,receipt_setup
from pg_offline import RUNTIME_ROLES
def sql(s,db='r2'):
    subprocess.run(['bash','pg.sh','sql',db],input=s,text=True,check=True,stdout=subprocess.DEVNULL)
sql('CREATE DATABASE r2;', 'postgres')
sql('\n'.join(f"CREATE ROLE {r} {'LOGIN' if r in RUNTIME_ROLES else 'NOLOGIN'} NOINHERIT NOSUPERUSER NOBYPASSRLS;" for r in ROLES))
for s in SCHEMAS:
    sql((program/f'services/team-api/postgres/{s}.sql').read_text())
sql(receipt_setup(program/'services/team-api/postgres'))
org=str(uuid.uuid4())
actor=str(uuid.uuid4())
(base/'conf/org').write_text(org)
(base/'conf/actor').write_text(actor)
sql(f"BEGIN; INSERT INTO team.portal_orgs VALUES('{org}','tryout'); INSERT INTO team.org_users(org,actor) VALUES('{org}','{actor}'); COMMIT;")
print('R2 test database initialized with',len(SCHEMAS),'schemas')
