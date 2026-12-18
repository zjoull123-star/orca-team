// One transient process per explicitly submitted message. No public or user socket.
// The site must confirm live membership after the (sometimes slow) quota read.
import {subscriptionEnv} from './selection.mjs'
import {cli,targets} from './cli.mjs'
import {requireSelection} from './model-selection.mjs'
import {publicAgyModels} from './agy-discovery.mjs'
import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {createInterface} from 'node:readline'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {lstatSync} from 'node:fs'
const exec=promisify(execFile)
process.umask(0o077)
const clean={PATH:'/usr/bin:/bin',HOME:homedir(),LANG:'C.UTF-8',DISABLE_TELEMETRY:'1',
 DISABLE_ERROR_REPORTING:'1',DISABLE_AUTOUPDATER:'1',TMPDIR:join(import.meta.dirname,'../state/tmp')}
for(const name of ['HTTPS_PROXY','HTTP_PROXY','NO_PROXY'])if(process.env[name])clean[name]=process.env[name]
const write=x=>process.stdout.write(JSON.stringify(x)+'\n')
const controller=new AbortController()
const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(125000)])
const lines=createInterface({input:process.stdin,crlfDelay:Infinity,terminal:false,signal})
const it=lines[Symbol.asyncIterator]()
lines.on('close',()=>controller.abort())
process.stdout.on('error',()=>controller.abort())
process.on('SIGTERM',()=>controller.abort())
function check(ok){if(!ok)throw Error('bad request')}
async function main(){
 const {value:raw}=await it.next()
 check(raw && raw.length<=42000)
 const {engine,model,effort,messages,until,subscription,limitsOnly=false,modelsOnly=false,listed}=JSON.parse(raw)
 const choice=requireSelection(engine,model,effort,listed)
 if(modelsOnly)check(modelsOnly===true&&!limitsOnly)
 check(Object.hasOwn(targets,engine)&&Array.isArray(messages)&&
   (limitsOnly===true||modelsOnly?messages.length===0:messages.length>0&&messages.length<=21&&messages.length%2===1))
 let size=0
 for(const [n,m] of messages.entries()){
  check(Object.keys(m).sort().join(',')==='content,role'&&m.role===(n%2?'assistant':'user'))
  check(typeof m.content==='string'&&m.content.trim()&&m.content.isWellFormed()&&!m.content.includes('\0'))
  size+=m.content.length
 }
 check(limitsOnly===true||modelsOnly||size<=5200 && messages.at(-1).content.length<=4000)
 check(Number.isSafeInteger(until)&&until>Date.now())
 const selection=subscriptionEnv(engine,subscription)
 Object.assign(clean,selection)
 const st=lstatSync(clean.TMPDIR)
 check(st.isDirectory()&&!(st.mode&0o077)&&st.uid===process.getuid())
 if(limitsOnly===true||modelsOnly&&engine!=='agy'){
   const native=await import('./subscription-native.cjs')
   const deadline=AbortSignal.any([signal,AbortSignal.timeout(Math.max(1,until-Date.now()))])
   if(modelsOnly){
     const rows=await native.default.discover(engine,clean,deadline)
     deadline.throwIfAborted()
     write({kind:'models',rows})
   }else{
     let quota
     try{quota=await native.default.usage(engine,clean,deadline,import.meta.dirname)}
     catch(e){quota={status:'error',reason:e.message==='login'?'login':'unconfirmed'}}
     deadline.throwIfAborted()
     write({kind:'limits',quota})
   }
   return
 }
 if(modelsOnly){
   const {stdout}=await exec(fileURLToPath(new URL('./agy-guard',import.meta.url)),['models'],{
     cwd:clean.TMPDIR,env:clean,maxBuffer:65536,signal,timeout:18000
   })
   check(until>Date.now()&&!signal.aborted)
   write({kind:'models',rows:publicAgyModels(stdout)})
   return
 }
 const {stdout}=await exec('/usr/bin/python3',['-IB',fileURLToPath(new URL('./quota.py',import.meta.url)),engine,choice.model,choice.effort??''],{
   cwd:clean.TMPDIR,env:clean,maxBuffer:10240,signal,timeout:36000
 })
 const quota=JSON.parse(stdout)
 if(quota.verified!==true){write({kind:'closed',reason:quota.reason});return}
 write({kind:'ready',engine,...choice,quota})
 const authorized=await it.next()
 check(authorized.value==='proceed'&&!signal.aborted&&until>Date.now())
 const result=await cli(engine,messages,signal,detail=>write({kind:'progress',detail}),selection,{...choice,listed})
 check(until>Date.now()&&!signal.aborted)
 write({kind:'answer',...result})
}
try{await main()}catch{write({kind:'failed'})}
finally{lines.close();process.stdin.destroy()}
