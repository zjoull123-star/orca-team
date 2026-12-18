import {dispatch} from './dispatch.mjs'
import {fork} from 'node:child_process'
import {createHash} from 'node:crypto'
import {lstatSync,mkdirSync,realpathSync,symlinkSync,accessSync,constants} from 'node:fs'
import {join,resolve,sep} from 'node:path'
import {strict as assert} from 'node:assert'
const hash=v=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
const base=resolve(import.meta.dirname,'..')
const unavailable=(status=503)=>Object.assign(Error('Account service unavailable'),{status})
const targets={claude:'.local/bin/claude',codex:'.npm-global/bin/codex',agy:'.local/bin/agy'}
function privateDir(path){
 mkdirSync(path,{mode:0o700,recursive:true})
 const st=lstatSync(path)
 assert(st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077)&&realpathSync(path)===path)
 return path
}
function registerBinaries(root,installed){
 const bin=privateDir(join(root,'bin'))
 // Link only the installed programs. Configuration, login state and cache are not linked.
 for(const [name,file] of Object.entries(targets)){
   const path=join(installed,file)
   accessSync(path,constants.X_OK)
   for(const dest of new Set([join(bin,name),join(root,file)])){
     privateDir(resolve(dest,'..'))
     if(!lstatSync(dest,{throwIfNoEntry:false}))symlinkSync(path,dest)
     assert(lstatSync(dest).isSymbolicLink()&&realpathSync(dest)===realpathSync(path))
   }
 }
 return bin
}
function host(root,installed){
 const bin=registerBinaries(root,installed)
 const env={PATH:bin+':/usr/bin:/bin',HOME:root,ORCA_USER_DATA:join(root,'.orca'),
  LANG:'C.UTF-8',TMPDIR:privateDir(join(root,'tmp')),XDG_CONFIG_HOME:privateDir(join(root,'.config')),
  XDG_CACHE_HOME:privateDir(join(root,'.cache')),XDG_DATA_HOME:privateDir(join(root,'.local/share')),
  DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1',
  // agy's supported per-HOME store on a headless host, never the desktop keyring.
  AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1',BROWSER:'/bin/false',SHELL:'/bin/bash'}
 for(const k of ['HTTPS_PROXY','HTTP_PROXY','NO_PROXY'])if(process.env[k])env[k]=process.env[k]
 const child=fork(join(base,'native/account-runtime/service.cjs'),[],{
   cwd:root,env,execArgv:[],stdio:['ignore','ignore','ignore','ipc']})
 let next=0,dead=false
 const pending=new Map()
 const ready=Promise.withResolvers(),ended=Promise.withResolvers()
 const boot=setTimeout(()=>{ready.reject(unavailable());child.kill()},24000)
 child.on('message',m=>{
   if(m?.ready){clearTimeout(boot);ready.resolve();return}
   const req=pending.get(m?.id)
   if(!req)return
   pending.delete(m.id);clearTimeout(req.timer)
   if(m.ok)req.resolve(m.value)
   else req.reject(unavailable(m.kind==='invalid'?422:409))
 })
 const finish=()=>{
   clearTimeout(boot)
   dead=true;ended.resolve();ready.reject(unavailable())
   for(const req of pending.values()){clearTimeout(req.timer);req.reject(unavailable())}
   pending.clear()
 }
 child.once('error',finish)
 child.once('exit',finish)
 return {root,dead:()=>dead,
   async call(owner,name,params){
     await ready.promise
     if(dead||!child.connected||pending.size>=16)throw unavailable(429)
     const request=Promise.withResolvers(),id=++next
     request.timer=setTimeout(()=>{pending.delete(id);request.reject(unavailable())},106000)
     pending.set(id,request)
     child.send({id,owner,name,params},e=>{if(e){clearTimeout(request.timer);pending.delete(id);request.reject(unavailable())}})
     return request.promise
   },
   async close(){if(!dead&&child.connected)child.disconnect();await ended.promise}
 }
}
export function accountDirectory({org,roster,owner,installed='/home/orca',checkLimits=dispatch,directory=join(base,'state/profiles')}){
 const members=new Set(roster.map(m=>m.actor)),flows=new Map()
 assert(members.size===roster.length&&members.has(owner))
 let active,closing=false,writing=false
 const authority=hash(['orca-company',org])
 function connection(){
   if(closing)throw unavailable()
   if(!active||active.dead()){
     privateDir(directory)
     active=host(privateDir(join(directory,authority)),installed)
   }
   return active
 }
 // One credential authority per company. The requesting member has no ability
 // to choose a home or see the profile. Each member keeps separate text history.
 async function route(actor,engine,prepare=false){
   if(!members.has(actor)||closing)throw unavailable(403)
   if(engine==='qwen')return {profile:'local',signed:true}
   if(!Object.hasOwn(targets,engine)||writing)throw unavailable(409)
   const worker=connection()
   const item=await worker.call(authority,'internal.route',{engine,prepare})
   if(writing)throw unavailable(409)
   if(item.config)assert(!item.hostDefault&&item.config.startsWith(worker.root+sep)&&realpathSync(item.config)===item.config)
   return {profile:hash([authority,engine,item.profile]),signed:item.signed,
     home:item.hostDefault?installed:worker.root,config:item.config,hostDefault:item.hostDefault===true}
 }
 const readonly=new Set(['accounts.list','accounts.antigravityList','accounts.hostSignInWait',
   'accounts.antigravityChatSignInStatus','accounts.antigravityReadCurrent'])
 async function call(ctx,name,params,busy){
   if(ctx.actor!==owner||ctx.state?.role!=='project'||ctx.state?.actor!==owner||
      typeof name!=='string'||!/^accounts\.[a-zA-Z]+$/.test(name))throw unavailable(403)
   const subject=hash([ctx.prior,ctx.peer,owner])
   const write=!readonly.has(name)
   if(write&&(writing||busy()))throw unavailable(409)
   if(write)writing=true
   try{
     const worker=connection()
     if(name==='accounts.companyUsage'){
       if(Object.keys(params).join(',')!=='engine'||!Object.hasOwn(targets,params.engine))throw unavailable(422)
       const {engine}=params
       const item=await worker.call(authority,'internal.route',{engine,prepare:false})
       if(!item.hostDefault||!item.signed)throw unavailable(409)
       const subscription={profile:hash([authority,engine,item.profile]),signed:true,home:installed,hostDefault:true}
       const info=await checkLimits({engine,subscription,limitsOnly:true,messages:[],until:Date.now()+45000},()=>false,AbortSignal.timeout(45000))
       if(info?.verified===true&&Number.isFinite(info.remaining))return {available:true,remaining:Math.floor(info.remaining)}
       return {available:false,reason:info?.reason==='login'?'login':info?.reason==='reserve'?'reserve':'unconfirmed'}
     }
     const result=await worker.call(subject,name,params)
     const agy=name.startsWith('accounts.antigravityChatSignIn')
     const flow=agy?result.status?.flow??result.flow??result:result
     const flowId=flow?.flowId??params?.flowId
     if(flowId&&/SignIn/.test(name)){
       if(['cancelled','signedIn','expired','failed'].includes(flow?.phase)||name.endsWith('Cancel'))flows.delete(flowId)
       else if(name.endsWith('Start'))flows.set(flowId,{prior:ctx.prior,subject,agy})
     }
     return result
   }finally{if(write)writing=false}
 }
 function retire(prior){
   for(const [flowId,f] of flows)if(f.prior===prior){
     flows.delete(flowId)
     if(active&&!active.dead())void active.call(f.subject,f.agy?'accounts.antigravityChatSignInCancel':'accounts.hostSignInCancel',{flowId}).catch(()=>{})
   }
 }
 return {route,call,owner,retire,close:async()=>{
   closing=true
   if(active)await active.close()
 }}
}
