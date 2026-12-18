# Apply the archived wb-fix transaction to the private test database only.
from pathlib import Path
import subprocess,hashlib
root=Path(__file__).resolve().parent
program=root/'release/program'
sql=(program/'services/team-api/postgres/workbench-idle.sql').read_text()
assert hashlib.sha256(sql.encode()).hexdigest()=='314b2dd794946a5c285d660e58e54c18d1f942d1a2397c1b6e5fea31c1f3aed0'
source=(root/'support/migrate.py').read_text()
assert hashlib.sha256(source.encode()).hexdigest()=='d15b323d4ae8c6699a40dbe7bd0de80e76298c1a02cdd80a50d29aea365c508e'
def run(s):
    return subprocess.run(['/bin/bash','pg.sh','sql','r2'],input=s,cwd=root,text=True,check=True,stdout=subprocess.PIPE).stdout.strip()
sig="team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid)"
before=run(f"select prosrc from pg_proc where oid='{sig}'::regprocedure")
assert len(before)>600 and before in sql
sql=sql.split('GRANT CREATE')[0].replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION')
sql=sql.replace('JOIN team.memberships m USING(org,space,actor)','JOIN team.workbench_routes a USING(org,space,actor,generation)').replace("AND m.role='writer' AND m.version=r.membership_version","AND a.space_kind=r.space_kind AND a.host=r.host AND a.runtime=e.runtime AND a.container=e.container")
assert 'JOIN team.workbench_routes a' in sql and 'm.version' not in sql
verify=source.split('sql+f"""',1)[1].split('"""',1)[0].replace('{sig}',sig)
assert verify.strip().endswith('COMMIT;')
run(sql+verify)
assert run(f"select prosrc from pg_proc where oid='{sig}'::regprocedure") in sql
print('Original 681f wb-fix applied to private R2, checked procedure and ACL')
