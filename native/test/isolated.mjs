import { createRequire } from 'node:module'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import https from 'node:https'
import assert from 'node:assert/strict'
import { chromium } from '../../.lab/node_modules/playwright/index.mjs'
import { startPostgresGateway } from '../lab/program/services/access-gateway/postgres-gateway.mjs'
import { localPersonalRuntime } from '../lab/program/services/runtime-manager/personal-local.mjs'
import { passwordHash } from '../lab/program/services/team-api/account-credentials.mjs'
import { portalServer } from '../lab/web03/edge/portal.mjs'
import { openPool } from '../lab/web03/edge/pool.mjs'
const { Client } = createRequire(new URL('../lab/program/services/team-api/postgres/pool.mjs',import.meta.url))('pg')
const root = process.argv[2]
assert.match(root,/^\/tmp\/orca-n3\.[a-zA-Z0-9]{8}$/)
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
const pin='75a1cf9b7277312d9763dd5209579d492603bfe0'
const credentials={}
const members=['admin','alice','bravo','charlie']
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
const gateway=await startPostgresGateway({tls, port:8443, postgres:{...app,
  workbench:{...adapter, project:adapter, personal:adapter, webRoot:resolve('lab/program/web')},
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
  requestUpstream:(opts,cb)=>https.request({hostname:'127.0.0.2',port:url.port,servername:url.hostname,ca:tls.cert,agent:false,...opts},r=>{if(opts.path==='/web-index.html')statuses.push(r.statusCode);cb(r)})})
front.on('upgrade',(req,socket,head)=>{req.headers['x-forwarded-proto']='https';proxy.emit('upgrade',req,socket,head)})
const bridge=await (await import('./workbench.mjs')).mock(native,root)
front.on('request',(req,res)=> req.url==='/team/turn'?bridge.handle(req,res):proxy.emit('request',req,res))
const browser=await chromium.launch({executablePath:process.env.N1_CHROME,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP *.example.invalid 127.0.0.1:'+front.address().port+', MAP * ~NOTFOUND']})
const pages=[]
for(let i=0;i<2;i++) {
  const context=await browser.newContext({ignoreHTTPSErrors:true,viewport:i?{width:390,height:844}:{width:1440,height:920},isMobile:!!i,hasTouch:!!i,extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.'+(i+1)}})
  await context.route('**/*',route=>(new URL(route.request().url()).origin===site||map.get(new URL(route.request().url()).host))?route.continue():route.abort())
  const p=await context.newPage()
  p.setDefaultTimeout(7000)
  p.on('response', r=>{if(r.status()>=400 && !r.url().endsWith('favicon.ico'))console.log('http',i?'mobile':'desktop',r.request().method(),r.status(),new URL(r.url()).pathname.split('/').pop().replace(/[0-9a-f-]{36}/,'id'))})
  p.on('pageerror',e=>console.log('error',i,e.message.slice(0,150)))
  p.on('console',m=>{if(m.text().startsWith('TEAM ')&&!x.seen?.has(m.text())&&x.seen.add(m.text())) console.log(i,m.text().replace(/#pairing=.+/,'').slice(0,148))})
  pages.push(p)
}
const [a,b]=pages
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const link=(p,name)=>p.getByRole('link',{name,exact:true})
const fill=(p,k,v)=>p.locator('[name="'+k+'"]').fill(v)
const click=async(p,name)=>button(p,name).click()
const go=async(p,path)=>{const r=await p.goto(new URL(path,site).href);assert.equal(r.status(),200)}
const post=async(p,path,form={})=>(await p.request.post(site+path,{headers:{Origin:site,'content-type':'application/x-www-form-urlencoded'}, data:new URLSearchParams(form).toString(),maxRedirects:0})).status()
const get=async(p,path)=>(await p.request.get(site+path,{maxRedirects:0})).status()
const current=p=>new URL(p.url()).pathname
const delay=ms=>new Promise(r=>setTimeout(r,ms))
const {appendFileSync}=await import('node:fs')
const result=(part,data)=>{
 console.log('PASS',part,JSON.stringify(data))
 appendFileSync('evidence/verified.ndjson',JSON.stringify({part,data})+'\n')
}
const x={bridge,statuses,seen:new Set(),probe:(await import('./read.mjs')).prepare,root,db,query,a,b,button,link,fill,click,go,delay,result,site,assert,adapter,browser,map}
async function login(p) {
 await go(p,'/')
 await fill(p,'user','alice')
 await fill(p,'password',credentials.alice)
 await click(p,'Sign in')
}
x.login=login
try{
 console.log('waiting for admission window',root)
 await delay(60010)
 await login(a)
 console.log('login initiated')
 const script=process.env.N3_SCENARIO==='dev'?'./dev.mjs':'./revision.mjs'
 await (await import(script)).default(x)
} finally {
  await bridge.close()
  try { await (await import('./close.mjs')).default(x) }
  finally {
    await browser.close()
    front.close()
    map.close()
    await gateway.stop()
    await db.end()
  }
}
