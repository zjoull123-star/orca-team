import os,sys,tempfile,hashlib
from pathlib import Path
program=Path('/srv/orca-team/release/candidate/program')
volume=Path('/srv/orca-team/state/installed/volumes')
sys.path.insert(0,str(program/'bin'))
import pg_offline as gate
assert os.getuid()==1000
os.umask(0o077)
sql=(program/'services/team-api/postgres/workbench-idle.sql').read_text()
assert hashlib.sha256(sql.encode()).hexdigest()=='314b2dd794946a5c285d660e58e54c18d1f942d1a2397c1b6e5fea31c1f3aed0'
sql=sql.split('GRANT CREATE')[0].replace('CREATE FUNCTION','CREATE OR REPLACE FUNCTION')
sql=sql.replace('JOIN team.memberships m USING(org,space,actor)','JOIN team.workbench_routes a USING(org,space,actor,generation)').replace("AND m.role='writer' AND m.version=r.membership_version","AND a.space_kind=r.space_kind AND a.host=r.host AND a.runtime=e.runtime AND a.container=e.container")
assert 'JOIN team.workbench_routes a' in sql and 'm.version' not in sql
sig="team.workbench_idle_transition(uuid,uuid,text,uuid,uuid,text,text,uuid,uuid)"
with tempfile.TemporaryDirectory(prefix='orca-pg-ctl.') as d:
 control=Path(d)
 socket=control/'socket'
 socket.mkdir(mode=0o700)
 with gate.docker_env(control) as env:
  db=gate.DockerClient(env)
  try:
   pg=db.postgres(volume,socket,control,os.urandom(16).hex(),'orca_team',image='sha256:2108dbb856c681dee6811a0bba8d92fad8a84225f447599118e8275547fb32a3',maintenance=True)
   before=db.sql(pg,'orca_team',f"select prosrc from pg_proc where oid='{sig}'::regprocedure")
   assert before.strip() in (program/'services/team-api/postgres/workbench-idle.sql').read_text() and len(before)>600
   db.sql(pg,'orca_team',sql+f"""
DO $$ BEGIN
IF NOT EXISTS(SELECT 1 FROM pg_proc WHERE oid='{sig}'::regprocedure AND prosecdef AND proowner='team_identity'::regrole AND has_function_privilege('team_workbench_worker',oid,'EXECUTE') AND NOT has_function_privilege('team_portal',oid,'EXECUTE')) THEN RAISE EXCEPTION 'invalid ACL'; END IF;
END $$;
COMMIT;""")
  finally:db.stop()
