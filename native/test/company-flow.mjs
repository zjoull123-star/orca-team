export default async x=>{
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
await a.waitForURL('**/desktop/web-index.html**',{timeout:26000})
await bridge.start()
for(let i=0;i<60;i++){if(Number((await query("SELECT count(*) AS n FROM team.devices WHERE bound"))[0].n)>0)break;await delay(200)}
await x.login(b)
await b.waitForURL('**/mobile/web-index.html**',{timeout:21000})
x.txt=(p,s)=>p.getByText(s,{exact:true}).first()
await x.txt(a,'main').waitFor({timeout:16000})
await button(a,'Got it').click({timeout:1100}).catch(()=>{})
await x.txt(b,'main').waitFor({timeout:14000})
assert.equal(await button(a,'管理后台').count(),1)
assert.equal(await button(b,'管理').count(),1)
console.log('paired. Two workbench links.')
x.signedPage=async(name,phone=false)=>{
 const ctx=await x.browser.newContext({ignoreHTTPSErrors:true,viewport:phone?{width:390,height:844}:{width:1280,height:920},isMobile:phone,hasTouch:phone,extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.'+(name==='bravo'?3:name==='charlie'?4:phone?6:5),'x-test-member':name}})
 await ctx.route('**/*',r=>new URL(r.request().url()).origin===site?r.continue():r.abort())
 const p=await ctx.newPage()
 p.setDefaultTimeout(6500)
 p.on('pageerror',err=>console.log('error',err.message.slice(0,120)))
 p.on('response',r=>{if(r.status()>=400)console.log('lab',name,r.status(),new URL(r.url()).pathname.slice(-17))})
 await p.goto(site)
 assert.equal(await p.getByText('公司工具池').count(),0)
 assert.equal(await p.locator('form[action="/admin/subscriptions"]').count(),name==='alice'?1:0)
 return p
}
x.admin=await x.signedPage('alice')
await x.admin.screenshot({path:'evidence/01-entry.png'})
await x.admin.locator('form[action="/admin/subscriptions"] button').click()
await x.admin.locator('#codex').waitFor()
console.log('admin',await x.admin.locator('main').innerText())
await x.admin.screenshot({path:'evidence/02-admin.png',fullPage:true})
}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
x.phoneAdmin=await x.signedPage('alice',true)
const admin=x.phoneAdmin
await admin.locator('form[action="/admin/subscriptions"] button').click()
await admin.locator('#claude .badge').waitFor()
assert.equal(await admin.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true)
await admin.screenshot({path:'evidence/03-admin-mobile.png',fullPage:true})
const p=x.editor=await x.signedPage('bravo',true)
await p.locator('form[action="/team"] button').click()
await p.goto(site+bridge.path)
const models=p.locator('#work-tools select[name="engine"]')
await models.locator('option').first().waitFor({state:'attached'})
await p.locator('#work-tools select[name="engine"]:enabled').waitFor()
const list=await models.locator('option').evaluateAll(ns=>ns.map(n=>n.value))
assert.deepEqual(list,['qwen','codex','claude','agy'])
assert.equal(await p.locator('[href*="/admin"]').count(),0)
await p.locator('#work-heading').evaluate(e=>e.scrollIntoView({block:'start'}))
await p.screenshot({path:'evidence/04-editor.png'})
x.callAdmin=async(page,method,params={})=>page.evaluate(async({method,params})=>{
 const response=await fetch('/admin/subscriptions/api',{method:'POST',headers:{'Content-Type':'application/json','X-Orca-Accounts':'company-admin'},body:JSON.stringify({method:'accounts.'+method,params})})
 return response.status
},{method,params})
const codes=[]
for(const name of ['list','antigravityList','selectCodex','companyUsage','companySelect','hostSignInStart','hostSignInWait'])codes.push(await x.callAdmin(p,name))
assert(codes.every(n=>n===403))
const denied=await p.evaluate(async()=>[await fetch('/admin/subscriptions'),await fetch('/admin/subscriptions/ui.mjs'),await fetch('/cli/api',{method:'POST'})].map(r=>r.status))
assert.deepEqual(denied,[403,403,410])
result('company-panel',{adminDesktop:true,adminMobile:true,mobileWidth:390,models:list,memberAdminDenied:codes.length,privateRoutes:denied})

}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const d=x.admin
x.startAdd=async(p,id)=>{await p.locator('#'+id+' header button').click();await p.locator('dialog .open').waitFor({timeout:7000});assert.equal(await p.locator('dialog .open').count(),1)}
await x.startAdd(d,'codex')
console.log('Codex UI waiting for synthetic device authorization')
}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const d=x.admin
x.accept=async(p,name)=>{
  bridge.approve(name)
  await p.locator('dialog[open]').waitFor({state:'hidden',timeout:7100})
  await p.locator('#codex').getByText(name+'@example.invalid',{exact:true}).waitFor()
}
await x.accept(d,'alpha')
console.log('registered alpha',await d.locator('#codex').innerText())
}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const p=x.editor,d=x.admin
x.editorSend=async(engine,msg,reselect=true)=>{
 const f=p.locator('#work-tools')
 if(reselect)await f.locator('[name="engine"]').selectOption(engine)
 await f.locator('textarea').fill(msg);await f.locator('[name=post]').click()
 await f.getByText('Test reply · '+engine+' · '+msg,{exact:true}).waitFor({timeout:6000})
 const last=bridge.sent.at(-1)
 assert.equal(last.engine,engine)
 console.log('editor provider',engine,'system',last.system,'native selected',last.managed,'context',last.messages.length)
 return last
}
x.first=await x.editorSend('codex','ALPHA-1')
assert(!x.first.system&&x.first.managed)
await x.startAdd(d,'codex')
await x.accept(d,'beta')
console.log('registered beta')
}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const p=x.editor,d=x.admin,m=x.phoneAdmin
await m.reload()
await m.locator('#codex .line').filter({hasText:'beta@example.invalid'}).locator('.badge').waitFor()
await m.locator('#codex .line').filter({hasText:'alpha@example.invalid'}).getByText('重命名').click()
await m.locator('dialog input').fill('研发订阅 A')
await m.locator('dialog').getByText('保存',{exact:true}).click()
await m.locator('#codex').getByText('研发订阅 A').waitFor()
await d.reload();await d.locator('#codex').getByText('研发订阅 A').waitFor()
await d.screenshot({path:'evidence/05-managed.png',fullPage:true})
await m.screenshot({path:'evidence/06-managed-mobile.png',fullPage:true})
const f=p.locator('#work-tools')
x.second=await x.editorSend('codex','BETA-1',false)
assert(!!x.second.managed&&x.second.selected!==x.first.selected)
assert.deepEqual(x.second.messages,[{role:'user',content:'BETA-1'}])
await f.getByText('公司订阅已切换',{exact:true}).waitFor()
await f.locator('#work-replies').getByText('ALPHA-1',{exact:true}).waitFor()
const secondAgain=await x.editorSend('codex','BETA-2',false)
assert.equal(secondAgain.messages.length,3)
assert(secondAgain.messages.every(m=>!m.content.includes('ALPHA-1')))
result('native-account-routing',{twoRegistrations:true,phoneRename:true,privateHistoryRetained:true,oldContextNotForwarded:true,newContextContinues:true,memberDispatch:'different managed account'})

}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const d=x.admin,m=x.phoneAdmin,p=x.editor
const row=d.locator('#codex .line').filter({hasText:'研发订阅 A'})
await row.getByText('切换').click()
await row.locator('.badge').waitFor()
const third=await x.editorSend('codex','BACK-ALPHA')
assert(third.managed&&third.selected!==x.second.selected)
assert.equal(third.messages.length,1)
const beta=d.locator('#codex .line').filter({hasText:'beta@example.invalid'})
await beta.getByText('移除').click()
await d.locator('dialog').getByText('确认移除',{exact:true}).click()
await beta.waitFor({state:'detached'})
await m.reload()
await m.locator('#codex .line').filter({hasText:'研发订阅 A'}).locator('.badge').waitFor()
assert.equal(await m.locator('#codex .line').filter({hasText:'beta@example.invalid'}).count(),0)
result('switch-remove',{reselectedOriginal:true,removedOther:true,selectedOnPhone:true})

}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const d=x.admin
for(const [id,url] of [['claude','claude.ai'],['antigravity','accounts.google.com'],['codex','auth.openai.com']]){
 await x.startAdd(d,id)
 assert.equal(await d.locator('dialog .open').evaluate(a=>new URL(a.href).hostname),url)
 assert.equal(await d.locator('dialog input').count(),id==='codex'?0:1)
 await d.locator('dialog').getByText('取消登录').click()
 await d.locator('dialog').waitFor({state:'hidden'})
 console.log('cancelled',id)
 await delay(280)
}
result('offline-login-prompts',{providers:3,externalPagesOpened:0,realModelCalls:0})
}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const d=x.admin,m=x.phoneAdmin,p=x.editor
await d.locator('#claude').getByText('刷新额度').click()
await d.locator('#claude').getByText('当前最低剩余额度 76%').waitFor()
await d.locator('#claude').getByText('停用服务').click()
await d.locator('dialog').getByText('确认停用').click()
await d.locator('#claude').getByText('已停用。选择一个账号即可恢复。').waitFor()
const sends=bridge.sent.length
const f=p.locator('#work-tools')
await f.locator('[name="engine"]').selectOption('claude')
await f.locator('textarea').fill('NO-SEND')
await f.locator('[name=post]').click()
await f.getByText('当前服务未连接订阅，请联系公司管理员或选择本地 Qwen。').waitFor()
assert.equal(bridge.sent.length,sends)
await m.reload()
await m.locator('#claude').getByText('切换').click()
await m.locator('dialog').getByText('确认切换').click()
await m.locator('#claude .badge').waitFor()
for(const engine of ['claude','agy']){
 const msg=await x.editorSend(engine,'MEMBER-'+engine)
 assert(msg.system&&!msg.managed)
}
result('stop-restore',{refusal:428,quota:'synthetic',resumed:true,selectable:true})
}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
const d=x.admin,m=x.phoneAdmin,p=x.editor
assert.equal(await x.callAdmin(d,'setHostLaunchEnv'),409)
assert.equal(await x.callAdmin(d,'list',{refreshProvider:'external'}),409)
const denied=await d.evaluate(async()=> (await fetch('/admin/subscriptions/api',{method:'POST',body:'{}',headers:{'Content-Type':'application/json'}})).status)
assert.equal(denied,403)
const owner=bridge.roster.find(m=>m.name==='alice').actor
const other=bridge.roster.find(m=>m.name==='bravo').actor
await query('UPDATE team.memberships SET portal_lead=false WHERE actor=$1 AND space=$2',[owner,bridge.projectId])
const lowered=await x.callAdmin(d,'list')
assert.equal(lowered,403)
await query('UPDATE team.memberships SET portal_lead=true WHERE actor=$1 AND space=$2',[owner,bridge.projectId])
const allowed=await x.callAdmin(d,'list')
assert.equal(allowed,200)
await query('UPDATE team.memberships SET portal_lead=true WHERE actor=$1 AND space=$2',[other,bridge.projectId])
assert.equal(await x.callAdmin(p,'list'),403)
await query('UPDATE team.memberships SET portal_lead=false WHERE actor=$1 AND space=$2',[other,bridge.projectId])
result('admin-role',{ownerDemoted:lowered,restored:allowed,otherLead:403,missingMarker:403})

}
{
const {a,b,button,click,assert,probe,delay,query,result,root,login,bridge,phone,send,txt,site}=x
await a.bringToFront()
await a.keyboard.press('Escape')
await button(a,'Got it').first().click({timeout:900}).catch(()=>{})
await a.getByRole('button',{name:'Settings',exact:true}).click()
await a.getByRole('menuitem',{name:'Settings',exact:true}).click()
await a.getByText('AI Provider Accounts',{exact:true}).first().click()
const link=a.getByText('打开公司管理后台 ↗',{exact:true})
await link.waitFor()
assert.equal(await link.getAttribute('href'),site+'/admin/subscriptions')
await a.screenshot({path:'evidence/07-settings.png'})
await b.screenshot({path:'evidence/top-mobile.png'})
result('paired-links',{desktop:true,phone:true,settings:'AI Provider Accounts'})

}
}
