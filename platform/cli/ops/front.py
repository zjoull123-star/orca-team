from pathlib import Path
p=Path(__file__).resolve().parents[1]
f=p/'src/gbos.mjs'
s=f.read_text()
def replace(a,b,n=1):
    global s
    assert s.count(a)==n,(a,s.count(a))
    s=s.replace(a,b)
def section(a,b,c):
    global s
    x=s.index(a);y=s.index(b,x+len(a))
    s=s[:x]+c+s[y:]
replace("const {startProject,projectRoute}=await import(pathToFileURL(join(projectRoot,'project.mjs')))","import {startProject,projectRoute} from './project.mjs'\nimport {cookie as projectCookie} from '../team/program/services/access-gateway/portal-request.mjs'")
replace("const identify=await access(read('conf/gbos-aud'),settings.owner)","""const roster=JSON.parse(read(new URL('../state/roster.json',import.meta.url)))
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
}""")
replace("const project=await startProject({org,actor,user:settings.team,tls,portal,agent,listen:safeListen})","""assert.ok(roster.members.some(m=>m.actor===actor&&m.identity===settings.owner&&m.name===settings.team))
assert.ok(roster.seats.every(s=>s.actor===actor))
const project=await startProject({org,actor,user:settings.team,tls,portal,agent,roster,listen:safeListen})""")
section("let sessionEpoch=0,signingOut=false","const prefix=", """const epochs=new Map(),signingOut=new Set()
const epochOf=peer=>epochs.get(peer)??0
const live=ctx=>!signingOut.has(ctx.peer)&&ctx.epoch===epochOf(ctx.peer)
const tools=createPanel({
 origin:'https://'+portal,service:project.tools,
 current:ctx=>live(ctx)&&sessions.get(ctx.prior)===ctx.state&&ctx.state?.until>Date.now()&&ctx.state.peer===ctx.peer,
 logout:(res,ctx)=>retireAll(res,ctx,true),file:join(import.meta.dirname,'../state/team.sqlite')
})
""")
replace("!signingOut && ctx.epoch===sessionEpoch &&","live(ctx) &&")
replace("const epoch=sessionEpoch","const epoch=epochOf(auth.peer)")
replace("if(signingOut||ctx.epoch!==sessionEpoch)return retry(res,2)","if(!live(ctx))return retry(res,2)\n const location=team?(req.url==='/tools'?'/cli':project.board):'/'")
replace("if(team&&ctx.prior)return res.writeHead(303,{location:project.board,","if(team&&ctx.prior)return res.writeHead(303,{location,")
replace("user:settings.team,password:team?project.bridge:bridge","user:team?ctx.member.name:settings.team,password:team?project.bridges.get(ctx.member.actor):bridge")
replace("location:team?project.board:'/', 'set-cookie'","location,'set-cookie'")
replace("!sessions.has(ctx.prior)||ctx.epoch!==sessionEpoch||signingOut","!sessions.has(ctx.prior)||!live(ctx)")
replace("signingOut=true;sessionEpoch++;personalCLI.revoke()","signingOut.add(ctx.peer);epochs.set(ctx.peer,ctx.epoch+1);tools.revoke(ctx.peer)")
replace("   for(const id of sessions.keys())retire(id)","   for(const [id,row] of sessions)if(row.peer===ctx.peer)retire(id)")
replace("}finally{signingOut=false}","}finally{signingOut.delete(ctx.peer)}")
replace(" const team=userPortal && (req.url==='/team'||"," const cli=req.url==='/cli'||req.url.startsWith('/cli/')\n const team=userPortal && (cli||req.url==='/tools'||req.url==='/team'||")
section(" if(req.url==='/cli'||req.url.startsWith('/cli/')){"," if(userPortal){",""" if(cli){
  if(!userPortal||role!=='project')return page(res,403,message)
  if(!ctx.prior){
   if(isGet&&['/cli','/cli/'].includes(req.url))return page(res,200,welcome)
   return page(res,403,message)
  }
  ctx.token=projectCookie(req)
  ctx.actor=ctx.member.actor
  ctx.until=Math.min(ctx.until,ctx.state.until)
  if(!ctx.token)return page(res,403,message)
  return tools.handle(req,res,ctx).catch(()=>{if(!res.headersSent)retry(res);else res.destroy()})
 }
""")
replace("  if(req.method==='POST'&&req.url==='/logout'){","""  if(!team&&ctx.member.actor!==actor&&!(isGet&&['/','/connect'].includes(req.url)))
   return page(res,403,message)
  if(req.method==='POST'&&req.url==='/logout'){""")
replace("(req.url==='/connect'||req.url==='/team')){","(req.url==='/connect'||req.url==='/team'||req.url==='/tools')){")
replace("ctx.peer=parent.peer","ctx.peer=parent.peer;ctx.epoch=epochOf(ctx.peer)")
replace("personalCLI.revoke()","tools.revoke()")
replace("project.gateway.stop(),gateway.stop()","project.gateway.stop(),gateway.stop(),project.tools.close()")
replace("single member, local Qwen + personal CLI","local Qwen and project tool pool")
replace("Existing single-member site. Member changes are also denied by the route policy.","Roster changes require separate enrollment on this site.")
f.write_text(s)
