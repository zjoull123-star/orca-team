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
 x.prompts=[]
 x.consent=false
 for (const p of [a,b]) p.on('dialog',async d=>{
   if(d.type()==='confirm'&&d.message().includes('按需确认')){
     x.prompts.push([p===a?'desktop':'mobile',x.consent])
     if(x.consent)return d.accept()
   }
   return d.dismiss()
 })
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
 const observe=()=>{
   window.issues=[]
   window.notices=[]
   window.addEventListener('team-notice',e=>window.notices.push(e.detail))
   new MutationObserver(changes=>{
     if(changes.some(c=>Array.from(c.addedNodes).some(n=>/chat is not available yet|retry in a moment|could not open this chat/i.test(n.textContent||''))))window.issues.push(1)
   }).observe(document,{childList:true,subtree:true})
 }
 await b.evaluate(observe)
 await b.addInitScript(observe)
 await click(b,'Unfold Beacon')
 await click(b,'Home Chat')
 await button(b,'Back to worktrees').waitFor()
 assert.deepEqual(x.prompts,[['mobile',false]])
 assert.deepEqual(await x.find(),x.beacon)
 assert.deepEqual(x.wire(),[])
 result('mobile cancel',{fullAccessRetained:true,unchanged:true,spawn:0,turns:0})
}
export async function denied(x){
 const {r,s,sail:bo,assert,result}=x
 const botId=bo.id, sessionId=bo.chatSessionId
 const initial=(await x.page(sessionId)).fence
 const methods=[]
 for (const [method,params] of [
   ['bots.chat.open',{botId}],['bots.chats.open',{bot:bo.name,chatId:sessionId}],
   ['bots.kickoff.retry',{botId}],['bots.session.start',{botId}],
   ['direct-send',{sessionId,expectedRuntimeFence:initial}],
   ['agentSession.queuedMessagesResume',{sessionId}],['agentSession.reveal',{sessionId}],
   ['bots.update',{botId,updates:{permissionMode:'ask'}}]
 ]){
   const d=await r(method,params)
   assert.equal(d.error?.code,'forbidden',method)
   methods.push(method==='direct-send'?'agentSession.send':method)
 }
 assert.deepEqual(x.wire(),[])
 assert.equal((await x.page(sessionId)).items.length,0)
 result('direct WS',{forbidden:methods,unchanged:true,spawn:0})
 const mode=await x.options(sessionId)
 assert.equal(mode,'full-access')
 const change={botId,expectedUpdatedAt:bo.updatedAt}
 const edits=await Promise.all([r,s].map((q,i)=>q('bots.update',{...change,updates:{name:'Sail '+(i+1)}})))
 assert.equal(edits.filter(e=>e.ok).length,1)
 assert.equal(edits.find(e=>!e.ok).error.code,'invalid_argument')
 const stale=await r('bots.update',{...change,updates:{permissionMode:'ask'}})
 assert.equal(stale.error?.code,'invalid_argument')
 const old=x.old=(await x.list()).find(b=>b.id===botId)
 assert.equal(old.permissionMode,mode)
 assert.equal(await x.options(sessionId),mode)
 result('existing session',{session:hash(sessionId),before:mode,parallelEdits:2,accepted:1,staleAsk:stale.error.code})
}
export async function mobile(x){
 const {a,b,click,button,assert,result,delay}=x
 await click(b,'Back to worktrees')
 x.consent=true
 await click(b,'Home Chat')
 x.mobileSend=async s=>{
   await b.getByRole('textbox',{name:'Ask anything'}).fill(s)
   await click(b,'Send message')
 }
 await b.getByRole('textbox',{name:'Ask anything'}).waitFor({timeout:14000})
 assert.deepEqual(x.prompts,[['mobile',false],['mobile',true]])
 const home=x.home=await x.find()
 assert.equal(home.permissionMode,'ask')
 assert.equal(home.id,x.beacon.id)
 assert.equal(await x.options(home.chatSessionId),'ask')
 assert((await b.evaluate(()=>window.notices)).some(n=>n.includes('原请求已受理')))
 await x.mobileSend('HELLO-1')
 await b.getByText('Lab Claude · HELLO-1',{exact:true}).first().waitFor({timeout:11000})
 result('confirmed mobile',{bot:hash(home.id),session:hash(home.chatSessionId),mode:'ask',actual:x.wire().filter(w=>w.event==='prompt')})
}
export async function reenter(x){
 const {a,b,click,assert,result}=x
 await click(b,'Back to worktrees')
 await b.getByRole('button',{name:/^Home Chat/}).first().click()
 await b.getByText('Lab Claude · HELLO-1',{exact:true}).first().waitFor()
 await x.mobileSend('NEXT-2')
 await b.getByText('Lab Claude · NEXT-2',{exact:true}).first().waitFor({timeout:11000})
 assert.equal(await b.evaluate(()=>window.issues.length),0)
 assert.equal((await x.find('Beacon',x.s)).chatSessionId,x.home.chatSessionId)
 assert.equal((await x.tabs()).length,1)
 result('mobile re-entry',{session:hash(x.home.chatSessionId),unavailable:0,turns:2})
 await click(b,'Back to worktrees')
}
export async function closed(x){
 const {a,b,assert,row,click,identity,delay,result}=x
 const docker=(...args)=>execFileSync('/usr/bin/docker',['--host','unix:///var/run/docker.sock',...args],{encoding:'utf8'}).trim()
 assert.match(row.container,/^[0-9a-f]{64}$/)
 assert.equal(docker('inspect','--format','{{ index .Config.Labels "orca-team.personal" }}',row.container),row.generation)
 assert.equal(docker('exec',row.container,'node','/server/bin/fixture.cjs','close'),'closed')
 assert.equal((await x.tabs()).length,0)
 const cdp=await b.context().newCDPSession(b)
 await cdp.send('Debugger.enable')
 const methods=[]

 const asset=readFileSync('lab/web03/dist/'+identity.release+'/mobile/assets/team.js','utf8')
 const lineNumber=asset.split('\n').findIndex(l=>l.includes('const response = await remote.call(method, params, opts);'))
 assert(lineNumber>0)
 const bp=await cdp.send('Debugger.setBreakpointByUrl',{urlRegex:'mobile/assets/team[.]js$',lineNumber})
 cdp.on('Debugger.paused',async event=>{
   if(event.hitBreakpoints?.includes(bp.breakpointId)){
     const eventMethod=await cdp.send('Debugger.evaluateOnCallFrame',{callFrameId:event.callFrames[0].callFrameId,expression:'method',returnByValue:true})
     methods.push(eventMethod.result.value)
   }
   await cdp.send('Debugger.resume')
 })
 assert.equal(bp.locations.length,1)
 await click(b,'会话')
 await click(b,'Bot 原生历史')
 await click(b,'Beacon')
 await b.locator('dialog button').filter({hasText:/^Home ·/}).click()
 // The list preview already includes the answer. Wait for the composer on the new document.
 await b.getByRole('textbox',{name:'Ask anything'}).waitFor({timeout:14000})
 await cdp.detach()
 return checkRevealed(x,methods)
}
export async function checkRevealed(x,methods){
 const {b,assert,result}=x
 await b.getByText('Lab Claude · NEXT-2',{exact:true}).first().waitFor()
 const reveals=methods.filter(m=>m==='agentSession.reveal').length
 assert.equal(reveals,1)
 assert.equal((await x.tabs()).length,1)
 assert.equal(await b.evaluate(()=>window.issues.length),0)
 x.s=await x.probe(b)
 const h=await x.page(x.home.chatSessionId,x.s)
 assert.equal(h.sessionId,x.home.chatSessionId)
 assert.equal((await x.find('Beacon',x.s)).chatSessionId,h.sessionId)
 const history=h.items.map(i=>i.body?.blocks?.[0]?.text).filter(Boolean)
 assert.deepEqual(history,['HELLO-1','Lab Claude · HELLO-1','NEXT-2','Lab Claude · NEXT-2'])
 result('reveal',{closed:0,restored:1,reveals,session:hash(h.sessionId),history})
}
export async function oldSession(x){
 const {a,old,sail,assert,result,r}=x
 await a.getByText(old.name,{exact:true}).first().click()
 await a.locator('[contenteditable=true]:visible').first().waitFor()
 await a.waitForFunction(()=>document.body.innerText.includes('原请求已受理')||document.body.innerText.includes('已保存按需确认'),null,{timeout:4000}).catch(()=>{})
 assert.deepEqual(x.prompts.at(-1),['desktop',true])
 const active=(await x.list()).find(bot=>bot.id===old.id)
 assert.equal(active.permissionMode,'ask')
 assert.equal(active.chatSessionId,sail.chatSessionId)
 const id=active.chatSessionId
 assert.equal(await x.options(id),'ask')
 const send={sessionId:id,expectedRuntimeFence:(await x.page(id)).fence}
 for(const control of [{targetSelection:{agent:'codex'}},{targetSelection:{agent:'claude',permissionMode:'own'}},{selection:{permissionMode:'full-access'}}]){
   assert.equal((await r('direct-send',{...send,...control})).error?.code,'forbidden')
 }
 const box=a.locator('[contenteditable=true]:visible').first()
 await box.fill('OLD-1')
 await box.press('Enter')
 await a.getByText('Lab Claude · OLD-1',{exact:true}).first().waitFor({timeout:12000})
 result('desktop old Home',{session:hash(id),oldSessionPreserved:true,readBack:'ask',deniedSwitches:3})
}
export async function capture(x){
 const {a,b,assert,delay,result}=x
 await a.getByText('Beacon',{exact:true}).first().click()
 await a.getByText('HELLO-1',{exact:true}).first().waitFor()
 await a.getByText('NEXT-2',{exact:true}).first().waitFor()
 const box=a.locator('[contenteditable=true]:visible').first()
 await box.fill('HELLO-3')
 await box.press('Enter')
 for (const p of [a,b])await p.getByText('Lab Claude · HELLO-3',{exact:true}).first().waitFor({timeout:12000})
 const home=await x.find()
 assert.equal(home.chatSessionId,x.home.chatSessionId)
 const wire=x.wire()
 const received=wire.filter(e=>e.event==='prompt')
 assert.deepEqual(received.map(e=>e.marker),['HELLO-1','NEXT-2','OLD-1','HELLO-3'])
 assert(received.every(e=>e.mode==='default'))
 assert(!wire.some(e=>e.mode==='bypassPermissions'))
 assert.equal(await b.evaluate(()=>window.issues.length),0)
 const history=[]
 for(const s of [x.r,x.s]){
   const page=await x.page(home.chatSessionId,s)
   assert.equal(page.sessionId,home.chatSessionId)
   history.push(page.items.map(i=>i.body?.blocks?.[0]?.text).filter(Boolean))
 }
 assert.deepEqual(history[0],history[1])
 assert.equal(history[0].length,6)
 result('shared Home',{bot:hash(home.id),session:hash(home.chatSessionId),identical:true,history:history[0],received,unavailable:0,dialogs:x.prompts})
 for(let n=0;n<3&&await x.button(a,"Got it").isVisible();n++){await x.click(a,"Got it");await delay(400)}
 await delay(900)
 for (const p of [a,b]) {
   await p.mouse.move(1,1)
   await p.screenshot({path:'evidence/'+(p===a?'desktop':'mobile')+'-home.png'})
 }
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
 for(const run of [setup,denied,mobile,reenter,closed,oldSession,capture,control,entry,lease])await run(x)
}
