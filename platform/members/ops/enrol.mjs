// GBOS test project only. Never open personal DB or create a password for a user.
import {strict as assert} from 'node:assert'
import {readFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {createHash} from 'node:crypto'
import {createRequire} from 'node:module'
const {Client}=createRequire(new URL('../team/program/services/team-api/postgres/pool.mjs',import.meta.url))('pg')
const root=resolve(import.meta.dirname,'..')
const read=(p,f)=>readFileSync(join(p,f),'utf8').trim()
const base=read(root,'state/project-root'),previous=read(root,'state/baseline')
assert.match(base,/^\/home\/orca\/\.r30\.[A-Za-z0-9]{8}$/)
assert.match(previous,/^\/home\/orca\/\.ot-direct\.[A-Za-z0-9]{8}$/)
const old=JSON.parse(read(previous,'state/roster.json')),next=JSON.parse(read(root,'state/roster.json'))
const binding=JSON.parse(read(base,'conf/binding.json'))
const [a,b]=next.members
const {org,project,pin}=binding
const sha=s=>createHash('sha256').update(s).digest('hex')
assert.deepEqual(old,{...next,members:[a]})
assert.ok(next.members.length===2&&a.actor===binding.actor&&next.org===org&&next.project===project)
assert.equal(sha(read(root,'state/enrollment-email').trim().toLowerCase()),b.identity)
assert.equal(b.name,'editor02')
assert.notEqual(a.actor,b.actor)
assert.notEqual(a.identity,b.identity)
assert.match(b.actor,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
const op=process.argv[2]
assert.ok(['ready','enrol','check','undo-new'].includes(op))
const client=new Client({host:join(base,'db'),port:55430,database:'r2project',user:'postgres',connectionTimeoutMillis:4000})
const query=(text,...args)=>client.query(text,args)
const one=async(text,...args)=>{
 const {rows}=await query(text,...args)
 assert.equal(rows.length,1)
 return rows[0]
}
const count=async(text,...args)=>(await one('select count(*)::int n from '+text,...args)).n
async function main(){
 await client.connect()
 assert.equal((await one('show data_directory')).data_directory,join(base,'db/data'))
 await query('BEGIN')
 await query("SET LOCAL lock_timeout='3s'")
 await query("SET LOCAL statement_timeout='6s'")
 await query("SELECT pg_advisory_xact_lock(hashtextextended($1::text,6112026))",org)
 await one(`SELECT 1 FROM team.portal_accounts a JOIN team.org_users u USING(org,actor)
   JOIN team.memberships m USING(org,actor) JOIN team.project_sources p ON p.org=m.org AND p.project=m.space
   WHERE m.org=$1 AND m.actor=$2 AND m.space=$3 AND m.portal_lead AND m.role='writer' AND u.enabled
     AND NOT a.admin AND a.name=$4 AND p.commit_hash=$5`,org,a.actor,project,a.name,pin)
 assert.equal(await count('team.portal_projects'),1)
 assert.equal(await count('team.spaces'),1)
 assert.equal(await count('team.portal_accounts WHERE admin'),0)
 assert.equal(await count('team.memberships WHERE portal_lead'),1)
 assert.equal(await count('team.org_users WHERE org<>$1 OR actor<>ALL($2::uuid[])',org,[a.actor,b.actor]),0)
 const exists=await count('team.org_users WHERE org=$1 AND actor=$2',org,b.actor)
 if(op==='ready'||op==='enrol'){
   assert.equal(exists,0)
   assert.equal(await count('team.portal_accounts'),1)
   assert.equal(await count('team.memberships'),1)
   assert.equal(await count("team.runtimes WHERE state='starting'"),0)
   if(op==='enrol'){
     await query('INSERT INTO team.org_users(org,actor) VALUES($1,$2)',org,b.actor)
     await query("INSERT INTO team.memberships(org,space,actor,role,portal_lead) VALUES($1,$2,$3,'writer',false)",org,project,b.actor)
     await query("INSERT INTO team.portal_audit(org,actor,target,project,action) VALUES($1,$2,$3,$4,'membership_changed')",org,a.actor,b.actor,project)
   }
 }
 if(op==='check'||op==='undo-new'){
   assert.equal(exists,1)
   assert.equal(await count('team.org_users'),2)
   assert.equal(await count('team.memberships'),2)
   await one(`SELECT 1 FROM team.org_users u JOIN team.memberships m USING(org,actor)
       WHERE u.org=$1 AND u.actor=$2 AND m.space=$3 AND u.enabled AND m.role='writer' AND NOT m.portal_lead`,org,b.actor,project)
   if(op==='check'){
     await one('SELECT 1 FROM team.portal_accounts WHERE org=$1 AND actor=$2 AND name=$3 AND NOT admin',org,b.actor,b.name)
     assert.equal(await count('team.portal_accounts'),2)
     assert.equal(await count("team.portal_audit WHERE actor=$1 AND target=$2 AND action='membership_changed' AND project=$3",a.actor,b.actor,project),1)
   }else{
     // Only unwind an unexposed, failed first install. An existing or used identity must never be removed.
     assert.equal(await count('team.sessions WHERE actor=$1',b.actor),0)
     assert.equal(await count('team.runtimes WHERE actor=$1',b.actor),0)
     assert.equal(await count('team.portal_audit WHERE actor=$1 OR target=$1',b.actor),1)
     const audit=await query("DELETE FROM team.portal_audit WHERE org=$1 AND actor=$2 AND target=$3 AND project=$4 AND action='membership_changed'",org,a.actor,b.actor,project)
     assert.equal(audit.rowCount,1)
     const m=await query("DELETE FROM team.memberships WHERE org=$1 AND actor=$2 AND space=$3 AND role='writer' AND NOT portal_lead AND portal_revision=1",org,b.actor,project)
     assert.equal(m.rowCount,1)
     await query('DELETE FROM team.portal_accounts WHERE org=$1 AND actor=$2 AND name=$3 AND NOT admin',org,b.actor,b.name)
     const u=await query('DELETE FROM team.org_users WHERE org=$1 AND actor=$2 AND enabled AND auth_version=1 AND session_epoch=1',org,b.actor)
     assert.equal(u.rowCount,1)
   }
 }
 await query('COMMIT')
 console.log('Verified',op,'for the GBOS project. Personal database not in this transaction.')
}
try{await main()}catch(e){
 await query('ROLLBACK').catch(()=>{})
 console.error('Failed GBOS membership transaction',op,e.code||e.name,e.stack?.split('\n').find(l=>l.includes('/ops/enrol.mjs'))?.trim())
 process.exitCode=1
}finally{await client.end()}
