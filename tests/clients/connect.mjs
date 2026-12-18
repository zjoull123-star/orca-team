import { createRequire } from 'node:module'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { appendFileSync } from 'node:fs'
import https from 'node:https'
import assert from 'node:assert/strict'
const { chromium } = await import(process.env.N4_DEPS+'/node_modules/playwright/index.mjs')
const pack=process.env.N4_PACKAGE
const {startPostgresGateway}=await import(pack+'/program/services/access-gateway/postgres-gateway.mjs')
const { localPersonalRuntime } = await import(pack+'/program/services/runtime-manager/personal-local.mjs')
const { passwordHash } = await import(pack+'/program/services/team-api/account-credentials.mjs')
const { portalServer } = await import(pack+'/web03/edge/portal.mjs')
const { openPool } = await import(pack+'/web03/edge/pool.mjs')
const { Client } = createRequire(pack+'/program/services/team-api/postgres/pool.mjs')('pg')
const root = process.argv[2]
assert.match(root,/^\/tmp\/orca-n4\.[a-zA-Z0-9]{8}$/)
assert.equal(realpathSync(root), root)
assert.equal(statSync(root).uid, process.getuid())
assert.equal(statSync(root).mode & 0o077, 0)
const org = readFileSync(root+'/org','utf8')
const ws = root+'/workspace'
const native = ws+'/state/native'
const app = { database: 'n1', dbPort: 55427, socketDirectory: root, defaultOrg: 'lab' }
const tls = { cert: readFileSync(root+'/cert'), key: readFileSync(root+'/key') }
const db = new Client({ host: root, port: app.dbPort, database: app.database, user:'postgres' })
await db.connect()
const query = async (sql, args) => (await db.query(sql,args)).rows

const credentials={}
const members=['alice']
await query("INSERT INTO team.portal_orgs VALUES($1,'lab')",[org])
for(const name of members) {
  const actor=randomUUID()
  credentials[name]=randomBytes(20).toString('hex')
  await query('INSERT INTO team.org_users(org,actor) VALUES($1,$2)',[org,actor])
  await query('INSERT INTO team.portal_accounts VALUES($1,$2,$3,$4,$5)',[org,actor,name,passwordHash(credentials[name]),name==='admin'])
}
// Mirror the offline volume layout. No registry sibling under root.
const {symlinkSync}=await import('node:fs')
for(const name of ['control','links'])symlinkSync(native+'/'+name,root+'/native-'+name)
const real=localPersonalRuntime({controlSocket:root+'/native-control/controller.sock',links:root+'/native-links'})
const adapter=real
// Use a separate loopback address for the packaged port, preserving the site in use.
const loopback='127.0.0.2'
const gateway=await startPostgresGateway({tls, port:{host:loopback,port:8443}, postgres:{...app,
  workbench:{...adapter, project:adapter, personal:adapter, webRoot:pack+'/program/web'},
  discussions:true,publicExecution:{consume:false,acceptNewRuns:false},
  artifacts:{input:ws+'/in',out:native+'/artifact-out'}}})
const url=new URL(gateway.origin)
const map=openPool(root+'/map-'+randomUUID()+'.sqlite',Array.from({length:5},(_,i)=>'wb-'+String(i).padStart(20,'0')+'.example.invalid'),null)
const front=https.createServer(tls)
front.listen(0,'127.0.0.1')
await once(front,'listening')
const host='lab.example.invalid'
const site='https://'+host
const statuses=[]
const proxy=portalServer({publicHost:host,internal:url.host,map,enable:true,
  requestUpstream:(opts,cb)=>https.request({servername:url.hostname,ca:tls.cert,agent:false,...opts,hostname:loopback,port:url.port},r=>{if(opts.path==='/web-index.html'&&r.statusCode===200)statuses.push(r.headers['x-team-artifact']);cb(r)})})
