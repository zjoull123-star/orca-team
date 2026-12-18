import {accountDirectory} from './account-directory.mjs'
import {accountRoutes} from './account-routes.mjs'
import {workspaceTools} from './workspace.mjs'
import {providerProxy} from './provider-proxy.mjs'
import {createPersonalWake,personalOpen} from './personal-wake.mjs'
import {admitsRelease} from '../stage/edge/local.mjs'
import {createPanel} from './panel.mjs'
const projectRoot=readFileSync(new URL('../state/project-root',import.meta.url),'utf8').trim()
assert.match(projectRoot,/^\/home\/orca\/\.r30\.[A-Za-z0-9]{8}$/)
const {access,portal}=await import(pathToFileURL(join(projectRoot,'access.mjs')))
import {startProject,projectRoute} from './project.mjs'
import {cookie as projectCookie} from '../team/program/services/access-gateway/portal-request.mjs'
import {pathToFileURL} from 'node:url'
// Personal services keep their original code, schema, ledger, private bridge and mounts.
const personalModule=path=>import(pathToFileURL(resolve(path)))
import {createRequire} from 'node:module'
import {readFileSync,existsSync,lstatSync,renameSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {randomBytes,createHash,randomUUID} from 'node:crypto'
import {isIP} from 'node:net'
import {strict as assert} from 'node:assert'
import http from 'node:http'
import https from 'node:https'
const {startPostgresGateway}=await personalModule('./release/program/services/access-gateway/postgres-gateway.mjs')
const {localPersonalRuntime}=await personalModule('./release/program/services/runtime-manager/personal-local.mjs')
const {passwordHash}=await personalModule('./release/program/services/team-api/account-credentials.mjs')
const {portalServer,listenPrivate}=await import('../stage/edge/portal.mjs')
const {openPool}=await import('../stage/edge/pool.mjs')
const {Client}=createRequire(resolve('release/program/services/team-api/postgres/pool.mjs'))('pg')
const digest=s=>createHash('sha256').update(s).digest('hex')
const read=p=>readFileSync(p,'utf8').trim()
const settings=JSON.parse(read('conf/site.json'))
const welcome=readFileSync(new URL('./gbos.html',import.meta.url))
const memberWelcome=welcome.toString('utf8').replace(/<!--personal-->[\s\S]*?<!--\/personal-->/g,'')
const homeFor=ctx=>ctx.member.actor===actor?welcome.toString('utf8'):memberWelcome
const projectStyle=readFileSync(join(projectRoot,'release/program/services/access-gateway/portal.css'),'utf8')+
 '\n/* Roster changes require separate enrollment on this site. */\nform[action$="/members"]{display:none!important}\n'
const inlineStyles=readFileSync(new URL('./work.css',import.meta.url),'utf8')
assert.match(settings.owner,/^[0-9a-f]{64}$/)
const desk=read('conf/gbos-host')
assert.match(desk,/^wb-[0-9a-f]{20}\.example\.invalid$/)
const roster=JSON.parse(read(new URL('../state/roster.json',import.meta.url)))
assert.equal(read(new URL('../state/identity.sha256',import.meta.url)),settings.owner)
assert.ok(Array.isArray(roster.members)&&roster.members.length>0&&roster.members.length<=24)
for(const name of ['actor','identity','name'])assert.equal(roster.members.length,new Set(roster.members.map(m=>m[name])).size)
const validators=await Promise.all(roster.members.map(async m=>{
 assert.match(m.name,/^[a-z][a-z0-9_-]{2,63}$/)
 assert.match(m.identity,/^[a-f0-9]{64}$/)
 const check=await access(read('conf/gbos-aud'),m.identity)
 return req=>{const a=check(req);return a?{...a,peer:digest(a.peer+'|'+m.actor),member:m}:null}
}))
function identify(req){
 for(const validate of validators){const known=validate(req);if(known)return known}
 return null
}
assert.equal(settings.team,'owner01')
const root=process.cwd(),org=read('conf/org'),actor=read('conf/actor')
const tls={key:readFileSync('private/key'),cert:readFileSync('private/cert')}
process.umask(0o077)
const local=localPersonalRuntime({controlSocket:resolve('state/native/control/controller.sock'),links:resolve('state/native/links')})
const database='r2',port=55428,host=resolve('db')
const bridge=randomBytes(31).toString('hex')
const db=new Client({host,port,user:'postgres',database})
await db.connect()
const init=await db.query("INSERT INTO team.portal_accounts(org,actor,name,password_hash,admin) VALUES ($1,$2,$3,$4,false) ON CONFLICT (org,actor) DO UPDATE SET password_hash=EXCLUDED.password_hash WHERE NOT team.portal_accounts.admin AND team.portal_accounts.name=$3 RETURNING admin",[org,actor,settings.team,passwordHash(bridge)])
assert.equal(init.rows.length,1)
assert.equal(init.rows[0].admin,false)
await db.end()
const gateway=await startPostgresGateway({tls,port:8443,postgres:{database,dbPort:port,socketDirectory:host,defaultOrg:'tryout',
  workbench:{...local,personal:local,webRoot:resolve('release/program/web')},discussions:false}})
const inner=new URL(gateway.origin)
assert.equal(inner.host,'portal.team.test:8443')
// Only a previously unassigned workbench origin. The retired address remains permanently excluded.
const expected=JSON.parse(read('conf/directory-binding.json')).generation
const key='w-'+expected
const ledgerFile=resolve('state/gbos-address.sqlite')
const ledger=openPool(ledgerFile,['wb-'+digest('unused '+org).slice(0,20)+'.example.invalid',desk])
assert.equal(ledger.get(desk),key)
assert.equal(ledger.personal(settings.team,key),true)
const map={
  get(h){return h===desk && ledger.get(h)===key ? key : null},
  bind(id,n){return id===key && n===settings.team && ledger.personal(n,id) && ledger.get(desk)===id ? desk:null},
  slot(h){return h===desk?1:-1},
  personal(n,id){return n===settings.team && id===key && ledger.personal(n,id)}
}
const agent=new https.Agent({ca:tls.cert,keepAlive:false,maxSockets:64})
const requestUpstream=(opt,cb)=>https.request({hostname:'127.0.0.1',port:inner.port,servername:inner.hostname,agent,...opt},cb)
const edge=portalServer({publicHost:portal,internal:inner.host,map,enable:true,requestUpstream})
const authSock=resolve('private/gbos-auth.sock')
const safeListen=async(s,p)=>{
  const st=lstatSync(p,{throwIfNoEntry:false})
  if(st){assert.ok(st.isSocket() && st.uid===process.getuid());renameSync(p,p+'.old-'+randomUUID())}
  process.umask(0o177)
  try{await listenPrivate(s,p)}finally{process.umask(0o077)}
}
await safeListen(edge,authSock)
assert.ok(roster.members.some(m=>m.actor===actor&&m.identity===settings.owner&&m.name===settings.team))
assert.ok(!Object.hasOwn(roster,'seats')&&roster.pool?.mode==='project-text')
const previous=read(new URL('../state/previous',import.meta.url))
assert.match(previous,/^\/home\/orca\/\.ot-cli\.[A-Za-z0-9]{8}$/)
const project=await startProject({org,actor,user:settings.team,tls,portal,agent,roster,listen:safeListen})
const sessions=new Map(),handoffs=new Map()
const accounts=accountDirectory({org,roster:roster.members,owner:actor})
const epochs=new Map(),signingOut=new Set()
const epochOf=peer=>epochs.get(peer)??0
const live=ctx=>!signingOut.has(ctx.peer)&&ctx.epoch===epochOf(ctx.peer)
const deskRelease=JSON.parse(read(new URL('../stage/dist/catalog.json',import.meta.url)))[read('support/server/orcad/.version')]
assert.match(deskRelease,/^[a-f0-9]{64}$/)
function current(ctx){
 if(!live(ctx)||sessions.get(ctx.prior)!==ctx.state||!(ctx.state?.until>Date.now())||ctx.state.peer!==ctx.peer||ctx.until<=Date.now())return false
 if(ctx.state.role==='project')return true
 const parent=sessions.get(ctx.state.parent)
 return ctx.state.role==='desk'&&ctx.actor===actor&&parent?.role==='portal'&&parent.actor===actor&&
   parent.until>Date.now()&&parent.peer===ctx.peer&&ctx.release===deskRelease&&!ctx.channel?.destroyed
}
async function member(ctx,detail=false){
 if(ctx.state.role!=='desk')return project.tools.member(ctx,detail)
 assert.ok(current(ctx)&&!detail)
 const host=key+'.team.test'
 // Use the same content-address and personal gateway authorization as WS.
 assert.ok(await admitsRelease(requestUpstream,host,{host:host+':8443',cookie:ctx.state.body},deskRelease))
 assert.ok(current(ctx))
 const row=ctx.state
 if(!ctx.token){
   if(!row.projectAccess||row.projectAccess.expires<=Date.now()){
     const issued=project.tools.signWorkspace(actor,project.bridges.get(actor))
     row.projectAccess={issued,expires:Date.now()+29*60000}
   }
   const access=row.projectAccess
   try{
    ctx.token=await access.issued
    assert.ok(ctx.token&&current(ctx))
    ctx.until=Math.min(ctx.until,access.expires)
   }catch(error){if(access===row.projectAccess)delete row.projectAccess;throw error}
 }
 const allowed=await project.tools.member(ctx)
 assert.ok(current(ctx))
 return allowed
}
const tools=createPanel({
 origin:'https://'+portal,service:{...project.tools,member},
 current,
 accounts,file:join(previous,'state/team.sqlite')
})
const parent=read(new URL('../state/parent',import.meta.url))
assert.match(parent,/^\/home\/orca\/\.ot-work\.[A-Za-z0-9]{8}$/)
const workspace=workspaceTools({file:join(parent,'state/receipts.sqlite'),queue:tools.queue,current,member,accounts})
const subscription=accountRoutes({accounts,current,member,busy:tools.queue.cloudBusy,portal})
const registered=resolve('state/native/registry',expected)
const identity=JSON.parse(read(join(registered,'binding')))
assert.ok(identity.org===org&&identity.actor===actor&&identity.generation===expected&&!identity.repo_commit&&!existsSync(join(registered,'retired')))
const personalWake=createPersonalWake({
 adapter:local,postgres:await personalModule('./release/program/services/team-api/postgres/pool.mjs'),
 connection:{database,dbPort:port,socketDirectory:host},binding:identity,version:read('support/server/orcad/.version'),
 report:(phase,ms)=>console.info('personal readiness',phase,ms)
})
await safeListen(workspace.server,resolve('state/native/links',expected,'team-cli.sock'))
// The member's native Claude, Codex and agy use the company accounts selected in
// the admin console. Credentials stay on this host; see src/provider-proxy.mjs.
const provider=providerProxy({accounts,actor})
await safeListen(provider.server,resolve('state/native/links',expected,'team-provider.sock'))
const prefix={project:'__Host-session=',portal:'__Host-session=',desk:'__Host-workbench='}
const tag=role=>role==='project'?'__Host-r2t30project=':'__Host-r2t28'+role+'='
function retire(id){
 const prior=sessions.get(id)
 if(!prior)return
 sessions.delete(id)
 if(prior.role==='project'&&prior.actor===actor)accounts.retire(id)
 for(const socket of prior.sockets)socket.destroy()
 if(prior.role==='portal'){
  for(const [key,row] of sessions)if(row.parent===id)retire(key)
  for(const [key,t] of handoffs)if(t.parent===id)handoffs.delete(key)
 }
}
function expire(){
 const now=Date.now()
 for(const [id,row] of sessions)if(row.until<=now)retire(id)
 for(const [id,row] of handoffs)if(row.end<=now)handoffs.delete(id)
}
setInterval(expire,1000).unref()
function wrap(role,ctx,cookie){
 assert.ok(cookie.startsWith(prefix[role]) && /; *Secure/i.test(cookie) && /; *HttpOnly/i.test(cookie) && !/;\s*Domain=/i.test(cookie))
 const body=cookie.split(';')[0]
 const fresh=body.length>prefix[role].length
 const id=randomBytes(32).toString('base64url')
 if(fresh){
   expire()
   assert.ok(live(ctx) && ctx.until>Date.now() && sessions.size<128)
   if(role==='desk')assert.ok(sessions.has(ctx.parent))
   sessions.set(id,{role,actor:ctx.member?.actor,peer:ctx.peer,parent:ctx.parent,body,until:Math.min(ctx.until,Date.now()+(role==='project'?29*60000:8*3600*1000)),sockets:new Set(),landing:role==='portal'})
 }
 if(ctx.prior)retire(ctx.prior)
 return tag(role)+(fresh?id:'')+'; Path=/; Secure; HttpOnly; SameSite=Strict'+(fresh?'':'; Max-Age=0')
}
function filter(req,role){
 const h=req.headers
 const single=n=>req.headersDistinct[n]?.length===1
 if(!single('host')||h.host!==(role==='desk'?desk:portal)||!single('x-forwarded-proto')||h['x-forwarded-proto']!=='https')return null
 if(!single('cf-connecting-ip')||!isIP(h['cf-connecting-ip']))return null
 const auth=role==='desk'?{}:identify(req)
 if(!auth)return null
 const epoch=epochOf(auth.peer)
 const found=(h.cookie??'').split(/;\s*/).filter(v=>v.startsWith(tag(role)))
 delete h.cookie
 delete h['cf-access-jwt-assertion']
 delete h['cf-access-authenticated-user-email']
 if(found.length>1)return null
 const id=found[0]?.slice(tag(role).length)
 const state=sessions.get(id)
 if(state && state.role===role && (role==='desk'||state.peer===auth.peer) && state.until>Date.now()){
  if(auth.until)state.until=Math.min(state.until,auth.until)
  h.cookie=state.body
  return {...auth,epoch,prior:id,state,ip:h['cf-connecting-ip']}
 }
 return {...auth,epoch,ip:h['cf-connecting-ip']}
}
function page(res,code,body,extra={}){
 res.writeHead(code,{'content-type':'text/html; charset=utf-8','cache-control':'private, no-store','referrer-policy':'same-origin','x-content-type-options':'nosniff','x-frame-options':'DENY','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",...extra}).end(body)
}
function retry(res,n=0){
 page(res,n?429:503,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orca Team</title><main><p>'+(n?'请在 '+n+' 秒后重试。':'暂时无法打开工作台。')+'</p><a href="/connect">回到测试入口</a></main></html>')
}
function signIn(req,res,ctx,role='portal'){
 const team=role==='project'
 if(!live(ctx))return retry(res,2)
 const location=team?(req.url==='/admin/subscriptions'?'/admin/subscriptions':project.board):'/'
 if(team&&ctx.prior)return res.writeHead(303,{location,'cache-control':'no-store'}).end()
 const body=new URLSearchParams({org:'tryout',user:team?ctx.member.name:settings.team,password:team?project.bridges.get(ctx.member.actor):bridge}).toString()
 const upstream=http.request({socketPath:team?project.authSock:authSock,method:'POST',path:'/sessions',agent:false,headers:{
   host:portal,origin:'https://'+portal,'x-forwarded-proto':'https','cf-connecting-ip':ctx.ip,
   'content-type':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(body)
 }},resp=>{
   resp.resume()
   const cs=resp.headers['set-cookie']??[]
   if(resp.statusCode===429)return retry(res,Math.min(120,Math.max(1,Number(resp.headers['retry-after'])||60)))
   if(resp.statusCode!==303||resp.headers.location!=='https://'+portal+'/'||cs.length!==1){console.warn('private entry',resp.statusCode);return retry(res)}
   let token
   try{token=wrap(role,ctx,cs[0])}catch{return retry(res)}
   res.writeHead(303,{location,'set-cookie':token,'cache-control':'no-store','referrer-policy':'no-referrer'}).end()
 })
 upstream.once('error',()=>{if(!res.headersSent)retry(res)})
 upstream.setTimeout(15000,()=>upstream.destroy())
 upstream.end(body)
}
// Submit each gateway's normal sign-out for the currently verified member.
// Only server-side session records are used. No caller-provided cookie is forwarded.
function finishGateway(role,state,ip){
 return new Promise(resolve=>{
  const end=http.request({socketPath:role==='project'?project.authSock:authSock,
   method:'POST',path:'/logout',agent:false,headers:{
   host:portal,origin:'https://'+portal,'x-forwarded-proto':'https','cf-connecting-ip':ip,
   cookie:state.body,'content-length':0,'content-type':'application/x-www-form-urlencoded'
  }},reply=>{
   reply.resume()
   resolve(reply.statusCode===303 && reply.headers.location==='https://'+portal+'/')
  })
  end.once('error',()=>resolve(false))
  end.setTimeout(5000,()=>end.destroy())
  end.end()
 })
}
async function signOut(req,res,ctx){
 if(!ctx.prior||req.headersDistinct.origin?.length!==1||req.headers.origin!=='https://'+portal||
    req.headers['transfer-encoding']||req.headers['content-encoding']||
    !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'')||
    !['0','11'].includes(req.headers['content-length']??'0'))return page(res,403,message)
 let form=''
 for await(const chunk of req){form+=chunk.toString();if(form.length>11)return page(res,403,message)}
 if((form!==''&&form!=='view=portal')||!sessions.has(ctx.prior)||!live(ctx))
   return page(res,403,message)
 return retireAll(res,ctx)
}
async function retireAll(res,ctx,fromCLI=false){
 const active=new Map()
 for(const row of sessions.values()){
   if(row.role!=='desk'&&row.peer===ctx.peer&&row.until>Date.now())active.set(row.role,row)
 }
 signingOut.add(ctx.peer);epochs.set(ctx.peer,ctx.epoch+1);workspace.forget(ctx.peer);tools.revoke(ctx.peer)
 try{
   for(const [id,row] of sessions)if(row.peer===ctx.peer)retire(id)
   const results=await Promise.allSettled([...active].map(([role,row])=>finishGateway(role,row,ctx.ip)))
   if(results.some(x=>x.status!=='fulfilled'||!x.value))console.warn('Local sessions retired, gateway sign-out not confirmed')
 }finally{signingOut.delete(ctx.peer)}
 const cookies=['portal','project'].map(r=>tag(r)+'; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
 if(fromCLI)return res.writeHead(204,{'set-cookie':cookies,'cache-control':'no-store'}).end()
 res.writeHead(303,{location:'/cdn-cgi/access/logout','set-cookie':cookies,'cache-control':'no-store','referrer-policy':'no-referrer'}).end()
}
const message='<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Orca Team</title><h2>Orca Team · R2</h2><p>请先从测试站入口登录。</p><a href="https://'+portal+'/">回到工作台入口</a></html>'
function serve(req,res){
 const userPortal=req.headers.host===portal
 const hasProject=(req.headers.cookie??'').split(/;\s*/).some(v=>{
   if(!v.startsWith(tag('project')))return false
   const r=sessions.get(v.slice(tag('project').length))
   return r?.role==='project'&&r.until>Date.now()
 })
 const retired=req.url==='/tools'||req.url==='/cli'||req.url.startsWith('/cli/')
 const account=req.url==='/admin/subscriptions'||req.url.startsWith('/admin/subscriptions/')
 const cli=req.url.startsWith('/workspace/')
 const team=userPortal && (cli||account||retired||req.url==='/team'||((req.url!=='/logout'&&req.url!=='/portal.css'||hasProject)&&projectRoute(req.method,req.url)))
 const role=!userPortal?'desk':team?'project':'portal'
 const ctx=filter(req,role)
 res.setHeader('X-Orca-Trial','R2')
 if(!ctx){
   if(userPortal)return page(res,403,'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><h2>Orca Team · R2</h2><p>当前登录身份未获测试权限，请使用登记的工作邮箱登录。</p><a href="/cdn-cgi/access/logout">退出 Cloudflare Access</a></html>')
   return page(res,403,message)
 }
 if(account&&(!userPortal||ctx.member?.actor!==actor||ctx.member.identity!==settings.owner||ctx.state&&ctx.state.actor!==actor))
  return page(res,403,message)
 if(role==='desk'&&req.url==='/team/turn'){
  if(!ctx.prior||!ctx.state.sockets.size||existsSync(join(registered,'retired')))return page(res,403,message)
  const {peer,until}=ctx.state
  const active={...ctx,actor,peer,epoch:epochOf(peer),until,release:deskRelease}
  return workspace.handle(req,res,active)
 }
 const isGet=req.method==='GET'
 const redeem=role==='desk' && req.method==='POST'&&req.url==='/redeem'
 if(retired&&userPortal){
   if(isGet&&['/tools','/cli','/cli/'].includes(req.url))return res.writeHead(303,{location:ctx.member.actor===actor?'/admin/subscriptions':'/team','cache-control':'no-store'}).end()
   return page(res,410,message)
 }
 if(cli||account&&!(req.url==='/admin/subscriptions'&&req.method==='POST')){
  if(!userPortal||role!=='project')return page(res,403,message)
  if(!ctx.prior){
   if(isGet&&req.url==='/admin/subscriptions')return page(res,200,homeFor(ctx))
   return page(res,403,message)
  }
  ctx.token=projectCookie(req)
  ctx.actor=ctx.member.actor
  ctx.until=Math.min(ctx.until,ctx.state.until)
  if(!ctx.token)return page(res,403,message)
  if(account)return subscription(req,res,ctx)
  return tools.handle(req,res,ctx).catch(()=>{if(!res.headersSent)retry(res);else res.destroy()})
 }
 if(userPortal){
  if(!team&&ctx.member.actor!==actor&&!(isGet&&['/','/connect'].includes(req.url)))
   return page(res,403,message)
  if(req.method==='POST'&&req.url==='/logout'){
    signOut(req,res,ctx).catch(()=>{if(!res.headersSent)retry(res);else res.destroy()})
    return
  }
  if(isGet && (req.url==='/connect'||req.url==='/team'||(req.url==='/'&&!ctx.state?.landing))){
   const active=ctx.state||hasProject?homeFor(ctx).replace('</article>','<form method="post" action="/logout"><button style="background:transparent;color:var(--faint);padding:4px" type="submit">退出所有设备</button></form></article>'):homeFor(ctx)
   return page(res,200,active)
  }
  if(req.method==='POST' && (req.url==='/connect'||req.url==='/team'||req.url==='/admin/subscriptions')){
   if(req.headers.origin!=='https://'+portal||req.headersDistinct.origin?.length!==1||!/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers['content-type']??'')||(req.headers['content-length']??'0')!=='0'||req.headers['transfer-encoding'])return page(res,403,'请从测试站首页进入。')
   req.resume();return signIn(req,res,ctx,role)
  }
  if(team){
    if(!ctx.prior){
     if(isGet && req.url.startsWith('/projects'))return res.writeHead(303,{location:'/team','cache-control':'no-store'}).end()
     return page(res,403,'<meta name="viewport" content="width=device-width,initial-scale=1"><p>项目登录已过期。请保留未保存的文本，再从入口进入。</p><a href="/">回到测试入口</a>')
    }
    if(!projectRoute(req.method,req.url)||req.headersDistinct.origin?.length>1)return page(res,403,message)
    if(req.method==='GET'&&req.url==='/portal.css')return res.writeHead(200,{
     'Content-Type':'text/css; charset=utf-8','Cache-Control':'private, no-store','X-Content-Type-Options':'nosniff'}).end(projectStyle+'\n'+inlineStyles)
    if(req.url.includes('/events')){
     const events=ctx.state.sockets
     if(events.size>=8)return retry(res,2)
     events.add(res)
     res.once('close',()=>events.delete(res))
    }
  }else if(!ctx.prior||!(isGet && ['/','/portal.css'].includes(req.url)||req.method==='POST'&&req.url==='/open'))return page(res,403,message)
  if(isGet&&req.url==='/')ctx.state.landing=false
  if(req.method==='POST'&&req.url==='/open'){
    // Bind a one-use gateway ticket to the Access-verified portal session. Keep only a digest.
    const finish=res.end.bind(res)
    res.end=(body,...args)=>{
     if(res.statusCode===200 && typeof body==='string' && sessions.has(ctx.prior)){
      const ticket=body.match(/<input name="ticket" type="hidden" value="([A-Za-z0-9_-]{43})">/)
      if(ticket && handoffs.size<128)handoffs.set(digest('ticket='+ticket[1]),{parent:ctx.prior,end:Math.min(ctx.state.until,Date.now()+60000)})
     }
     return finish(body,...args)
    }
  }
 }else if(!redeem && !ctx.prior)return page(res,403,message)
 let ticketHash,total=0
 if(redeem){
  if(req.headers.origin!=='https://'+portal || req.headersDistinct.origin?.length!==1||req.headers['content-encoding'] || (req.headers['content-length'] && req.headers['content-length']!=='50'))return page(res,403,message)
  ticketHash=createHash('sha256')
  req.on('data',c=>{total+=c.length;if(total>50)req.destroy();else ticketHash.update(c)})
 }
 const send=res.writeHead.bind(res)
 res.writeHead=(code,fields={})=>{
  if(redeem && code===303){
   const id=ticketHash.digest('hex')
   const issued=handoffs.get(id)
   handoffs.delete(id)
   const parent=sessions.get(issued?.parent)
   const reuse=ctx.state?.parent===issued?.parent && ctx.state?.until>Date.now() && fields.location==='/web-index.html'
   if(total!==50||!issued||issued.end<=Date.now()||!parent||parent.until<=Date.now()||(!fields['set-cookie']?.length&&!reuse))return send(403,{'cache-control':'no-store'})
   ctx.parent=issued.parent;ctx.until=parent.until;ctx.peer=parent.peer;ctx.epoch=epochOf(ctx.peer)
  }
  if(fields['set-cookie']){
   const cs=fields['set-cookie']
   if(cs.length!==1||!cs[0].startsWith(prefix[role]))return send(502,{'cache-control':'no-store'})
   try{fields['set-cookie']=[wrap(role,ctx,cs[0])]}catch{return send(403,{'cache-control':'no-store'})}
  }
  return send(code,fields)
 }
 const upstream=team?project.edge:edge
 if(role==='portal'&&req.method==='POST'&&req.url==='/open'){
   // Do not start the 60-second ticket clock until the original runtime is ready.
   return personalOpen({
     req,res,portal,ctx,owner:actor,wake:personalWake,
     current:()=>!stopping&&live(ctx)&&sessions.get(ctx.prior)===ctx.state&&!existsSync(join(registered,'retired')),
     denied:()=>page(res,403,message),retry:()=>retry(res),
     forward:()=>upstream.emit('request',req,res)
   }).catch(()=>{if(!res.headersSent&&!res.destroyed)retry(res);else res.destroy()})
 }
 upstream.emit('request',req,res)
}
const web=http.createServer({headersTimeout:12000,requestTimeout:95000},(req,res)=>{
 try{serve(req,res)}catch{if(res.headersSent)res.destroy();else page(res,503,'暂时无法连接工作台。')}
})
web.on('upgrade',(req,s,head)=>{
 s.on('error',()=>s.destroy())
 const ctx=filter(req,'desk')
 if(!ctx?.prior||ctx.state.sockets.size>=96)return s.destroy()
 ctx.state.sockets.add(s)
 s.once('close',()=>ctx.state.sockets.delete(s))
 edge.emit('upgrade',req,s,head)
})
web.on('clientError',(_,s)=>s.destroy())
await safeListen(web,resolve('private/gbos.sock'))
console.log('GBOS R2 personal and project entry ready, local Qwen and company subscriptions')
let stopping=false
async function stop(){
 if(stopping)return
 stopping=true
 workspace.close()
 provider.close()
 tools.revoke()
 web.close()
 for(const id of sessions.keys())retire(id)
 const timer=setTimeout(()=>process.exit(1),24000)
 try {await personalWake.drain();await tools.close();await accounts.close();await Promise.all([project.gateway.stop(),gateway.stop(),project.tools.close()]);clearTimeout(timer);process.exit(0)}
 catch {process.exit(1)}
}
process.once('SIGTERM',stop)
process.once('SIGINT',stop)
