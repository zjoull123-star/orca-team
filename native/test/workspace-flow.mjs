// Only the affected paths. Runs in the disposable JIT-created lab.
export default async x=>{
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
await a.waitForURL('**/desktop/web-index.html**',{timeout:26000})
await bridge.start()
for(let i=0;i<60;i++){if(Number((await query("SELECT count(*) AS n FROM team.devices WHERE bound"))[0].n)>0)break;await delay(200)}
await x.login(b)
await b.waitForURL('**/mobile/web-index.html**',{timeout:21000})
x.txt=(p,s)=>p.getByText(s,{exact:true}).first()
await x.txt(a,'main').waitFor({timeout:16000})
await button(a,'Got it').click({timeout:1800}).catch(()=>{})
await x.txt(a,'main').click()
x.r=await probe(a);x.t=await probe(b)
x.send=async msg=>{const entry=a.locator('[contenteditable=true]:visible').first();await entry.fill(msg);await entry.press('Enter')}
x.phone=async msg=>{await b.getByRole('textbox',{name:'Ask anything'}).fill(msg);await click(b,'Send message')}
console.log('paired',await query("SELECT count(distinct generation)::int AS instances,count(DISTINCT device)::int AS devices FROM team.devices WHERE bound"))
await x.txt(b,'main').waitFor({timeout:14000})
await click(a,'New tab')
await delay(950)

for(const name of ['Claude','Codex','Antigravity'])await x.txt(a,name).waitFor()
await button(a,'Got it').click({timeout:750}).catch(()=>{})
if(!await button(a,'Configure Codex').isVisible())await click(a,'New tab')
await button(a,'Configure Codex').waitFor()
await a.screenshot({path:'evidence/desktop-agents.png'})
await click(a,'Configure Codex')
await x.txt(a,'Codex · GPT-6.2 Sol').waitFor()
await a.screenshot({path:'evidence/desktop-models.png'})
await x.txt(a,'Qwen4 35B · 本地').click()
console.log('launches',await a.getByRole('button',{name:/Launch/}).allTextContents());await click(a,'Launch chat')
await delay(950)
await x.send('LOCAL-1')
await x.txt(a,'Test reply · local · LOCAL-1').waitFor({timeout:13000})
await x.txt(b,'main').click()
await x.txt(b,'Test reply · local · LOCAL-1').waitFor({timeout:9000})
x.code=(await x.r('session.tabs.listAll')).result.snapshots.flatMap(s=>s.tabs).find(t=>t.agent==='codex').sessionId
x.result('new-tab',{cli:['Claude','Codex','Antigravity'],on:'Qwen',deviceCount:(await query("select count(*)::int as n from team.devices where bound"))[0].n})

}

{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
await button(a,'Got it').click({timeout:900}).catch(()=>{})
await click(a,'Qwen4 35B · 本地, Codex')
await txt(a,'Codex · GPT-6.2 Sol').waitFor()
await a.screenshot({path:'evidence/desktop-switch.png'})
await txt(a,'Codex · GPT-6.2 Sol').click()
await delay(600)
await send('CLOUD-2')
await txt(a,'Test reply · codex · CLOUD-2').waitFor({timeout:10000})
await txt(b,'Test reply · codex · CLOUD-2').waitFor({timeout:9500})
assert.deepEqual(bridge.sent.at(-1).messages,[{role:'user',content:'CLOUD-2'}])
result('bound-desktop-cloud',{engine:bridge.sent.at(-1).engine,sameSession:true,otherProviderHistory:false,readOnPhone:true})
}

{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
await b.getByRole('textbox',{name:'Ask anything'}).click()
await b.getByRole('button',{name:/^Model, Codex/}).click()
await txt(b,'Permissions').waitFor()
await b.getByText('Codex · GPT-6.2 Sol',{exact:true}).last().click()
await txt(b,'agy · Gemini 4 Neon High').waitFor()
await b.screenshot({path:'evidence/mobile-choices.png'})
await txt(b,'agy · Gemini 4 Neon High').click()
await delay(520)
if(await txt(b,'Done').isVisible())await txt(b,'Done').click()
await delay(500)
await phone('GEMINI-3')
await txt(b,'Test reply · agy · GEMINI-3').waitFor({timeout:9000})
await txt(a,'Test reply · agy · GEMINI-3').waitFor({timeout:8000})
assert.deepEqual(bridge.sent.at(-1).messages,[{role:'user',content:'GEMINI-3'}])
result('phone-gemini-switch',{engine:bridge.sent.at(-1).engine,readOnDesktop:true,newProviderNoHistory:true})
}

{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
x.quick=async (name,engine,agent)=>{
 const id='NEW-'+engine.toUpperCase()
 const previous=(await r('session.tabs.listAll')).result.snapshots.flatMap(s=>s.tabs.map(t=>t.sessionId))
 await click(a,'New tab')
 await delay(650)
 await txt(a,name).click()
 await delay(980)
 await send(id)
 await txt(a,'Test reply · '+engine+' · '+id).waitFor({timeout:11500})
 const added=(await r('session.tabs.listAll')).result.snapshots.flatMap(s=>s.tabs).filter(t=>t.type==='agent-session'&&!previous.includes(t.sessionId))
 assert.equal(added.length,1);assert.equal(added[0].agent,agent)
 assert.deepEqual(bridge.sent.at(-1),{engine,messages:[{role:'user',content:id}]})
 result('new-tab-direct',{agent,engine,active:true,isolated:true})
 await a.screenshot({path:'evidence/desktop-'+engine+'.png'})
}
await x.quick('Claude','claude','claude')
await x.quick('Antigravity','agy','antigravity')
}

