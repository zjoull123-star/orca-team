// The project side is a distinct data plane. There is no external password login
// and the projects never have a WebSocket or a workbench-origin ticket.
import {createRequire} from 'node:module'
import {readFileSync,lstatSync,realpathSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
import {join} from 'node:path'
import {strict as assert} from 'node:assert'
import {randomBytes,createHash} from 'node:crypto'
import https from 'node:https'
import {startPostgresGateway} from '../team/program/services/access-gateway/postgres-gateway.mjs'
import {localPersonalRuntime} from '../team/program/services/runtime-manager/personal-local.mjs'
import {passwordHash} from '../team/program/services/team-api/account-credentials.mjs'
import {ProjectQwen} from '../team/program/packages/orca-adapter/project-qwen.mjs'
import {portalServer} from '../team/web03/edge/portal.mjs'
import {allowed} from '../team/web03/edge/routes.mjs'
const {Client}=createRequire(new URL('../team/program/services/team-api/postgres/pool.mjs',import.meta.url))('pg')
import {teamService} from './team.mjs'
const base=readFileSync(new URL('../state/project-root',import.meta.url),'utf8').trim()
assert.match(base,/^\/home\/orca\/\.r30\.[A-Za-z0-9]{8}$/)
const abs=(...p)=>join(base,...p)
const binding=JSON.parse(readFileSync(abs('conf/binding.json')))
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
assert.match(binding.project,uuid)
const board='/projects/tryout/'+binding.project
const model='/run/user/'+process.getuid()+'/orca-team-35b/inference.sock'
function ensureSocket(p) {
  const s=lstatSync(p)
  assert.ok(s.isSocket() && s.uid===process.getuid() && realpathSync(p)===p && !(s.mode&0o077))
}
export function projectRoute(method,path) {
  if (path===board+'/open') return method==='POST'
  if (path==='/projects') return method==='GET'
  if (path===board+'/members') return false
  return (path===board||path.startsWith(board+'/')||path.startsWith('/v1/threads/')||
    path==='/discussion.js'||path==='/portal.css'||path==='/logout') && allowed(method,path)
}
export async function startProject({org,actor,user,tls,portal,agent,listen,roster}) {
  const program=join(import.meta.dirname,'../team/program')
  const child=readFileSync(new URL('../state/child-program',import.meta.url),'utf8').trim()
  assert.equal(createHash('sha256').update(readFileSync(join(program,'SHA256.json'))).digest('hex'),child)
  assert.equal(roster.org,org)
  assert.equal(roster.project,binding.project)
  assert.ok(roster.members.every(m=>uuid.test(m.actor)))
  const frozen=JSON.parse(readFileSync(abs('source-freeze.json')))
  assert.ok(createHash('sha256').update(readFileSync(abs('release/program/SHA256.json'))).digest('hex')===frozen.program)
  assert.ok(org===binding.org&&actor===binding.actor&&user==='owner01')
  const provider=JSON.parse(execFileSync('/usr/bin/python3',['-IB','-c',
    'import sys,json,pathlib;sys.path.insert(0,sys.argv[1]);import pg_public_provider as p;print(json.dumps(p.load(pathlib.Path(sys.argv[2]),sys.argv[3])))',
    join(program,'bin'),abs('conf/provider.json'),binding.provider],{timeout:5000}))
  const profile=provider.projects[binding.project]
  assert.ok(provider.kind==='local-qwen' && provider.organization==='tryout' && Object.keys(provider.projects).length===1 && profile)
  const controlSocket=abs('state/native/control/controller.sock'), git=abs('git/git.sock')
  for(const s of [model,controlSocket,git])ensureSocket(s)
  const broker=new ProjectQwen(provider,model)
  const host=abs('db'),port=55430,database='r2project'
  const db=new Client({host,port,user:'postgres',database,connectionTimeoutMillis:4000})
  const bridges=new Map(roster.members.map(m=>[m.actor,randomBytes(31).toString('hex')]))
  await db.connect()
  try {
    const info=await db.query(`SELECT 1 FROM team.portal_orgs o JOIN team.org_users u USING(org)
      JOIN team.memberships m USING(org,actor)
      JOIN team.public_ai_profiles p ON p.org=m.org AND p.project=m.space
      JOIN team.project_sources s ON s.org=p.org AND s.project=p.project
      WHERE o.slug='tryout' AND o.org=$1 AND u.actor=$2 AND u.enabled AND m.space=$3 AND m.portal_lead AND m.role='writer'
      AND p.enabled AND p.identity=$4 AND p.generation=$5 AND s.commit_hash=$6
      AND (SELECT count(*) FROM team.portal_projects)=1
      AND NOT EXISTS(SELECT FROM team.org_users WHERE org<>$1 OR actor<>ALL($8::uuid[]))
      AND NOT EXISTS(SELECT FROM team.portal_accounts WHERE admin OR org<>$1 OR actor<>ALL($8::uuid[]) OR (actor=$2 AND name<>$7))`,
      [org,actor,binding.project,profile.identity,profile.generation,binding.pin,user,roster.members.map(m=>m.actor)])
    assert.ok(info.rowCount===1)
    await db.query('BEGIN')
    for(const member of roster.members){
    const init=await db.query(`INSERT INTO team.portal_accounts(org,actor,name,password_hash,admin)
      VALUES ($1,$2,$3,$4,false) ON CONFLICT(org,actor) DO UPDATE SET password_hash=EXCLUDED.password_hash
      WHERE NOT team.portal_accounts.admin AND team.portal_accounts.name=$3 RETURNING admin`,[org,member.actor,member.name,passwordHash(bridges.get(member.actor))])
    assert.ok(init.rowCount===1 && init.rows[0].admin===false)
    }
    await db.query('COMMIT')
  } finally {await db.end()}
  const adapter=localPersonalRuntime({controlSocket,links:abs('state/native/links')})
  const gateway=await startPostgresGateway({tls,port:8543,postgres:{
    database,dbPort:port,socketDirectory:host,defaultOrg:'tryout',accountRecovery:false,
    workbench:{...adapter,project:adapter,webRoot:join(program,'web')},
    artifacts:{input:abs('in'),out:abs('state/native/artifact-out')},
    projectGit:git,memberQwen:model,discussions:true,toolProject:binding.project,subscriptionOwner:actor,
    publicExecution:{broker,consume:true,acceptNewRuns:true,realProvider:true,localQwen:true}
  }})
  const inner=new URL(gateway.origin)
  assert.equal(inner.host,'portal.team.test:8543')
  const edge=portalServer({publicHost:portal,internal:inner.host,enable:true,
    map:{get:()=>null,bind:()=>null,slot:()=>-1,personal:()=>false},
    requestUpstream:(opt,cb)=>https.request({hostname:'127.0.0.1',port:inner.port,servername:inner.hostname,agent,...opt},cb)})
  const authSock=abs('private/project-auth.sock')
  await listen(edge,authSock)
  const tools=await teamService({postgres:{dbPort:port,socketDirectory:host,database},org,slug:'tryout',
    project:binding.project,localSocket:model,policy:roster.pool,roster:roster.members})
  return {edge,bridges,authSock,board,gateway,tools}
}
