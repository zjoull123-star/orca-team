import { createRequire } from 'node:module'
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { resolve } from 'node:path'
import https from 'node:https'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { modelServer } from './models.mjs'
const pack=process.env.N4_PACKAGE
const prg=pack+'/program'
const dependencies=process.env.N4_DEPS
const evidence=process.env.N4_PROOF
const { chromium } = await import(dependencies+'/node_modules/playwright/index.mjs')
const { startPostgresGateway } = await import(prg+'/services/access-gateway/postgres-gateway.mjs')
const { localPersonalRuntime } = await import(prg+'/services/runtime-manager/personal-local.mjs')
const { passwordHash } = await import(prg+'/services/team-api/account-credentials.mjs')
const { portalServer } = await import(pack+'/web03/edge/portal.mjs')
const { openPool } = await import(pack+'/web03/edge/pool.mjs')
const { Client } = createRequire(prg+'/services/team-api/postgres/pool.mjs')('pg')
const freeze=JSON.parse(readFileSync(pack+'/../manifest.json'))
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
const admission=execFileSync('python3',['-B',prg+'/scripts/register_source.py',ws+'/state/project-repositories',org,pin],{encoding:'utf8'})
await db.query(admission)
const real=localPersonalRuntime({controlSocket:native+'/control/controller.sock',links:native+'/links'})
const model=await modelServer(root)
const bridge=process.env.N4_GIT_TEST==='1'?await (await import('./git-receipt.mjs')).default(root):null
const dropped={count:0}
const adapter={...real,manager:async(action,row,options)=>{
  const text=options?.text
  const reply=await real.manager(action,row,options)
  if(action==='text' && text?.op==='save' && dropped.id===text.id && reply.status===200) {
    dropped.count++
    if(dropped.count===1) throw Error('Only the synthetic save acknowledgement was dropped')
  }
  return reply
}}
const gateway=await startPostgresGateway({tls, port:0, postgres:{...app,
  workbench:{...adapter, project:adapter, personal:adapter, webRoot:prg+'/web'},
  accountRecovery:true,projectGit:bridge?.socket??root+'/project-git/git.sock',memberQwen:model.socket,
  discussions:true,publicExecution:{consume:false,acceptNewRuns:true,realProvider:true,localQwen:true},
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
  p.setDefaultTimeout(8500)
  p.setDefaultNavigationTimeout(45000)
  p.on('response', r=>{if(r.status()>=400 && !r.url().endsWith('favicon.ico'))console.log('http',members[i],r.request().method(),r.status(),new URL(r.url()).pathname.split('/').pop().replace(/[0-9a-f-]{36}/,'id'))})
  pages.push(p)
}
const [admin,a,b,c]=pages
const button=(p,name)=>p.getByRole('button',{name,exact:true})
const link=(p,name)=>p.getByRole('link',{name,exact:true})
const fill=(p,k,v)=>p.locator('[name="'+k+'"]').fill(v)
const click=async(p,name)=>button(p,name).click({timeout:name==='Suggest changes'?45000:9000})
const go=async(p,path)=>{const r=await p.goto(new URL(path,site).href);assert.equal(r.status(),200)}
const post=async(p,path,form={})=>(await p.request.post(site+path,{headers:{Origin:site,'content-type':'application/x-www-form-urlencoded'}, data:new URLSearchParams(form).toString(),maxRedirects:0})).status()
const get=async(p,path)=>(await p.request.get(site+path,{maxRedirects:0})).status()
const current=p=>new URL(p.url()).pathname
const delay=ms=>new Promise(r=>setTimeout(r,ms))
const record=(part,data,status='pass')=>{
  const line=JSON.stringify({program:freeze.program,edge:freeze.edge,part,status,...data})
  appendFileSync(evidence+'/events.jsonl',line+'\n',{mode:0o600})
  console.log(status,part,JSON.stringify(data))
}
const result=(part,data)=>record(part,data)
const snap=async(p,name)=>p.screenshot({path:evidence+'/'+name+'.png',fullPage:true,animations:'disabled'})
const sha=t=>createHash('sha256').update(t).digest('hex')
const until=async(fn,cap=12000)=>{
  const end=performance.now()+cap
  do { if(await fn()) return; await delay(120) } while(performance.now() < end)
  throw Error('Expected transition not observed')
}
const fields=async(p,name)=>button(p,name).evaluate(b=>Object.fromEntries(new FormData(b.form,b)))
const logFailure=(part,e)=>{
  const frame=e.stack?.split('\n').filter(line=>line.trim().startsWith('at ') && line.includes('/n4/')).slice(0,3).map(s=>s.split('/n4/').at(-1).slice(0,65))
  const d={type:e.name,code:e.code,frame}
  if(typeof e.actual==='number') d.actual=e.actual
  if(typeof e.expected==='number') d.expected=e.expected
  if(typeof e.actual==='string' && /^[a-z_]{1,25}$/.test(e.actual))d.state=e.actual
  if(typeof e.expected==='string' && /^[a-z_]{1,25}$/.test(e.expected))d.expected=e.expected
  if(e.message?.includes('strict mode violation'))d.explanation='ambiguous form selection'
  if(e.message?.includes('locator.')) d.action=e.message.split(':')[0].slice(0,50)
  record(part,d,'failed')
}
const x={pack,prg,bridge,model,freeze,evidence,sha,snap,until,fields,dropped,root,org,ws,native,db,query,pin,credentials,members,pages,admin,a,b,c,button,link,fill,click,go,post,get,current,delay,result,site,assert,adapter}
console.log('ready',new Date().toISOString())
// Original admission.mjs rejects logins during its initial 60 s window.
try {
  await delay(60010)
  const [fresh]=await query("SELECT current_setting('server_version_num') AS pg,(SELECT count(*)::int FROM team.artifact_versions) AS versions,(SELECT count(*)::int FROM team.text_drafts) AS drafts")
  assert.deepEqual(fresh,{pg:'170012',versions:0,drafts:0})
  result('fresh',fresh)
  const scope=process.env.N4_SCOPE?.split(',').filter(Boolean)??[]
  const steps=['open','ready','mounts',...(scope.length?scope:['draft','public','code','revoke','returning'])]
  if(bridge)assert.deepEqual(scope,['code'])
  for (const name of steps) {
    console.log('step',name)
    try {
      await (await import('./'+name+'.mjs')).default(x)
    } catch(e) {
      logFailure(name,e)
      process.exitCode=1
      if(['open','ready','mounts'].includes(name)) break
    }
  }
} finally {
  model.release()
  try {
    await x.consumer?.stop()
    await x.publicPool?.end()
    await (await import('./close.mjs')).default(x)
    assert.equal(model.denied,0)
    result('requests',{forwarded:model.forwarded,controlled:model.controlled})
  } finally {
    await browser.close()
    front.close()
    map.close()
    await gateway.stop()
    await db.end()
    bridge?.close()
    model.close()
  }
}
