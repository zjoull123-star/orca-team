// Run in the company's private host profile. No listener, shell, CLI arguments, or login export.
import {open} from './bootstrap'
import {strict as assert} from 'node:assert'
import {join,resolve,sep} from 'node:path'
import {realpathSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {ACCOUNT_METHODS} from '../upstream/src/main/runtime/rpc/methods/accounts/accounts'
import {ANTIGRAVITY_ACCOUNT_METHODS} from '../upstream/src/main/runtime/rpc/methods/accounts/antigravity-accounts'
import {rpcCallerOperationKey} from '../upstream/src/main/runtime/rpc/callers/rpc-caller-identity'
import {readAntigravityChatSignInStatus,subscribeAntigravityChatSignIn,antigravitySignInHoldsNativeLogin} from '../upstream/src/main/antigravity/antigravity-chat-sign-in'
import {getAntigravityAccountService} from '../upstream/src/main/antigravity/native-account-host'

const publicNames=new Set([
  'list','selectClaude','selectCodex','selectCodexForTarget','removeClaude','removeCodex',
  'renameClaude','renameCodex','hostSignInStart','hostSignInWait','hostSignInSubmitCode','hostSignInCancel',
  'antigravityList','antigravityReadCurrent','antigravityAddCurrent','antigravityRename',
  'antigravitySelect','antigravityRemove','antigravityReorder','antigravityChatSignInStart',
  'antigravityChatSignInCancel','antigravityChatSignInComplete'
].map(n=>'accounts.'+n))
const methods=new Map([...ACCOUNT_METHODS,...ANTIGRAVITY_ACCOUNT_METHODS]
  .filter(x=>publicNames.has(x.name)).map(x=>[x.name,x]))
assert(methods.size===publicNames.size)
const sha=(v:unknown)=>createHash('sha256').update(JSON.stringify(v)).digest('hex')

async function start(){
 assert(process.send&&process.connected)
 const {home,runtime:a,svc,store,close}=await open()
 const policy=new DatabaseSync(join(home,'.orca','company-subscriptions.sqlite'))
 policy.exec("PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS choices (engine TEXT PRIMARY KEY,mode TEXT NOT NULL,epoch INTEGER NOT NULL) STRICT")
 const valid=['codex','claude','agy']
 const setting=(engine:string)=>{
   assert(valid.includes(engine))
   return policy.prepare('SELECT mode,epoch FROM choices WHERE engine=?').get(engine)??{mode:'initial',epoch:0}
 }
 function choose(engine:string,mode:string){
   assert(valid.includes(engine)&&['default','native','off'].includes(mode))
   policy.prepare('INSERT INTO choices VALUES(?,?,1) ON CONFLICT(engine) DO UPDATE SET mode=excluded.mode,epoch=epoch+1').run(engine,mode)
 }
 let agyPending=false
 const unsubscribe=subscribeAntigravityChatSignIn(()=>{
   const phase=readAntigravityChatSignInStatus('').flow?.phase
   if(phase==='starting')agyPending=true
   if(phase==='signedIn'&&agyPending)choose('agy','native')
   if(['signedIn','failed','expired','cancelled'].includes(phase??''))agyPending=false
 })
 const signing=new Set<string>()
 const pending=(engine:string)=>{
   if(engine!=='agy')return signing.has(engine)
   return antigravitySignInHoldsNativeLogin()
 }
 const runtime={
   getAccountsSnapshot:()=>a.getSnapshot(),getUsageRateLimits:()=>svc.rateLimits,
   refreshAccountsForMobile:(displayed:any)=>a.refreshForMobile(displayed),
   refreshAccountsForMobileSubscriber:()=>a.refreshForMobileSubscriber(),
   selectClaudeAccount:a.selectClaude.bind(a),selectCodexAccount:a.selectCodex.bind(a),
   selectCodexAccountForTarget:a.selectCodexForTarget.bind(a),
   removeClaudeAccount:a.removeClaude.bind(a),removeCodexAccount:a.removeCodex.bind(a),
   renameManagedAccount:a.renameAccount.bind(a),
   runHostAccountSignIn:async(provider:'claude'|'codex',channel:any,id?:string)=>{
     assert(!signing.has(provider))
     signing.add(provider)
     try{
       const result=await a.runHostSignIn(provider,channel,id)
       choose(provider,'native')
       return result
     }finally{signing.delete(provider)}
   },
   requireStore:()=>store,onAntigravityAccountSwitched:()=>Promise.resolve(undefined)
 }
 const agy=()=>getAntigravityAccountService({runtime:'host'})
 const ownedPath=(v:unknown)=>{
   assert(typeof v==='string' && resolve(v)===v && v.startsWith(home+sep))
   const p=realpathSync(v)
   assert(p.startsWith(home+sep))
   return p
 }
 // Resolve only through Orca's own selection and launch preparation. A missing
 // managed login never falls through to an unrelated system login.
 async function route(engine:string,prepare:boolean){
   const {mode,epoch}=setting(engine)
   if(pending(engine))throw Error('Account change in progress')
   if(mode==='off'||mode==='default'){
     return {profile:sha([engine,mode,epoch]),hostDefault:mode==='default',signed:mode==='default'}
   }
   const selected=engine==='agy'?await (await agy()).listAccounts():
     engine==='codex'?await svc.codexAccounts.listAccounts():await svc.claudeAccounts.listAccountsAsync()
   const id=engine==='agy'?(selected.selectedAccountId||selected.activeAccountId):selected.activeAccountId
   const account=id?selected.accounts.find((s:any)=>s.id===id):undefined
   if(id)assert(account)
   const system=engine==='codex'?selected.systemDefault?.authKind==='oauth':
      engine==='claude'?!selected.systemDefaultNeedsSignIn&&!!selected.systemDefaultEmail:!!selected.currentAccount
   const signed=!!(id?(!account.signedOutAt&&!account.needsSignIn):system)
   // Preserve the pre-existing test-site CLI only until the administrator
   // chooses another routing mode. Never fall back on a lost managed login.
   const profile=sha([engine,id??null,account?.lastAuthenticatedAt??null,signed,epoch])
   if(mode==='initial'&&!id&&!signed)return {profile,signed:true,hostDefault:true}
   if(!prepare||!signed)return {profile,signed,managed:!!id}
   let config
   if(engine==='claude'){
     const prepared=await svc.claudeRuntimeAuth.prepareForClaudeLaunch({runtime:'host'})
     assert(!prepared.usageError&&(!id||prepared.readingAccount?.accountId===id))
     config=ownedPath(prepared.configDir)
   }
   if(engine==='codex'){
     const path=svc.codexRuntimeHome.prepareForCodexLaunch({runtime:'host',wslDistro:null})
     if(id)assert(path&&path===svc.codexRuntimeHome.getSelectedHostAccountCodexHomePath())
     config=ownedPath(path??join(home,'.codex'))
   }
   if(engine==='agy'&&id)assert(selected.activeAccountId===id)
   return {profile,signed,managed:!!id,config}
 }
 async function perform(owner:string,name:string,params:any){
   assert(/^[0-9a-f]{64}$/.test(owner))
   const caller={kind:'paired-device' as const,deviceId:owner}
   if(name==='internal.route')return route(params.engine,params.prepare===true)
   if(name==='accounts.companySelect'){
     const {engine,mode}=params
     assert(Object.keys(params).sort().join(',')==='engine,mode'&&valid.includes(engine))
     assert(['default','off'].includes(mode)&&!pending(engine))
     choose(engine,mode)
     return {}
   }
   if(name==='accounts.antigravityChatSignInStatus')return readAntigravityChatSignInStatus(rpcCallerOperationKey(caller))
   const method:any=methods.get(name)
   assert(method && params && typeof params==='object' && !Array.isArray(params))
   if(name==='accounts.list'){
      assert(!params.refreshProvider||['claude','codex','antigravity'].includes(params.refreshProvider))
      params={...params,refreshUsage:false,refreshStaleUsage:false}
   }
   const input=method.params.parse(params)
   for(const target of [input,input.target])if(target)assert(!target.runtime||target.runtime==='host'&&!target.wslDistro)
   if(input.accountId)assert(typeof input.accountId==='string'&&/^[a-zA-Z0-9._:-]{1,160}$/.test(input.accountId))
   if(name==='accounts.antigravityChatSignInStart')assert(input.intent==='changeAccount')
   const provider=name.includes('Codex')?'codex':name.includes('Claude')?'claude':'agy'
   if(!/SignIn/.test(name)&&!/List$|\.list$/.test(name))assert(!pending(provider))
   const result=await method.handler(input,{runtime,caller,clientKind:'web',signal:AbortSignal.timeout(100000)})
   if(name==='accounts.list'){
     result.company=Object.fromEntries(valid.map(engine=>[engine,{...setting(engine),signing:pending(engine)}]))
   }else if(['accounts.selectClaude','accounts.selectCodex','accounts.selectCodexForTarget',
      'accounts.antigravitySelect','accounts.antigravityAddCurrent'].includes(name)){
     choose(provider,input.accountId===null?'default':'native')
   }else if(['accounts.removeClaude','accounts.removeCodex','accounts.antigravityRemove'].includes(name)){
     const before=setting(provider)
     if(!result.activeAccountId&&before.mode==='native')choose(provider,'off')
   }
   // Only the native public summary is returned. Local paths are not UI data.
   return JSON.parse(JSON.stringify(result??{},(key,value)=>{
     if(/^(home|systemDefaultHome|managedHomePath|managedAuthPath|configDir|authPath|envPatch)$/i.test(key))return undefined
     if(typeof value==='string'&&value.includes(home))return undefined
     return value
   }))
 }
 let stopping=false
 async function finish(){
   if(stopping)return
   stopping=true
   const deadline=setTimeout(()=>process.exit(1),4000)
   try{unsubscribe();policy.close();await close()}finally{clearTimeout(deadline);process.exit(0)}
 }
 process.once('disconnect',finish)
 process.once('SIGTERM',finish)
 process.on('message',async(m:any)=>{
    if(stopping||!Number.isSafeInteger(m?.id))return
    try{
       const value=await perform(m.owner,m.name,m.params)
       if(process.connected)process.send!({id:m.id,ok:true,value})
    }catch(error:any){
       // Never send exception text, login payloads, paths or raw provider output to logs.
       if(process.connected)process.send!({id:m.id,ok:false,kind:error?.name==='ZodError'?'invalid':'unavailable'})
    }
 })
 process.send!({ready:true})
}
start().catch(()=>process.exit(1))
