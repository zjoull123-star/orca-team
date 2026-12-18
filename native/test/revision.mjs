import { readFileSync, writeFileSync, globSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { origin, versions, revoke } from './negative.mjs'
const hash=s=>createHash('sha256').update(s).digest('hex').slice(0,16)
const rowQuery="SELECT e.container, e.generation, e.runtime FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation) WHERE r.state='ready'"
const devices="SELECT count(DISTINCT generation)::int AS writers,count(DISTINCT device)::int AS devices FROM team.devices WHERE bound"
const json=f=>JSON.parse(readFileSync(f,'utf8'))
function wire(root) {
 return globSync('**/wire.ndjson',{cwd:root+'/workspace/state/native/volumes'}).flatMap(f=>readFileSync(root+'/workspace/state/native/volumes/'+f,'utf8').trim().split('\n').map(JSON.parse))
}
export async function setup(x) {
 const {a,b,login,query,root,button,click,assert,probe,result}=x
 x.identity=json('evidence/identity.json')
 await a.waitForURL('**/desktop/web-index.html**',{timeout:30000})
 await button(a,'Got it').click({timeout:4500}).catch(()=>{})
 await a.getByText('Beacon',{exact:true}).first().waitFor()
 await login(b)
 await b.waitForURL('**/mobile/web-index.html**',{timeout:22000})
 await button(b,'Unfold Beacon').waitFor({timeout:15000})
 assert.equal(new URL(a.url()).origin,new URL(b.url()).origin)
 assert.notEqual(new URL(a.url()).origin,x.site)
 for (const p of [a,b]) assert.equal(new URL(p.url()).pathname.split('/')[2],x.identity.release)
 const r=x.r=await probe(a),s=x.s=await probe(b)
 x.list=async(s=r)=>(await s('bots.list')).result.bots
 x.find=async(name='Beacon',s=r)=>(await x.list(s)).find(b=>b.name===name)
 x.page=async(id=x.home.chatSessionId,s=r)=>(await s('agentSession.history',{sessionId:id,direction:'tail'})).result.page
 x.options=async id=>(await r('agentSession.options',{sessionId:id})).result.current.permissionMode
 x.tabs=async()=> (await r('session.tabs.list',{worktree:'id:folder:'+x.home.folderWorkspaceId})).result.tabs.filter(t=>t.sessionId===x.home.chatSessionId)
 x.wire=()=>wire(root)
 x.beacon=await x.find()
 x.sail=await x.find('Sail')
 assert.equal((await x.list(s)).length,2)
 for (const bot of [x.beacon,x.sail])assert.equal(bot.permissionMode,'full-access')
 assert(!x.beacon.chatSessionId&&x.sail.chatSessionId)
 const rows=await query(rowQuery)
 assert.equal(rows.length,1)
 x.row=rows[0]
 assert.equal(x.adapter.versionFor(x.row),x.identity.orcad)
 assert.deepEqual(await query(devices),[{writers:1,devices:2}])
 assert.deepEqual(x.wire(),[])
 result('frozen', {...x.identity,devices:2,writers:1,nonempty:2,existingHome:hash(x.sail.chatSessionId)})
}
// Upstream methods are no longer refused by a Team allow list. Each reply is
// upstream's own (success or a normal validation error), never the Team gate.
export async function opened(x){
 const {r,assert,result}=x
 const reached=[]
 for (const [method,params] of [
   ['git.commit',{}],['git.push',{}],['files.search',{}],['files.delete',{}],
   ['worktree.rm',{}],['agentSession.rewind',{}],['bots.delete',{}],['plugins.catalogList',{}],
   ['skills.list',{}],['mcpServers.list',{}],['accounts.list',{}],['settings.update',{}]
 ]){
   const d=await r(method,params)
   assert.notEqual(d.error?.message,'Unavailable on this workbench',method)
   reached.push(method)
 }
 result('upstream methods',{reached})
}
export async function control(x){
 const {a,b,row,query,assert,identity,result,statuses}=x
 const file=x.root+'/workspace/state/native/control/release-'+row.generation+'-'+row.runtime+'.json'
 const original=readFileSync(file)
 const good=JSON.parse(original)
 assert.equal(good.container,row.container)
 assert.equal(good.runtime,row.runtime)
 assert.equal(good.artifact,identity.orcad)
 const gate=()=>a.evaluate(async()=>{
   const page=await fetch('/web-index.html',{cache:'no-store'})
   const ws=await new Promise(resolve=>{
     const socket=new WebSocket('wss://'+location.host+'/?orca-client=web&release='+location.pathname.split('/')[2])
     socket.onopen=()=>{socket.close();resolve('opened')}
     socket.onerror=()=>resolve('denied')
   })
   return {http:page.status,ws}
 })
 const checks={}
 for(const [key,value] of [['container','0'.repeat(64)],['runtime',randomUUID()]]){
   const i=statuses.length
   try{
     writeFileSync(file,JSON.stringify({...good,[key]:value}))
     checks[key]=await gate()
   }finally{writeFileSync(file,original)}
   const internal=statuses.slice(i)
   assert.deepEqual(checks[key],{http:403,ws:'denied'})
   assert(internal.length>=2&&internal.every(status=>status===403),JSON.stringify(internal))
   checks[key].internal=internal
   assert.equal(x.adapter.versionFor(row),identity.orcad)
 }
 assert.deepEqual(readFileSync(file),original)
 const restored=await gate()
 assert.deepEqual(restored,{http:200,ws:'opened'})
 const [bindings]=await query(devices)
 assert.deepEqual(bindings,{writers:1,devices:2})
 assert.deepEqual(await query(rowQuery),[row])
 const summary={...identity,...bindings,checks,restored}
 result('control',summary)
 writeFileSync('evidence/control.ndjson',JSON.stringify(summary)+'\n')
}
export async function entry(x){await origin(x);await versions(x)}
export async function lease(x){await revoke(x)}
export default async x=>{
 for(const run of [setup,opened,control,entry,lease])await run(x)
}