const testTransports=new Set()
front.on('upgrade',(req,socket,head)=>{
  testTransports.add(socket)
  socket.once('close',()=>testTransports.delete(socket))
  req.headers['x-forwarded-proto']='https'
  proxy.emit('upgrade',req,socket,head)
})
front.on('request',(req,res)=>proxy.emit('request',req,res))
const browser=await chromium.launch({executablePath:process.env.N1_CHROME,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP *.example.invalid 127.0.0.1:'+front.address().port+', MAP * ~NOTFOUND']})
const pages=[]
for(let i=0;i<2;i++) {
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:i?{width:390,height:844}:{width:1440,height:920},isMobile:!!i,hasTouch:!!i,extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.'+(i+1)}})
  await context.route('**/*',route=>(new URL(route.request().url()).origin===site||map.get(new URL(route.request().url()).host))?route.continue():route.abort())
  const p=await context.newPage()
  p.setDefaultTimeout(16000)
  pages.push(p)
}
const [a,b]=pages
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const link=(p,name)=>p.getByRole('link',{name,exact:true})
const fill=(p,k,v)=>p.locator('[name="'+k+'"]').fill(v)
const click=async(p,name)=>button(p,name).click()
const go=async(p,path)=>{const r=await p.goto(new URL(path,site).href);assert.equal(r.status(),200)}

const proof=process.env.N4_PROOF
const material=JSON.parse(readFileSync(proof+'/identity.json'))
const label=['desktop','mobile']
const log=(part,fields)=>{
  appendFileSync(proof+'/connection.jsonl',JSON.stringify({program:material.program,dist:material.dist,part,...fields})+'\n')
  console.log(part)
}
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms))
const sockets=[[],[]]
const frames=[[],[]]
const arrivals=[[],[]]
async function open(p,i) {
  p.on('websocket',ws=>{
    sockets[i].push(ws)
    let count=0
    const pos=frames[i].length
    frames[i].push(0)
    ws.on('framereceived',()=>{frames[i][pos]=++count})
  })
  p.on('response',resp=>{
    if (resp.request().resourceType()!=='document'||resp.status()!==200)return
    const path=new URL(resp.url()).pathname
    if(path.endsWith('/web-index.html')) arrivals[i].push([path,resp.headers()['x-team-release']])
  })
  await go(p,'/')
  await fill(p,'user','alice')
  await fill(p,'password',credentials.alice)
  await click(p,'Sign in')
  await p.waitForURL('**/'+label[i]+'/web-index.html**',{timeout:45000})
  if(!i) await button(p,'Got it').click({timeout:3500}).catch(()=>{})
}
const devices='SELECT count(DISTINCT generation)::int AS writers,count(DISTINCT device)::int AS devices FROM team.devices WHERE bound'
const runtime="SELECT e.container, e.generation, e.runtime FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation) WHERE r.state='ready'"
async function checkPage(i){
  const p=pages[i]
  const target=i?button(p,'Unfold Beacon'):p.getByText('Beacon',{exact:true}).first()
  await target.waitFor()
  const alt=i?button(p,'Unfold Sail'):p.getByText('Sail',{exact:true}).first()
  await alt.waitFor()
  const path='/r2/'+material.release+'/'+label[i]+'/web-index.html'
  assert.equal(new URL(p.url()).pathname,path)
  assert(arrivals[i].some(([u,h])=>u===path && h===material.release))
  const box=await target.boundingBox()
  const size=await p.evaluate(()=>[window.innerWidth,window.innerHeight,document.documentElement.scrollWidth])
  assert(box?.height>0&&box?.width>0&&box.x>=0&&box.x+box.width<=size[0]+1&&box.y>=0&&box.y+box.height<=size[1]+1)
  assert(size[2]<=size[0]+1)
  return {viewport:size.slice(0,2),width:size[2],bothProfiles:true}
}
async function checkPair(){
  const rows=await query(runtime)
  assert.equal(rows.length,1)
  assert.equal(adapter.versionFor(rows[0]),material.orcad)
  assert.deepEqual(await query(devices),[{writers:1,devices:2}])
  assert.equal(new URL(a.url()).origin,new URL(b.url()).origin)
  assert(statuses.includes(material.orcad))
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
}
try {
  console.log('Waiting for local admission',new Date().toISOString())
  await delay(60010)
  await open(a,0)
  await checkPage(0)
  await open(b,1)
  const before=await Promise.all([checkPage(0),checkPage(1)])
  // The UI may render before workbench-worker commits the second pair.
  // Require the two durable bindings and no outstanding pairing offers before disruption.
  const since=performance.now(),transitions=[]
  while(true) {
    const [{writers,devices:bound}]=await query(devices)
    const [{n:pending}]=await query('SELECT count(*)::int n FROM team.workbench_offers')
    const point=[writers,bound,pending]
    if (String(transitions.at(-1))!==String(point)){
      transitions.push(point)
      log('pairState',{writers,bound,pending,ms:Math.round(performance.now()-since)})
    }
    assert(writers<=1 && bound<=2 && pending<=2)
    if(writers===1 && bound===2 && pending===0) break
    assert(performance.now()-since<=5000,'both devices must settle before disconnect')
    await delay(100)
  }
  const identity=await checkPair()
  log('attached',{before,release:material.release,orcad:material.orcad,devices:2,writers:1,identity})
  // Disconnect only the two loopback test browsers, without navigating or re-submitting.
  const live=sockets.map(list=>list.filter(socket=>!socket.isClosed()))
  assert(live.every(list=>list.length>=1))
  const counts=sockets.map(list=>list.length)
  assert(counts.every(n=>n>=1))
  const initial=await Promise.all(pages.map(p=>p.evaluate(()=>performance.timeOrigin)))
  const last=arrivals.map(records=>records.length)
  assert(testTransports.size>=2)
  for(const transport of [...testTransports]) transport.destroy()
  const end=Date.now()+20000
  const restored=(list,i)=>live[i].every(ws=>ws.isClosed())&&list.some((ws,j)=>j>=counts[i]&&frames[i][j]>=2&&!ws.isClosed())
  while(Date.now()<end && !sockets.every(restored))await delay(150)
  log('transport',{counts,after:sockets.map(list=>list.length),inbound:frames})
  assert(sockets.every(restored))
  await delay(1600)
  assert(sockets.every(restored))
  const after=await Promise.all([checkPage(0),checkPage(1)])
  // Desktop reconnects in the same document. The Expo adapter explicitly
  // remounts bundlePath once after status.get succeeds on a disconnect.
  const current=await Promise.all(pages.map(p=>p.evaluate(()=>performance.timeOrigin)))
  const navigations=arrivals.map((r,i)=>r.slice(last[i]))
  const loads=navigations.map(rows=>rows.length)
  const sameDocument=current.map((v,i)=>v===initial[i])
  log('recoveryMode',{loads,sameDocument,sameTabs:pages.every(p=>p.context().pages().length===1)})
  assert.deepEqual(sameDocument,[true,false])
  assert.deepEqual(navigations,[[],[['/r2/'+material.release+'/mobile/web-index.html',material.release]]])
  assert(pages.every(p=>p.context().pages().length===1 && p.context().pages()[0]===p))
  assert.deepEqual(after,before)
  assert.equal(await checkPair(),identity)
  log('reconnected',{before,after,sameDocument,identity,devices:2,writers:1,received:frames})
  await Promise.all(pages.map(p=>p.reload()))
  const refreshed=await Promise.all([checkPage(0),checkPage(1)])
  assert.deepEqual(arrivals.map((r,i)=>r.length-last[i]),[1,2])
  assert.deepEqual(refreshed,before)
  assert.equal(await checkPair(),identity)
  log('refreshed',{refreshed,identity,sameRuntime:true,devices:2,writers:1})
  for (const [i,p] of pages.entries()){
    await p.screenshot({path:proof+'/'+label[i]+'.png',animations:'disabled'})
  }
} catch(e){
  log('failed',{type:e.name,code:e.code,location:e.stack?.split('\n').filter(r=>r.includes('connect.mjs:')).map(s=>s.split('connect.mjs:')[1]?.slice(0,12)),counts:sockets.map(s=>s.length),frames})
  process.exitCode=1
} finally {
  try { await (await import('../n4/close.mjs')).default({query,assert,delay}) }
  finally {
    await browser.close()
    front.close()
    map.close()
    await gateway.stop()
    await db.end()
  }
}
