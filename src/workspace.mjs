// A private native workspace never receives a subscription, a general network
// path or a terminal-accessible prompt API. A cloud turn has two halves:
//   1. a live, enrolled browser submits its exact text and chosen provider,
//   2. the isolated, native client presents the same digest for that provider.
// The browser's text alone enters the shared project queue, once per operation.
import {createHash} from 'node:crypto'
import {createServer} from 'node:net'
import {DatabaseSync} from 'node:sqlite'
import {targets,modelSelection,validModelId} from './model-selection.mjs'
import {createModelCatalog} from './agy-discovery.mjs'
import {dispatch} from './dispatch.mjs'

const sha=x=>createHash('sha256').update(x).digest('hex')
const key=(...parts)=>sha(JSON.stringify(parts))
const id=v=>typeof v==='string'&&v.length>0&&v.length<=256&&!/[\0-\x1f]/.test(v)
const sink=reason=>({kind:'closed',reason})
const cloud=k=>typeof k==='string'&&Object.hasOwn(targets,k)
const hash=/^[a-f0-9]{64}$/
const fail=(n=403)=>{throw Object.assign(Error('unavailable'),{status:n})}

export function workspaceTools({file,queue,current,member,accounts,discover}){
 const read=discover??((subscription,engine)=>
   dispatch({engine,modelsOnly:true,messages:[],until:Date.now()+23000,subscription},
     async()=>false,AbortSignal.timeout(23500)))
 const catalogs=new Map(Object.keys(targets).map(engine=>[engine,createModelCatalog(engine,accounts,read)]))
 const seen=new DatabaseSync(file)
 seen.exec('CREATE TABLE IF NOT EXISTS receipts(op TEXT PRIMARY KEY, until INTEGER NOT NULL) STRICT')
 const used=seen.prepare('SELECT 1 FROM receipts WHERE op=?')
 const take=seen.prepare('INSERT OR IGNORE INTO receipts VALUES (?,?)')
 const prune=seen.prepare('DELETE FROM receipts WHERE until < ?')
 const requests=new Map()
 // Bounded in-memory context only. The native Orca journal remains authoritative.
 const threads=new Map()
 const sockets=new Set()
 let closed=false
 function expire(){
  const now=Date.now()
  for(const [k,r] of requests)if(r.until<=now||!current(r.ctx))requests.delete(k)
  for(const [k,t] of threads)if(t.until<=now)threads.delete(k)
 }
 const timer=setInterval(expire,10000).unref()
 function forget(peer){
  for(const [k,r] of requests)if(r.ctx.peer===peer)requests.delete(k)
  for(const [k,t] of threads)if(t.peer===peer)threads.delete(k)
 }
 async function handle(req,res,ctx){
  const reply=status=>{
   if(!res.destroyed&&!res.headersSent)res.writeHead(status,{'cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer'}).end()
  }
  try{
   const h=req.headers
   if(closed||!ctx||!current(ctx)||req.method!=='POST'||req.url!=='/team/turn'||
      h.origin!=='https://'+h.host||req.headersDistinct.origin?.length!==1||
      (h['sec-fetch-site']&&h['sec-fetch-site']!=='same-origin')||h['content-type']!=='application/json'||
      req.headersDistinct['content-type']?.length!==1||h['content-encoding']||h['transfer-encoding'])fail()
   if(!/^[1-9]\d{0,4}$/.test(h['content-length'])||Number(h['content-length'])>27000)fail(413)
   let size=0
   const pieces=[]
   for await(const part of req){if((size+=part.length)>27000)fail(413);pieces.push(part)}
   const doc=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(pieces)))
   const {action,session,op,engine,model,effort,text,release}=doc
   if(!id(session)||!id(op)||!hash.test(release)||release!==ctx.release)fail()
   const attempt=key(ctx.actor,session,op)
   if(action==='cancel'){
    if(requests.get(attempt)?.ctx.prior===ctx.prior)requests.delete(attempt)
    return reply(204)
   }
   if(action!=='prepare'||!cloud(engine)||typeof text!=='string'||!text.trim()||text.length>4000||
      text.trim()!==text||text.includes('\0')||!text.isWellFormed()||
      Object.keys(doc).sort().join(',')!=='action,effort,engine,model,op,release,session,text'||
      !validModelId(engine,model))fail(422)
   const {scope,profile}=await member(ctx)
   if(closed||!current(ctx)||!profile.enabled.includes(engine)||res.destroyed)fail()
   const account=await accounts.route(ctx.actor,engine)
   if(!account.signed)fail(428)
   const listed=await catalogs.get(engine).lookup(account.profile,model)
   if(!listed||!modelSelection(engine,model,effort,listed))fail(422)
   if(!current(ctx)||res.destroyed)fail()
   expire()
   prune.run(Date.now())
   if(used.get(attempt)||requests.has(attempt))fail(409)
   if(queue.busy(ctx.actor)||requests.size>=16)fail(429)
   const digest=sha(text)
   for(const open of requests.values())if(open.engine===engine&&open.digest===digest)fail(409)
   requests.set(attempt,{ctx,engine,model,effort,digest,text,scope,profile:account.profile,
     thread:key(scope,session,engine,model,account.profile),until:Math.min(ctx.until,Date.now()+45000)})
   reply(204)
  }catch(e){reply([403,409,413,422,428,429,503].includes(e.status)?e.status:400)}
 }
 async function match(socket,raw){
  const list=!closed&&/^\{"list":"(agy|codex|claude)"\}\n$/.exec(raw)
  if(list){
   const rows=await catalogs.get(list[1]).get()
   return !closed&&rows.length?{kind:'models',rows}:sink('model')
  }
  const {engine,model,hashes}=JSON.parse(raw)
  if(closed||!cloud(engine)||!Array.isArray(hashes)||!hashes.length||hashes.length>80||
     hashes.some(h=>typeof h!=='string'||!hash.test(h)))return sink('forbidden')
  expire()
  const pairs=[...requests].filter(([,v])=>v.engine===engine&&v.model===model&&hashes.includes(v.digest))
  if(pairs.length!==1)return sink('forbidden')
  const [attempt,grant]=pairs[0]
  requests.delete(attempt)
  const {ctx,scope,thread,text}=grant
  if(!current(ctx)||socket.destroyed||grant.until<=Date.now())return sink('revoked')
  if(queue.busy(ctx.actor))return sink('busy')
  if(take.run(attempt,Date.now()+86400000).changes!==1)return sink('forbidden')
  const active={...ctx,channel:socket,until:Math.min(ctx.until,Date.now()+290000)}
  const previous=threads.get(thread)?.messages??[]
  const messages=[...previous,{role:'user',content:text}]
  while(messages.length>21||messages.reduce((s,m)=>s+m.content.length,0)>5200)messages.splice(0,2)
  return new Promise(resolve=>{
   let sent=false
   const finish=result=>{
    if(!sent||!current(active)||closed||result.kind!=='answer'||result.model!==model||result.effort!==grant.effort||
       typeof result.text!=='string'||result.text.length>20000||!result.text.trim())return resolve(sink(result.reason??'unknown'))
    const next=[...messages,{role:'assistant',content:result.text}]
    threads.delete(thread)
    if(threads.size>=96)threads.delete(threads.keys().next().value)
    threads.set(thread,{messages:next,peer:ctx.peer,until:Math.min(ctx.until,Date.now()+1800000)})
    resolve({kind:'answer',model,effort:grant.effort,text:result.text})
   }
   queue.submit(active,scope,attempt,1,{engine,model,effort:grant.effort,messages,profile:grant.profile,
     async checkModel(){
       const row=await catalogs.get(engine).lookup(grant.profile,model)
       return row&&modelSelection(engine,model,grant.effort,row)?row:null
     },
     permit(){if(sent||!current(active))fail();sent=true},finish})
  })
 }
 const server=createServer(socket=>{
  if(closed||sockets.size>=10)return socket.destroy()
  sockets.add(socket)
  socket.on('error',()=>{}).once('close',()=>sockets.delete(socket))
  const done=result=>{if(!socket.destroyed)socket.end(JSON.stringify(result)+'\n')}
  let buf=''
  socket.setTimeout(5000,()=>socket.destroy())
  socket.setEncoding('utf8')
  const read=text=>{
   buf+=text
   if(buf.length>6000)return socket.destroy()
   if(!buf.endsWith('\n'))return
   socket.off('data',read)
   socket.setTimeout(301000)
   match(socket,buf).then(done,()=>done(sink('forbidden')))
  }
  socket.on('data',read)
 })
 return {server,handle,forget,pending:()=>requests.size,close(){
  if(closed)return
  closed=true;clearInterval(timer);requests.clear();threads.clear()
  for(const s of sockets)s.destroy()
  if(server.listening)server.close()
  seen.close()
 }}
}
