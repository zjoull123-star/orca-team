"""Compose the isolated test with unmodified production request handling. No site database/config or vendor access."""
from pathlib import Path
test=Path(__file__).resolve().parent
base=test.parents[1]
site=(base/'src/gbos.mjs').read_text()
testsrc=(test/'isolated.mjs').read_text()
mock=(test/'workbench.mjs').read_text()
def part(src,a,b):return src[src.index(a):src.index(b,src.index(a)+1)]
body=part(site,'const sessions=new Map()', 'await safeListen(web,resolve(')
body=body.replace("org:'tryout'","org:'lab'").replace("const host=key+'.team.test'","const host=map.get(desk)+'.team.test'")
body=body.replace("new URL('../stage/dist/catalog.json',import.meta.url)","'../stage/dist/catalog.json'").replace("read('support/server/orcad/.version')","read('lab/program/orca/orcad/.version')")
body=body.replace(part(body,"const parent=read(new URL('../state/parent'","const workspace="),"const parent=previous\n")
assert body.count('workspaceTools({file:')==1
body=body.replace('workspaceTools({file:', 'workspaceTools({discover:async(_,engine)=>engine==="agy"?publicAgyModels(read("test/agy-models.tsv")):JSON.parse(read("test/cloud-models.json"))[engine],file:')
body=body.replace("org,roster:roster.members,owner:actor","org,roster,owner:actor,directory:root+'/profiles',installed,checkLimits:async t=>{assert(t.limitsOnly && !t.messages.length);return sampleUsage(t.engine)}")
worker=(base/'src/account-directory.mjs').read_text().replace("from './dispatch.mjs'","from '../../src/dispatch.mjs'").replace("const base=resolve(import.meta.dirname,'..')","const base=resolve(import.meta.dirname,'../..')").replace("cwd:root,env,execArgv:[]","cwd:root,env,execArgv:[],execPath:join(base,'native/test/offline-worker')")
(test/'offline-directory.mjs').write_text(worker)
body=body.replace(part(body,"const registered=resolve(","const prefix="),"const registered=root+'/simulated-registry'\n")
support=r"""
import {personalOpen} from '../../src/personal-wake.mjs'
// The lab provisions an empty fixture on its first open. No installed sleeping
// workbench is attached. Keep the site's real /open checks and forwarder.
const stopping=false,personalWake={ready:async()=>{}}
import {join} from 'node:path'
import {isIP} from 'node:net'
import http from 'node:http'
import {createHash} from 'node:crypto'
import {createServer} from 'node:net'
import {readdirSync,existsSync,mkdirSync,copyFileSync,writeFileSync} from 'node:fs'
import {accountDirectory} from './offline-directory.mjs'
import {accountRoutes} from '../../src/account-routes.mjs'
const installed=root+'/fake-cli'
for(const d of ['.local/bin','.npm-global/bin'])mkdirSync(installed+'/'+d,{recursive:true,mode:0o700})
for(const f of ['.local/bin/claude','.local/bin/agy','.npm-global/bin/codex'])copyFileSync('test/provider-standin',installed+'/'+f)
import {listenPrivate} from '../lab/web03/edge/portal.mjs'
import {createPanel} from '../../src/panel.mjs'
import {teamService} from '../../src/team.mjs'
import {targets} from '../../src/cli.mjs'
import {workspaceTools} from '../../src/workspace.mjs'
const sampleUsage=engine=>{
 const at=Date.now(), period=(usedPercent,windowMinutes)=>({usedPercent,windowMinutes,resetsAt:at+windowMinutes*26000})
 const provider=engine==='agy'?'antigravity':engine
 const buckets=engine!=='agy'?[]:['Gemini Models','Claude and GPT models'].flatMap((group,i)=>[
  {...period(54+i*7,10080),name:group+' · Weekly',group},
  {...period(26+i*4,300),name:group+' · Five Hour',group}])
 return {provider,session:engine==='codex'?null:period(24,300),weekly:engine==='agy'?buckets[2]:period(engine==='codex'?82:38,10080),monthly:null,buckets,
    planType:engine==='codex'?'pro':engine==='claude'?'max':null,status:'ok',updatedAt:at}
}
import {publicAgyModels} from '../../src/agy-discovery.mjs'
import {admitsRelease} from '../../stage/edge/local.mjs'
import {projectText} from '../../team/program/services/access-gateway/project-text.mjs'
import {cookie as projectCookie} from '../../team/program/services/access-gateway/portal-request.mjs'
import {allowed} from '../../team/web03/edge/routes.mjs'
const read=p=>readFileSync(p,'utf8').trim()
const digest=s=>createHash('sha256').update(s).digest('hex')
const edge=proxy,portal=host,settings={team:'alice'},previous=ws
const desk='wb-00000000000000000001.example.invalid'
const requestUpstream=(opt,cb)=>https.request({hostname:'127.0.0.2',port:url.port,servername:url.hostname,ca:tls.cert,agent:false,...opt},cb)
const projectId=randomUUID(),generation=randomUUID(),board='/projects/lab/'+projectId
await query("INSERT INTO team.spaces(org,id,kind) VALUES ($1,$2,'project')",[org,projectId])
await query("INSERT INTO team.portal_projects(org,id,title) VALUES ($1,$2,'GBOS 协作样例')",[org,projectId])
const roster=await query('SELECT actor,name FROM team.portal_accounts WHERE NOT admin')
for(const who of roster)await query('INSERT INTO team.memberships(org,space,actor,role,portal_lead) VALUES($1,$2,$3,$4,$5)',
  [org,projectId,who.actor,who.name==='charlie'?'reader':'writer',who.name==='alice'])
const actor=roster.find(m=>m.name==='alice').actor
for(const m of roster)m.identity=digest(m.actor)
settings.owner=digest(actor)
const bridges=new Map(roster.map(m=>[m.actor,credentials[m.name]]))
const bridge=credentials.alice
const authSock=root+'/access.sock'
process.umask(0o177)
await listenPrivate(edge,authSock)
process.umask(0o077)
const welcome=read('../src/gbos.html')
const projectStyle=read('../team/program/services/access-gateway/portal.css')
const inlineStyles=read('../src/work.css')
const identify=req=>{
 const member=roster.find(m=>m.name===(req.headers['x-test-member']||'alice'))
 return member&&{member,peer:digest(member.actor),until:Date.now()+3600000}
}
const sent=[]
const projectService=await teamService({postgres:app,org,slug:'lab',project:projectId,localSocket:root+'/never',roster,
 policy:{mode:'project-text',org,project:projectId,engines:['qwen','claude','codex','agy']},
 invoke:async({engine,messages,subscription,model,effort},admit)=>{
  assert.ok(subscription.signed)
  assert.ok(subscription.hostDefault?subscription.home===installed:subscription.home.startsWith(root+'/profiles/'))
  assert.ok(!subscription.config||subscription.config.startsWith(subscription.home+'/'))
  if(!await admit())return {reason:'revoked'}
  sent.push({engine,model:model??targets[engine],effort,messages,system:subscription.hostDefault,selected:subscription.profile,managed:!!subscription.config})
  console.log('isolated reply',engine,messages.length)
  return {kind:'answer',model:model??targets[engine],effort,text:'Test reply · '+engine+' · '+messages.at(-1).content}
 }})
// The project draft mount alone is substituted. Team eligibility and queue run against real PG above.
const path=board+'/workbench/'+generation
const projectRoute=(method,url)=>allowed(method,url)
const project={authSock,board,bridges,tools:projectService,edge:{emit(type,req,res){
 if(req.url!==path)return edge.emit(type,req,res)
 const ctx={token:projectCookie(req),actor:roster.find(m=>m.name==='bravo').actor}
 const service={run:async(token,slug,id,op,fn)=>{
   await projectService.member(ctx)
   return fn({query:async q=>({rows:q.includes('text_target')?[{generation}]:[]})},
     {role:'writer',generation,title:'GBOS 协作样例'},{org,actor:ctx.actor,name:'bravo',slug:'lab',admin:false})
 }}
 projectText(req,res,ctx.token,site,service,async()=>({status:200,entries:[]}),
   (r,s,h)=>r.writeHead(s,{'content-type':'text/html; charset=utf-8'}).end(h),null,null,projectId)
   .catch(e=>{console.log('view',e.message);res.writeHead(403).end()})
}}}
"""
support=support.replace("const projectRoute=(method,url)=>allowed(method,url)",part((base/'src/project.mjs').read_text(),"function projectRoute(","export async function startProject"))
support+=part(site,"const memberWelcome=","const projectStyle=")
tail=part(mock," const local=createServer"," return {\n  sent,").replace("bridge.server","workspace.server")
tail+=r"""
const harness={sent,approve:name=>writeFileSync(root+'/approve-synthetic',name,{flag:'wx'}),start:()=>listener??=start(),path,projectId,roster,
 close:async()=>{workspace.close();if(local.listening)local.close();await tools.close();await accounts.close();await projectService.close();edge.close()}}
front.on('upgrade',(req,socket,head)=>{
 for(const [key,value] of [['x-forwarded-proto','https'],['cf-connecting-ip','192.0.2.1']]){
   if(!req.headers[key]){req.headers[key]=value;req.rawHeaders.push(key,value)}
 }
 web.emit('upgrade',req,socket,head)
})
front.on('request',(req,res)=>{
 if(req.url==='/team/turn')res.once('finish',()=>console.log('intent',res.statusCode))
 web.emit('request',req,res)
})
"""
src=testsrc.replace(part(testsrc,"front.on('upgrade'","const browser="),support+body+tail)
src=src.replace("const x={bridge,","const x={bridge:harness,").replace('await bridge.close()','await harness.close()')
src=src.replace(part(src," await fill(p,'user'","}\nx.login"),""" await p.locator('form[action="/connect"] button').click()
""")
src=src.replace("'./revision.mjs'","'./company-flow.mjs'").replace('evidence/verified.ndjson','evidence/final.ndjson')
src=src.replace("'./company-flow.mjs'", "(process.env.N3_SCENARIO==='bot-model'?'./bot-model-flow.mjs':'./company-flow.mjs')").replace(
    "browser.newContext({ignoreHTTPSErrors:true,",
    "browser.newContext({...(process.env.N3_SCENARIO==='bot-model'?{locale:i?'zh-CN':'en-US'}:{}),ignoreHTTPSErrors:true,")
(test/'serve.mjs').write_text(src.replace('const current=p=>','const activePath=p=>'))
