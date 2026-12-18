// Company subscriptions for the member's native CLIs, without copying a
// credential into the workbench. The container sees only a placeholder token
// and a per-generation unix socket. Each request reads the account the company
// admin console currently selects for that vendor, swaps in its access token
// and forwards the request to the vendor. Refresh tokens never leave the host:
// when an access token is close to expiry or the vendor answers 401, the host
// runs the vendor CLI's own usage read in the selected profile, which refreshes
// the stored login, and retries once.
import http from 'node:http'
import https from 'node:https'
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {dispatch} from './dispatch.mjs'

export const PLACEHOLDER='orca-company-placeholder'
// Path prefix inside the socket → engine, vendor origin, vendor path prefix and
// the request paths a CLI needs. Anything else is refused, in particular
// Anthropic's endpoints that mint long-lived API keys from an OAuth login.
export const routes={
 anthropic:{engine:'claude',origin:'https://api.anthropic.com',base:'',
   allow:p=>/^\/v1\/(messages(\/count_tokens)?|models(\/[\w.-]+)?)(\?|$)/.test(p)||
     /^\/api\/(oauth\/(profile|usage|account\/settings)|claude_cli_profile|hello)(\?|$)/.test(p)},
 openai:{engine:'codex',origin:'https://chatgpt.com',base:'/backend-api/codex',
   allow:p=>/^\/(responses(\/compact)?|models|memories\/[\w/-]+|wham\/usage)(\?|$)/.test(p)},
 google:{engine:'agy',origin:'https://daily-cloudcode-pa.googleapis.com',base:'',
   allow:p=>/^\/v1internal:[A-Za-z]+(\?|$)/.test(p)},
 aicode:{engine:'agy',origin:'https://aicode.googleapis.com',base:'',
   allow:p=>/^\/v1alpha:[A-Za-z]+(\?|$)/.test(p)}
}
const hopByHop=new Set(['host','connection','keep-alive','proxy-connection','proxy-authorization','te','trailer',
 'transfer-encoding','upgrade','content-length','authorization','x-api-key','cookie','chatgpt-account-id',
 'x-goog-api-key','x-goog-user-project'])
const MAX_BODY=32*1048576
const jwtExpiry=t=>{try{return JSON.parse(Buffer.from(t.split('.')[1],'base64url')).exp*1000}catch{return 0}}

// Where the vendor CLI keeps its login for the profile the directory selected.
export function credentialFile(engine,account){
 const {home,config,hostDefault}=account
 if(engine==='claude')return hostDefault?join(home,'.claude/.credentials.json'):join(config,'.credentials.json')
 if(engine==='codex')return hostDefault?join(home,'.codex/auth.json'):join(config,'auth.json')
 return join(home,'.gemini/antigravity-cli/antigravity-oauth-token-unified')
}
export function readCredential(engine,text){
 const doc=JSON.parse(text)
 if(engine==='claude'){
  const o=doc.claudeAiOauth
  return o?.accessToken?{token:o.accessToken,expires:Number(o.expiresAt)||0}:null
 }
 if(engine==='codex'){
  const t=doc.tokens
  return t?.access_token?{token:t.access_token,account:t.account_id,expires:jwtExpiry(t.access_token)}:null
 }
 const t=doc.token
 return t?.access_token&&t.access_token!==PLACEHOLDER?{token:t.access_token,expires:Date.parse(t.expiry)||0}:null
}
export function inject(engine,headers,cred){
 headers.authorization='Bearer '+cred.token
 if(engine==='claude'){
  const beta=String(headers['anthropic-beta']??'').split(',').map(s=>s.trim()).filter(Boolean)
  if(!beta.includes('oauth-2025-04-20'))beta.push('oauth-2025-04-20')
  headers['anthropic-beta']=beta.join(',')
 }
 if(engine==='codex'&&cred.account)headers['chatgpt-account-id']=cred.account
 return headers
}

export function providerProxy({accounts,actor,refresh,origins={},read=f=>readFileSync(f,'utf8'),
  agent=new https.Agent({keepAlive:true,maxSockets:16,proxyEnv:process.env}),log=()=>{}}){
 const renew=refresh??(async engine=>{
  const subscription=await accounts.route(actor,engine,true)
  if(!subscription.signed)return
  await dispatch({engine,subscription,limitsOnly:true,messages:[],until:Date.now()+42000},
   async()=>false,AbortSignal.timeout(42500))
 })
 const refreshing=new Map(),lastRefresh=new Map()
 function refreshOnce(engine){
  if(refreshing.has(engine))return refreshing.get(engine)
  if((lastRefresh.get(engine)??0)+20000>Date.now())return Promise.resolve()
  const run=Promise.resolve().then(()=>renew(engine)).catch(()=>{}).finally(()=>{
   lastRefresh.set(engine,Date.now());refreshing.delete(engine)})
  refreshing.set(engine,run)
  return run
 }
 async function credential(engine,force=false){
  const account=await accounts.route(actor,engine)
  if(!account.signed)return null
  const load=()=>{try{return readCredential(engine,read(credentialFile(engine,account)))}catch{return null}}
  let cred=load()
  if(force||!cred||(cred.expires&&cred.expires<Date.now()+120000)){
   await refreshOnce(engine)
   cred=load()??cred
  }
  return cred
 }
 function forward(route,path,req,body,cred){
  return new Promise((resolve,reject)=>{
   const headers={}
   for(const [k,v] of Object.entries(req.headers))if(!hopByHop.has(k))headers[k]=v
   inject(route.engine,headers,cred)
   headers['content-length']=String(body.length)
   const target=new URL(route.base+path,origins[route.engine]??route.origin)
   const secure=target.protocol==='https:'
   const up=(secure?https:http).request(target,{method:req.method,headers,agent:secure?agent:undefined,timeout:300000},resolve)
   up.on('timeout',()=>up.destroy(Error('timeout'))).on('error',reject)
   up.end(body)
  })
 }
 const server=http.createServer({requestTimeout:0,headersTimeout:30000,maxHeaderSize:65536},async(req,res)=>{
  const fail=n=>{if(!res.headersSent)res.writeHead(n,{'content-type':'text/plain'});res.end()}
  try{
   const m=/^\/(anthropic|openai|google|aicode)(\/.*)$/.exec(req.url??'')
   const route=m&&routes[m[1]]
   if(!route||!['GET','HEAD','POST'].includes(req.method)||!route.allow(m[2])){
    log(route?.engine??'-',req.method,String(m?.[2]??'').split('?')[0].slice(0,120),'refused')
    return fail(403)
   }
   const pieces=[];let size=0
   for await(const part of req){if((size+=part.length)>MAX_BODY)return fail(413);pieces.push(part)}
   const body=Buffer.concat(pieces)
   let cred=await credential(route.engine)
   if(!cred)return fail(428)
   let up=await forward(route,m[2],req,body,cred)
   if(up.statusCode===401){
    up.resume()
    cred=await credential(route.engine,true)
    if(!cred)return fail(428)
    up=await forward(route,m[2],req,body,cred)
   }
   log(route.engine,req.method,m[2].split('?')[0],up.statusCode)
   const out={}
   for(const [k,v] of Object.entries(up.headers))if(!['connection','keep-alive','transfer-encoding','set-cookie'].includes(k))out[k]=v
   res.writeHead(up.statusCode,out)
   up.pipe(res)
   res.on('close',()=>up.destroy())
  }catch{fail(502)}
 })
 server.maxConnections=32
 return {server,close(){server.closeAllConnections?.();if(server.listening)server.close();agent.destroy()}}
}
