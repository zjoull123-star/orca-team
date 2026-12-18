import {randomUUID} from 'node:crypto'
export async function versions(x){
 const {a,b,click,assert,result,site}=x
 const original=a.url()
 const stale=await a.evaluate(async()=>{
   const other=location.pathname.replace(/\/r2\/[a-f0-9]{64}/,'/r2/'+'0'.repeat(64))
   const read=async path=>(await fetch(path)).status
   return [await read(other),await read('/assets/team.js'),
     (await fetch('/team/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({action:'send',space:'lobby'})})).status]
 })
 assert.deepEqual(stale,[404,404,403])
 const status=await b.evaluate(async()=> (await fetch('/web-index.html')).headers.get('x-team-release'))
 assert.equal(status,new URL(original).pathname.split('/')[2])
 await click(a,'手机版')
 await a.waitForURL('**/mobile/web-index.html')
 await a.getByText('已连接',{exact:true}).first().waitFor()
 await click(a,'桌面版')
 await a.waitForURL(original)
 await a.getByText('Orca Team',{exact:true}).first().waitFor()
 result('release',{stale,release:status,manualSwitch:'ok'})
}
export async function revoke(x){
 const {a,b,assert,result,query,delay,click,site}=x
 const {createHash}=await import('node:crypto')
 const grant=(await b.context().cookies()).find(c=>c.name==='__Host-workbench')
 const handle=createHash('sha256').update(grant.value).digest('hex')
 const count=await query("DELETE FROM team.grants WHERE kind='lease' AND digest=$1 RETURNING 1",[handle])
 assert.equal(count.length,1)
 await delay(1400)
 const code=async p=>p.evaluate(async()=> (await fetch('/web-index.html')).status)
 const other=await code(a)
 const denied=await code(b)
 result('lease',{revoked:denied,sibling:other})
 assert.equal(denied,403)
 assert.equal(other,200)
 await x.button(a,'Got it').click({timeout:1200}).catch(()=>{})
 await click(a,'门户')
 await a.waitForURL(u=>u.origin===site)
 result('portal',{separate:true})
}
export async function reconnect(x){
 const {a,b,assert,result,delay}=x
 let count=0
 const links=[]
 await b.routeWebSocket('**/*',ws=>{
  const server=ws.connectToServer()
  links.push({ws,server})
  count++
 })
 await b.reload()
 const last=b.getByText('Lab reply · BOT-2',{exact:true}).first()
 await last.waitFor()
 assert(links.length)
 const before=count
 for(const {ws,server} of links.splice(0))await Promise.all([ws.close({code:1011}),server.close({code:1011})])
 await delay(2400)
 await last.waitFor()
 assert(count>before)
 await x.phone('BOT-3')
 const next='Lab reply · BOT-3'
 for(const p of [a,b])await p.getByText(next,{exact:true}).first().waitFor()
 const rows=await x.history(a,x.bot.chatSessionId)
 assert.equal(rows.items.filter(i=>i.body?.blocks?.[0]?.text==='BOT-3').length,1)
 result('reconnect',{dropped:before,sameHome:true,messageCount:1,replyBoth:true})
}
export async function archive(x){
 const {a,b,click,assert,result,map}=x
 const {createHash}=await import('node:crypto')
 const {DatabaseSync}=await import('node:sqlite')
 const name=map.get(new URL(a.url()).host)+'.team.test'
 const scope=createHash('sha256').update(JSON.stringify([name,'lobby'])).digest('hex')
 const seed=randomUUID()
 await click(a,'旧记录')
 await a.locator('dialog[open]').getByText('没有文字记录。').waitFor()
 await a.locator('dialog[open]').getByText('关闭').click()
 const db=new DatabaseSync('lab/web03/threads.sqlite')
 db.prepare('INSERT INTO threads VALUES (?,?,?,?,?,?,?)').run(scope,seed,'old','Harbor II','Harbor II',Date.now(),1)
 db.prepare('INSERT INTO turns VALUES (?,?,?,?,?)').run(scope,seed,1,'Legacy prompt','Archive only')
 db.close()
 for(const p of [a,b]){
   await click(p,'旧记录')
   await p.locator('dialog[open]').getByText('Harbor II · local').click()
   await p.locator('dialog[open]').getByText(/Archive only/).last().waitFor()
   assert.equal(await p.locator('dialog[open] textarea,dialog[open] input,dialog[open] [contenteditable=true]').count(),0)
   await p.screenshot({path:'evidence/archive-'+(p===a?'desktop':'mobile')+'.png'})
   await p.locator('dialog[open]').getByText('关闭').click()
 }
 const history=await x.history(a,x.bot.chatSessionId)
 assert(!JSON.stringify(history).includes('Archive only'))
 result('archive',{sameName:true,explicitRead:true,nativeUnchanged:true})
}
export async function origin(x){
 const {a,b,browser,site,result,assert}=x
 const host=new URL(a.url()).origin
 const blank=await browser.newContext({ignoreHTTPSErrors:true,extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.3'}})
 try{
   const page=await blank.newPage()
   const response=await page.goto(host+'/web-index.html')
   const denied=response.status()
   assert.equal(denied,403)
   const addr=await response.serverAddr()
   assert.equal(addr.ipAddress,'127.0.0.1')
   const https=await import('node:https')
   const ticket=await new Promise((resolve,reject)=>{
     const req=https.request({hostname:'127.0.0.1',port:addr.port,rejectUnauthorized:false,agent:false,
       path:'/redeem',method:'POST',headers:{host:new URL(host).host,origin:site,'x-forwarded-proto':'https',
       'cf-connecting-ip':'192.0.2.3','content-type':'application/x-www-form-urlencoded'}},r=>{r.resume();resolve(r.statusCode)})
     req.on('error',reject)
     req.end('ticket='+'0'.repeat(43))
   })
   assert.equal(ticket,403)
   const stale=await a.evaluate(()=>new Promise(resolve=>{
    const ws=new WebSocket('wss://'+location.host+'/?orca-client=web&release='+'0'.repeat(64))
    ws.onopen=()=>{ws.close();resolve(false)}
    ws.onerror=()=>resolve(true)
   }))
   assert(stale)
   result('entry',{missingLease:denied,invalidTicket:ticket,wrongReleaseWsClosed:stale})
 }finally{await blank.close()}
}
