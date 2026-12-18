import {writeFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
const hash=s=>createHash('sha256').update(String(s)).digest('hex').slice(0,16)
export async function desktop(x){
 const {a,b,button,click,assert,login,query,probe,delay}=x
 const text=(p,s)=>p.getByText(s,{exact:true}).first()
 const ready=async p=>{
  for(let i=0;i<30;i++){
    if((await query("SELECT count(*)::int AS n FROM team.devices WHERE bound"))[0].n>=(p===a?1:2))return
    await delay(300)
  }
  throw Error('Device not bound')
 }
 await a.waitForURL('**/desktop/web-index.html**',{timeout:28000})
 await ready(a)
 await login(b)
 await b.waitForURL('**/mobile/web-index.html**',{timeout:19000})
 await ready(b)
 const [instance]=await query("SELECT count(*)::int AS instances,count(DISTINCT d.device)::int AS devices,count(DISTINCT r.container)::int AS containers FROM team.runtimes r JOIN team.devices d USING(org,generation) WHERE r.state='ready' AND d.bound")
 assert.equal(instance.devices,2)
 assert.equal(instance.containers,1)
 assert.equal((await query("SELECT 1 FROM team.runtimes WHERE state='ready'")).length,1)
 x.result('paired',{devices:2,writers:1,appPaths:[a,b].map(p=>new URL(p.url()).pathname)})
 await text(a,'main').waitFor({timeout:16000})
 await button(a,'Got it').click({timeout:3000}).catch(()=>{})
 await text(a,'main').click()
 await click(a,'New tab')
 await click(a,'Configure Codex')
 await click(a,'Launch chat')
 await text(a,'Start a chat with Codex').waitFor({timeout:12000})
 x.send=async (msg,p=a)=>{
   const entry=p.locator('[contenteditable=true]:visible').first()
   await entry.fill(msg)
   await entry.press('Enter')
 }
 await x.send('DESK-1')
 const remote=await probe(a)
 const tabs=(await remote('session.tabs.listAll')).result.snapshots[0]
 x.s=tabs.tabs.find(t=>t.type==='agent-session').sessionId
 x.worktree=tabs.worktree
 x.history=async(p=a,s=x.s)=>(await (await probe(p))('agentSession.history',{direction:'tail',sessionId:s})).result.page
 x.result('desktop session',{session:hash(x.s),workspace:hash(x.worktree)})
 await text(a,'Lab reply · DESK-1').waitFor({timeout:9000})
}
const shot=async(p,name)=>p.screenshot({path:'evidence/'+name+'.png'})
const tx=(p,s)=>p.getByText(s,{exact:true}).first()
const visible=async(p,s)=>tx(p,s).waitFor({timeout:11000})
const messages=t=>t.items.filter(i=>i.body?.kind==='message').map(i=>[i.body.role,i.body.blocks[0]?.text])
async function match(x,id,expected){
 const pages=await Promise.all([x.history(x.a,id),x.history(x.b,id)])
 x.assert.equal(pages[0].sessionId,id)
 x.assert.equal(pages[1].sessionId,id)
 x.assert.deepEqual(messages(pages[0]),messages(pages[1]))
 const texts=messages(pages[0]).map(m=>m[1])
 for(const s of expected)x.assert.equal(texts.filter(t=>t===s).length,1)
 x.result('same native history',{session:hash(id),epoch:hash(pages[0].epoch),count:texts.length,content:hash(JSON.stringify(texts)),verified:expected})
}
export async function phone(x){
 const {a,b,click,assert,delay}=x
 await tx(b,'main').click()
 await visible(b,'Lab reply · DESK-1')
 x.phone=async msg=>{await b.getByRole('textbox',{name:'Ask anything'}).fill(msg);await click(b,'Send message')}
 await x.phone('PHONE-1')
 for(const p of [a,b])await visible(p,'Lab reply · PHONE-1')
 await match(x,x.s,['DESK-1','PHONE-1','Lab reply · DESK-1','Lab reply · PHONE-1'])
 await shot(a,'desktop-session')
 await shot(b,'mobile-session')
 x.urls=[a.url(),b.url()]
 assert.match(new URL(b.url()).pathname,/\/mobile\/web-index.html$/)
 await Promise.all([a.reload(),b.reload()])
}
export async function approvals(x){
 const {a,b,button,send,click,assert,delay}=x
 await send('CHECK-WRITE denied')
 await click(b,'Deny')
 await visible(a,'Declined')
 const fs=await import('node:fs')
 const volumes=x.root+'/workspace/state/native/volumes'
 const [owner]=fs.readdirSync(volumes)
 const marker=volumes+'/'+owner+'/work/sample/approved.txt'
 assert(!fs.existsSync(marker))
 await send('CHECK-WRITE approved')
 await finishApproval(x)
}
export async function finishApproval(x){
 const {a,b,button,assert}=x
 const fs=await import('node:fs')
 const volumes=x.root+'/workspace/state/native/volumes'
 const [owner]=fs.readdirSync(volumes)
 const marker=volumes+'/'+owner+'/work/sample/approved.txt'
 await button(a,'Got it').click({timeout:2000}).catch(()=>{})
 await Promise.all([a,b].map(p=>button(p,'Allow').waitFor()))
 await shot(b,'approval-mobile')
 await Promise.all([a,b].map(p=>button(p,'Allow').evaluate(e=>e.click())))
 await visible(a,'Approved once')
 assert.equal(fs.readFileSync(marker,'utf8'),'approved\n')
 assert.deepEqual((await x.history()).actionablePromptIds,[])
 x.result('approval',{refusalWrites:0,simultaneousClicks:2,approvedWrites:1,pending:0})
}
export async function bot(x){
 const {a,b,button,click,send,phone,probe,assert}=x
 await click(b,'Back to worktrees')
 await click(b,'New bot')
 await b.getByRole('textbox',{name:'Name your bot'}).fill('Harbor')
 await click(b,'Create')
 await visible(a,'Lab reply · Ready')
 await tx(b,'Harbor').click()
 await tx(a,'Harbor').click()
 await visible(b,'Lab reply · Ready')
 await phone('BOT-1')
 await visible(a,'BOT-1')
 await send('BOT-2')
 await visible(b,'Lab reply · BOT-2')
 const bots=await Promise.all([a,b].map(async p=>(await (await probe(p))('bots.list')).result.bots[0]))
 const {id,chatSessionId}=bots[0]
 assert.equal(id,bots[1].id)
 assert.equal(chatSessionId,bots[1].chatSessionId)
 x.bot=bots[0]
 x.result('home',{bot:hash(id),home:hash(chatSessionId)})
 await match(x,chatSessionId,['BOT-1','BOT-2','Lab reply · BOT-1','Lab reply · BOT-2'])
 await shot(a,'desktop-bot')
 await shot(b,'mobile-bot')
}
export async function refresh(x){
 const {a,b,assert,button}=x
 await button(a,'Got it').click({timeout:2500}).catch(()=>{})
 for(const p of [a,b]){
  await visible(p,'Lab reply · PHONE-1')
  assert.equal((await x.history(p)).sessionId,x.s)
 }
 x.result('restore',{workbenchSameVersion:x.urls.every((s,i)=>s===[a,b][i].url()),desktop:true,expo:true,session:hash(x.s)})
 await Promise.all([shot(a,'refresh-desktop'),shot(b,'refresh-mobile')])
}
export async function workspace(x){
 const {a,b,click,assert,probe}=x
 await click(b,'Use "lighthouse"')
 await click(b,'Create')
 await visible(b,'Start a chat with Codex')
 await visible(a,'lighthouse')
 const ids=await Promise.all([a,b].map(async p=>{
  const rows=(await (await probe(p))('worktree.ps')).result.worktrees
  return rows.find(t=>t.displayName==='lighthouse').worktreeId
 }))
 assert(ids[0]&&ids[0]===ids[1])
 x.result('mobile create',{sameList:true,id:hash(ids[0]),agentTab:true})
 await shot(b,'mobile-create')
}
export async function files(x){
 const {a,button,click,delay,assert}=x
 const fs=await import('node:fs')
 const volumes=x.root+'/workspace/state/native/volumes'
 const [owner]=fs.readdirSync(volumes)
 const file=volumes+'/'+owner+'/work/sample/note.txt'
 await a.locator('.monaco-editor .view-lines,.cm-content').first().click()
 await a.keyboard.press('Control+End')
 await a.keyboard.type('Edited in Web')
 await a.keyboard.press('Control+s')
 await delay(500)
 assert.equal(fs.readFileSync(file,'utf8').trim(),'First line\nEdited in Web')
 x.result('file',{saved:true,verifiedOnDisk:true})
 await shot(a,'editor')
 await a.getByRole('button',{name:/^Source Control/}).first().click()
 await a.getByRole('radio',{name:'Changes'}).click()
 await button(a,'Stage').last().locator('../..').hover()
 await delay(160)
 await shot(a,'git-diff')
 await button(a,'Stage').last().click()
 await delay(370)
 await shot(a,'git-staged')
 await terminal(x)
}
export async function terminal(x){
 const {a,delay}=x
 await a.getByRole('button',{name:'sample Close tab sample'}).click()
 await a.getByRole('textbox',{name:'Terminal input'}).focus()
 await a.keyboard.type("PS1='$ '; clear; pwd && git status --short")
 await a.keyboard.press('Enter')
 await delay(700)
 await shot(a,'terminal')
}
export async function reattach(x){
 const {a,assert,button,probe,delay}=x
 const view=async()=>(await a.locator('body').innerText())
 const pty=async()=>(await (await probe(a))('terminal.list')).result.terminals.find(t=>t.worktreePath==='/work/sample')
 const before=await pty()
 assert.match(await view(),/\/work\/sample\s+M  note\.txt/)
 x.result('stage',{gitDiff:true,indexModified:true,pwd:'/work/sample'})
 await a.reload()
 await button(a,'Got it').click({timeout:4300}).catch(()=>{})
 await a.getByRole('textbox',{name:'Terminal input'}).focus()
 await a.keyboard.type('echo REATTACHED && git status --short')
 await a.keyboard.press('Enter')
 await delay(720)
 assert.match(await view(),/REATTACHED\s+M  note\.txt/)
 const after=await pty()
 assert(after.ptyId&&before.ptyId===after.ptyId&&before.incarnationId===after.incarnationId)
 x.result('terminal',{samePty:hash(after.ptyId),sameIncarnation:true,afterReload:true})
 await shot(a,'terminal-after')
}
