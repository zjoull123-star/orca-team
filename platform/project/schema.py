"""One-time setup of the isolated GBOS project database. No access to the personal cluster."""
import os, sys, stat, subprocess as sp, uuid, json, shutil
from pathlib import Path
from hashlib import sha256
os.umask(0o077)
base=Path(__file__).resolve().parent
os.chdir(base)
program=base/'release/program'
sys.path.insert(0,str(program/'bin'))
from pg_first_install import ROLES,SCHEMAS,receipt_setup
from pg_offline import RUNTIME_ROLES
from pg_public_provider import load
def private(dir):
    s=dir.lstat()
    if dir.resolve()!=dir or not stat.S_ISDIR(s.st_mode) or s.st_uid!=os.getuid() or s.st_mode&0o077:
        raise ValueError('private directory required')
def sql(body,db='r2project'):
    return sp.run(['/bin/bash','pg.sh','sql',db],input=body,text=True,check=True,stdout=sp.PIPE).stdout.strip()
def uid(text):
    text=text.strip()
    if str(uuid.UUID(text))!=text:raise ValueError('canonical identity required')
    return text
def write(p,doc):
    with p.open('x') as f:
        f.write(json.dumps(doc,separators=(',',':'),sort_keys=True)+'\n')
    return sha256(p.read_bytes()).hexdigest()
def main(conf):
    for p in [base,base/'db',base/'conf',base/'state',conf]: private(p)
    if os.getuid()==0 or conf==base/'conf' or (base/'conf/binding.json').exists():raise ValueError('requires a fresh site')
    org,actor=[uid((conf/k).read_text()) for k in ('org','actor')]
    project=str(uuid.uuid4())
    pin='75a1cf9b7277312d9763dd5209579d492603bfe0'
    ws=base/'state/project-repositories'
    target=ws/org/pin
    # Use the approved empty tree, without any parent remotes or workspace data.
    seed=base/'seed.git'
    for args,expected in [(['rev-parse','HEAD'],pin),(['ls-tree',pin],''),(['remote'],'')]:
        if sp.check_output(['git','-C',seed,*args],text=True).strip()!=expected:
            raise ValueError('unapproved test source')
    shutil.copytree(seed,target)
    admit=sp.check_output(['/usr/bin/python3','-B',program/'scripts/register_source.py',ws,org,pin],text=True)
    if sql("SELECT current_setting('data_directory')", 'postgres')!=str(base/'db/data'):raise ValueError('wrong project DB')
    sql('CREATE DATABASE r2project;', 'postgres')
    sql('\n'.join(f"CREATE ROLE {r} {'LOGIN' if r in RUNTIME_ROLES else 'NOLOGIN'} NOINHERIT NOSUPERUSER NOBYPASSRLS;" for r in ROLES))
    for schema in SCHEMAS: sql((program/f'services/team-api/postgres/{schema}.sql').read_text())
    sql(receipt_setup(program/'services/team-api/postgres'))
    sql(f"BEGIN; INSERT INTO team.portal_orgs VALUES('{org}','tryout'); INSERT INTO team.org_users(org,actor) VALUES('{org}','{actor}'); COMMIT;")
    sql(admit)
    cfg=base/'conf/provider.json'
    digest=write(cfg,{'format':'orca-team-project-qwen-v1','organization':'tryout','projects':[project]})
    profile=load(cfg,digest)['projects'][project]
    # Bootstrap a single project, using the same actor. No login, passwords,
    # administrator or personal workspace are provisioned by this operation.
    sql(f"""BEGIN;
        SELECT set_config('orca_team.org','{org}',true);
        INSERT INTO team.spaces(org,id,kind) VALUES ('{org}','{project}','project');
        INSERT INTO team.portal_projects(org,id,title) VALUES ('{org}','{project}','GBOS 团队试用');
        INSERT INTO team.memberships(org,space,actor,role,portal_lead)
            VALUES ('{org}','{project}','{actor}','writer',true);
        DO $$ BEGIN
            IF NOT team.configure_project_source('{project}','{pin}') THEN RAISE EXCEPTION 'project source'; END IF;
        END $$;
        INSERT INTO team.portal_audit(org,actor,target,project,action)
            VALUES ('{org}','{actor}','{actor}','{project}','project_created');
        INSERT INTO team.public_ai_profiles(org,project,identity,generation)
            VALUES ('{org}','{project}','{uid(profile["identity"])}','{uid(profile["generation"])}');
        INSERT INTO team.project_tasks(org,project,id,title,state,assignee,author)
            VALUES ('{org}','{project}',gen_random_uuid(),'在电脑上写一份试用稿，用手机接续并发布版本','todo','{actor}','{actor}');
        INSERT INTO team.portal_audit(org,actor,target,project,action)
            VALUES ('{org}','{actor}','{actor}','{project}','task_changed');
        COMMIT;""")
    write(base/'conf/binding.json',dict(org=org,actor=actor,project=project,pin=pin,provider=digest))
    print('Provisioned one test project and a sample task in',len(SCHEMAS),'schemas')
if __name__=='__main__':main(Path(sys.argv[1]))
