// Offline: the company credential proxy injects the selected account's token,
// refuses unlisted paths, refreshes once on 401 and never returns credentials.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {once} from 'node:events'
import {providerProxy,readCredential,credentialFile,routes} from '../src/provider-proxy.mjs'

async function vendor(handler){
 const server=http.createServer(handler)
 server.listen(0,'127.0.0.1');await once(server,'listening')
 return {server,origin:'http://127.0.0.1:'+server.address().port}
}
async function serve(options){
 const p=providerProxy(options)
 p.server.listen(0,'127.0.0.1');await once(p.server,'listening')
 return {p,base:'http://127.0.0.1:'+p.server.address().port}
}
const claudeFile=token=>JSON.stringify({claudeAiOauth:{accessToken:token,refreshToken:'host-only',expiresAt:Date.now()+3600e3}})
const accounts={async route(){return {signed:true,hostDefault:true,home:'/fixture',profile:'p'}}}

test('injects the company token and strips the placeholder',async()=>{
 let seen
 const v=await vendor((req,res)=>{seen=req.headers;res.writeHead(200,{'set-cookie':'a=b'}).end('ok')})
 const {p,base}=await serve({accounts,actor:'a',origins:{claude:v.origin},read:()=>claudeFile('company-access'),refresh:async()=>{}})
 const r=await fetch(base+'/anthropic/v1/messages',{method:'POST',headers:{'x-api-key':'orca-company-placeholder',
   authorization:'Bearer orca-company-placeholder','anthropic-beta':'tools-1','content-type':'application/json'},body:'{}'})
 assert.equal(r.status,200);assert.equal(await r.text(),'ok')
 assert.equal(r.headers.get('set-cookie'),null)
 assert.equal(seen.authorization,'Bearer company-access')
 assert.equal(seen['x-api-key'],undefined)
 assert.equal(seen['anthropic-beta'],'tools-1,oauth-2025-04-20')
 p.close();v.server.close()
})

test('refuses paths a CLI does not need, including API key minting',async()=>{
 const v=await vendor((req,res)=>{throw Error('must not reach vendor')})
 const {p,base}=await serve({accounts,actor:'a',origins:{claude:v.origin,codex:v.origin},read:()=>claudeFile('x'),refresh:async()=>{}})
 for(const path of ['/anthropic/api/oauth/claude_cli/create_api_key','/anthropic/v1/organizations','/openai/../accounts',
   '/elsewhere/v1/messages','/google/v1/projects'])
  assert.equal((await fetch(base+path,{method:'POST',body:'{}'})).status,403,path)
 assert.equal((await fetch(base+'/anthropic/v1/messages',{method:'DELETE'})).status,403)
 p.close();v.server.close()
})

test('refreshes on the host after 401 and retries once',async()=>{
 let token='stale',refreshed=0,calls=0
 const v=await vendor((req,res)=>{calls++;res.writeHead(req.headers.authorization==='Bearer fresh'?200:401).end()})
 const {p,base}=await serve({accounts,actor:'a',origins:{claude:v.origin},read:()=>claudeFile(token),
   refresh:async()=>{refreshed++;token='fresh'}})
 assert.equal((await fetch(base+'/anthropic/v1/messages',{method:'POST',body:'{}'})).status,200)
 assert.equal(refreshed,1);assert.equal(calls,2)
 p.close();v.server.close()
})

test('unsigned company account is refused without contacting the vendor',async()=>{
 const {p,base}=await serve({accounts:{async route(){return {signed:false}}},actor:'a',read:()=>{throw Error()},refresh:async()=>{}})
 assert.equal((await fetch(base+'/anthropic/v1/messages',{method:'POST',body:'{}'})).status,428)
 p.close()
})

test('credential files follow the selected profile',()=>{
 assert.equal(credentialFile('codex',{home:'/h',hostDefault:true}),'/h/.codex/auth.json')
 assert.equal(credentialFile('codex',{home:'/p',config:'/p/codex'}),'/p/codex/auth.json')
 assert.equal(credentialFile('claude',{home:'/p',config:'/p/claude'}),'/p/claude/.credentials.json')
 assert.equal(credentialFile('agy',{home:'/h',hostDefault:true}),'/h/.gemini/antigravity-cli/antigravity-oauth-token-unified')
 const jwt='x.'+Buffer.from(JSON.stringify({exp:2000000000})).toString('base64url')+'.y'
 assert.deepEqual(readCredential('codex',JSON.stringify({tokens:{access_token:jwt,account_id:'acct'}})),{token:jwt,account:'acct',expires:2e12})
 assert.equal(readCredential('agy',JSON.stringify({token:{access_token:'orca-company-placeholder'}})),null)
 assert.ok(routes.openai.allow('/responses')&&!routes.openai.allow('/../x'))
})
