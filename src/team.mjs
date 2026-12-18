// Access to workspace models uses the gateway's existing portal role.
// Only metadata from the authenticated portal determines the member and private scope.
import {createHash} from 'node:crypto'
import {openPortalPool} from '../team/program/services/team-api/postgres/pool.mjs'
import {PostgresPortal,portalTransaction} from '../team/program/services/team-api/postgres/portal.mjs'
import {isThreadId} from '../team/program/services/team-api/threads.mjs'
import {complete,localModel} from '../team/program/packages/orca-adapter/member-qwen.mjs'
import {targets} from './cli.mjs'
import {dispatch} from './dispatch.mjs'

export const models=Object.freeze({qwen:localModel,...targets})
const digest=parts=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
function requireState(value,status=403){
 if(!value)throw Object.assign(Error('Team request unavailable'),{status})
}
export async function teamService({postgres,org,slug,project,localSocket,policy,roster,invoke=dispatch}){
 requireState(isThreadId(org)&&isThreadId(project)&&/^[a-z0-9_-]{1,64}$/.test(slug))
 const board='/projects/'+slug+'/'+project
 // A project writer selects a model. Company subscriptions are resolved separately.
 // The browser never supplies an actor, a command, a subscription, or a destination.
 requireState(policy?.mode==='project-text' && policy.org===org && policy.project===project)
 requireState(Array.isArray(policy.engines)&&policy.engines.length===Object.keys(models).length&&
   new Set(policy.engines).size===policy.engines.length&&policy.engines.every(id=>typeof id==='string'&&Object.hasOwn(models,id)))
 const engines=Object.freeze([...policy.engines])
 requireState(Array.isArray(roster)&&roster.length>0&&roster.length<=24)
 const enrolled=new Map(roster.map(m=>[m.actor,m.name]))
 requireState(enrolled.size===roster.length&&roster.every(m=>isThreadId(m.actor)&&/^[a-z][a-z0-9_-]{2,63}$/.test(m.name)))
 const pool=await openPortalPool({...postgres,maxConnections:3})
 async function context(ctx,operation,write=false){
   const outcome=await portalTransaction(pool,ctx.token,true,async(client,account)=>{
     requireState(account.org===org&&account.slug===slug&&ctx.actor===account.actor&&enrolled.get(account.actor)===account.name)
     const lock=write?'pg_advisory_xact_lock':'pg_advisory_xact_lock_shared'
     await client.query('SELECT '+lock+'(hashtextextended($1,6112026))',[org])
     const {rows:[m]}=await client.query(`SELECT p.title, m.role, m.portal_lead, m.portal_revision::text AS revision
       FROM team.portal_projects p JOIN team.memberships m ON m.org=p.org AND m.space=p.id
       WHERE p.org=$1 AND p.id=$2 AND m.actor=$3 AND m.role='writer' AND team.portal_scope()`,[org,project,account.actor])
     requireState(m)
     const scope=digest([org,project,account.actor,m.revision])
     const enabled=engines
     const profile={board,projectName:m.title,member:account.name,role:m.portal_lead?'lead':'writer',enabled}
     return operation({client,scope,profile,member:account.actor})
   })
   requireState(outcome)
   return outcome
 }
 async function member(ctx,detail=false){
  return context(ctx,async({client,profile,scope})=>{
    if(detail){
      const {rows}=await client.query('SELECT id,title FROM team.public_threads WHERE org=$1 AND project=$2 ORDER BY created_at DESC,id LIMIT 80',[org,project])
      profile.discussions=rows
    }
    return {profile,scope}
  })
 }
 async function execute(turn,admit,signal){
   requireState(engines.includes(turn.engine))
   if(turn.engine!=='qwen')return invoke(turn,admit,signal)
   if(!await admit()||signal.aborted)return {kind:'closed',reason:'revoked'}
   const {text}=await complete(localSocket,[
     {role:'system',content:'You are the text assistant in a team project. Answer in the user’s language. No files, tools, or actions are available.'},
     ...turn.messages],AbortSignal.any([signal,AbortSignal.timeout(70000)]))
   return {kind:'answer',model:localModel,text}
 }
 // Issue a private project grant only for a verified personal session using the
 // existing SSO bridge. The browser never sees the internal portal token.
 const sso=new PostgresPortal(pool)
 async function signWorkspace(actor,bridge){
   requireState(enrolled.has(actor)&&bridge)
   return sso.login(slug,enrolled.get(actor),bridge)
 }
 return {board,member,execute,signWorkspace,close:()=>pool.end()}
}