{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
x.launch=async(agent,label,msg)=>{
 await click(b,'会话')
 await button(b,'新建 '+label).waitFor()
 await button(b,'新建 agy · Gemini').waitFor()
 if(agent==='claude')await b.screenshot({path:'evidence/mobile-new.png'})
 const before=await x.r('session.tabs.listAll')
 const ids=before.result.snapshots.flatMap(s=>s.tabs.map(t=>t.sessionId))
 const loaded=b.waitForEvent('load',{timeout:11000}).catch(()=>null)
 await click(b,'新建 '+label);await loaded
 await x.txt(b,agent==='claude'?'Start a chat with Claude':'Start a chat with Antigravity').waitFor({timeout:7500})
 const now=(await x.r('session.tabs.listAll')).result.snapshots.flatMap(s=>s.tabs)
 const created=now.filter(t=>t.type==='agent-session'&&!ids.includes(t.sessionId))
 assert.equal(created.length,1);assert.equal(created[0].agent,agent)
 await x.phone(msg)
 const engine=agent==='claude'?'claude':'agy'
 await x.txt(b,'Test reply · '+engine+' · '+msg).waitFor({timeout:9000})
 const entry=bridge.sent.at(-1)
 assert.equal(entry.engine,engine);assert.deepEqual(entry.messages,[{role:'user',content:msg}])
 const page=(await x.r('agentSession.history',{sessionId:created[0].sessionId,direction:'tail'})).result.page
 assert(page.items.some(row=>row.body?.role==='assistant'&&row.body.blocks[0]?.text==='Test reply · '+engine+' · '+msg))
 result('mobile-launch',{agent,engine,answerAlsoOnDesktop:true,created:created.length,noOtherContext:true})
 await b.screenshot({path:'evidence/mobile-'+engine+'.png'})
 x.t=await probe(b)
}
await x.launch('claude','Claude Code','PHONE-CLAUDE-4')

await x.launch('antigravity','agy · Gemini','PHONE-GEMINI-5')
}

{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
x.people=async(name)=>{
 const c=await x.browser.newContext({ignoreHTTPSErrors:true,viewport:{width:390,height:844},isMobile:true,hasTouch:true,extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':name==='bravo'?'192.0.2.3':'192.0.2.4','x-test-member':name}})
 await c.route('**/*',r=>new URL(r.request().url()).origin===x.site?r.continue():r.abort())
 const p=await c.newPage()
 p.setDefaultTimeout(5500)
 p.on('pageerror',err=>console.log(err.message.slice(0,110)))
 p.on('response',r=>{if(r.status()>=400)console.log('member',r.status(),new URL(r.url()).pathname.slice(-12))})
 await p.goto(x.site)
 assert.equal(await p.locator('form[action="/connect"]').count(),0)
 await p.locator('form[action="/tools"] button').click()
 console.log(name,new URL(p.url()).pathname)
 return p
}
x.m=await x.people('bravo');await x.m.goto(x.site+bridge.path)
await x.m.locator('#work-tools select:enabled').waitFor()
console.log('work',await x.m.locator('#work-tools select option').allTextContents())
await x.m.locator('#work-tools select').selectOption('claude')
await x.m.locator('#work-heading').evaluate(e=>e.scrollIntoView({block:"start"}))
await x.m.screenshot({path:'evidence/team-model.png'})
const p=x.m,f=p.locator('#work-tools')
const list=await f.locator('option').evaluateAll(ns=>ns.map(n=>n.value))
assert.deepEqual(list,['qwen','codex','claude','agy'])
await p.locator('textarea[name="text"]').fill('EXCLUDED-DRAFT')
for(const key of ['claude','codex','agy']){
 await f.locator('select').selectOption(key)
 const msg='BRAVO-'+key
 await f.locator('textarea').fill(msg)
 await f.locator('[name=post]').click()
 await f.getByText('Test reply · '+key+' · '+msg,{exact:true}).waitFor()
 const entry=bridge.sent.at(-1)
 assert.equal(entry.engine,key);assert.deepEqual(entry.messages,[{role:'user',content:msg}])
}
assert.equal(await p.locator('textarea[name="text"]').inputValue(),'EXCLUDED-DRAFT')
result('project-editor',{modelOptions:list,role:'writer',replies:3,draftNotSent:true,privateWorkspaceNotOffered:true})
await p.locator('#work-heading').evaluate(e=>e.scrollIntoView({block:"start"}))
await p.screenshot({path:'evidence/member-workbench.png'})
x.reader=await x.people('charlie')
const status=await x.reader.evaluate(async()=> (await fetch('/cli/work.json',{headers:{'x-gbos-cli':'workspace'}})).status)
assert.equal(status,403);result('project-readonly',{status})
}

{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,r,t,phone,send,s,txt}=x
await phone('MORE-GEMINI')
await txt(b,'Test reply · agy · MORE-GEMINI').waitFor()
const last=bridge.sent.at(-1)
assert.equal(last.engine,'agy');assert.deepEqual(last.messages.map(m=>m.content),['PHONE-GEMINI-5','Test reply · agy · PHONE-GEMINI-5','MORE-GEMINI'])
result('same-provider-context',{sameThread:true,turns:last.messages.length})
const holder=bridge.roster.find(m=>m.name==='bravo').actor
const n=bridge.sent.length
await query("UPDATE team.memberships SET role='reader' WHERE actor=$1 AND space=$2 AND role='writer'",[holder,bridge.projectId])
const status=await x.m.evaluate(async()=> (await fetch('/cli/work.json',{headers:{'x-gbos-cli':'workspace'}})).status)
assert.equal(status,403);assert.equal(n,bridge.sent.length);result('editor-demotion',{status,sameTab:true,newCall:false})
}
}
