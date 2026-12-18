import { createRequire } from 'node:module'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import https from 'node:https'
import assert from 'node:assert/strict'
import { chromium } from '../.lab/node_modules/playwright/index.mjs'
import { startPostgresGateway } from '../.lab/p1/built/release/candidate/program/services/access-gateway/postgres-gateway.mjs'
import { localPersonalRuntime } from '../.lab/p1/built/release/candidate/program/services/runtime-manager/personal-local.mjs'
import { passwordHash } from '../.lab/p1/built/release/candidate/program/services/team-api/account-credentials.mjs'
import { portalServer } from '../.lab/web03/edge/portal.mjs'
import { openPool } from '../.lab/web03/edge/pool.mjs'
const { Client } = createRequire(new URL('../.lab/p1/built/release/candidate/program/services/team-api/postgres/pool.mjs',import.meta.url))('pg')
const root = process.argv[2]
assert.match(root,/^\/tmp\/orca-n1\.[a-zA-Z0-9]{8}$/)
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
const admission=execFileSync('python3',['-B','.lab/p1/built/release/candidate/program/scripts/register_source.py',ws+'/state/project-repositories',org,pin],{encoding:'utf8'})
await db.query(admission)
const real=localPersonalRuntime({controlSocket:native+'/control/controller.sock',links:native+'/links'})
// The only test double is the reply boundary. The real controller must finish first.
const dropped={count:0, attempts:[]}
const adapter={...real,manager:async(action,row,options)=>{
  const text=options?.text
  const observed=action==='text' && text?.op==='stage' && row.generation===dropped.generation
  const reply=await real.manager(action,row,options)
  if(observed) {
    dropped.attempts.push({verify:!!text.verify,status:reply.status})
    if(!dropped.count && text.id===dropped.id && !text.verify && reply.status===200 && reply.digest===dropped.digest) {
      dropped.count++
      throw Error('Lab discarded one completed staging acknowledgement')
    }
  }
  return reply
}}
const gateway=await startPostgresGateway({tls, port:0, postgres:{...app,
  workbench:{...adapter, project:adapter, personal:adapter, webRoot:resolve('.lab/p1/built/release/candidate/program/web')},
  discussions:true,publicExecution:{consume:false,acceptNewRuns:false},
  artifacts:{input:ws+'/in',out:native+'/artifact-out'}}})
const url=new URL(gateway.origin)
const map=openPool(root+'/map-'+randomUUID()+'.sqlite',Array.from({length:5},(_,i)=>'wb-'+String(i).padStart(20,'0')+'.example.invalid'),null)
const front=https.createServer(tls)
front.listen(0,'127.0.0.1')
await once(front,'listening')
const host='127.0.0.1:'+front.address().port
const site='https://'+host
const proxy=portalServer({publicHost:host,internal:url.host,map,enable:true,
  requestUpstream:(opts,cb)=>https.request({hostname:'127.0.0.1',port:url.port,servername:url.hostname,ca:tls.cert,agent:false,...opts},cb)})
front.on('request',(req,res)=>proxy.emit('request',req,res))
const browser=await chromium.launch({executablePath:process.env.N1_CHROME,args:['--no-proxy-server','--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']})
const pages=[]
for(let i=0;i<members.length;i++) {
  const context=await browser.newContext({ignoreHTTPSErrors:true,extraHTTPHeaders:{'x-forwarded-proto':'https','cf-connecting-ip':'192.0.2.'+(i+1)}})
  await context.route('**/*',route=>new URL(route.request().url()).origin===site?route.continue():route.abort())
  const p=await context.newPage()
  p.setDefaultTimeout(7000)
  p.on('response', r=>{if(r.status()>=400 && !r.url().endsWith('favicon.ico'))console.log('http',members[i],r.request().method(),r.status(),new URL(r.url()).pathname.split('/').pop().replace(/[0-9a-f-]{36}/,'id'))})
  pages.push(p)
}
const [admin,a,b,c]=pages
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const link=(p,name)=>p.getByRole('link',{name,exact:true})
const fill=(p,k,v)=>p.locator('[name="'+k+'"]').fill(v)
const click=async(p,name)=>button(p,name).click()
const go=async(p,path)=>{const r=await p.goto(new URL(path,site).href);assert.equal(r.status(),200)}
const post=async(p,path,form={})=>(await p.request.post(site+path,{headers:{Origin:site,'content-type':'application/x-www-form-urlencoded'}, data:new URLSearchParams(form).toString(),maxRedirects:0})).status()
const get=async(p,path)=>(await p.request.get(site+path,{maxRedirects:0})).status()
const current=p=>new URL(p.url()).pathname
const delay=ms=>new Promise(r=>setTimeout(r,ms))
const result=(part,data)=>console.log('PASS',part,JSON.stringify(data))
const x={dropped,root,org,ws,native,db,query,pin,credentials,members,pages,admin,a,b,c,button,link,fill,click,go,post,get,current,delay,result,site,assert,adapter}
console.log('ready',new Date().toISOString())
// Original admission.mjs rejects logins during its initial 60 s window.
try {
  await delay(60010)
  const [fresh]=await query("SELECT current_setting('server_version_num') AS pg,(SELECT count(*)::int FROM team.artifact_versions) AS versions,(SELECT count(*)::int FROM team.text_drafts) AS drafts")
  assert.deepEqual(fresh,{pg:'170012',versions:0,drafts:0})
  result('fresh',fresh)
  for (const name of ['open','discuss','ready','drafts','copy','relay','links','transfer','finish']) {
    console.log('step',name)
    await (await import('./'+name+'.mjs')).default(x)
  }
  assert.equal(dropped.count,1)
} finally {
  try { await (await import('./close.mjs')).default(x) }
  finally {
    await browser.close()
    front.close()
    map.close()
    await gateway.stop()
    await db.end()
  }
}
