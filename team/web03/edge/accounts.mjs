import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {randomUUID,createHash} from 'node:crypto'
import {challenge} from './account-link.mjs'
import {readFileSync,writeFileSync,existsSync,unlinkSync} from 'node:fs'
const bridge=fileURLToPath(new URL('./login-bridge.py',import.meta.url))
const providers=['astra','claude','agy']
const launch=p=>spawn('/usr/bin/python3',['-I','-B',bridge,p],{stdio:['pipe','pipe','ignore'],env:{LANG:'C.UTF-8'}})
export function createAccounts(dir,start=launch){
 let job,locked=false,last=0
 const marker=dir+'/active'
 return function accounts({servername,hostname,map,cookie},q){
  if(!cookie||!servername||servername!==process.env.TEAM_CLI_PILOT||map.slot(hostname)!==0||map.get(hostname)+'.team.test'!==servername)throw Error()
  const owner=createHash('sha256').update(servername+'\n'+cookie).digest('hex')
  const p=q.provider
  const stamp=p=>dir+'/'+p
  const info=()=>({previous:providers.filter(x=>{try{return readFileSync(stamp(x),'utf8')===servername}catch{return false}}),
   blocked:locked||(!job&&existsSync(marker)),busy:!!job&&job.owner!==owner,
   flow:job?.owner===owner?{id:job.id,provider:job.p,step:job.step,...job.view}:null})
  if(q.op==='state')return info()
  if(q.op==='begin'){
   if(!providers.includes(p)||job||locked||Date.now()-last<7000||existsSync(marker))throw Error()
   writeFileSync(marker,'pending',{flag:'wx',mode:0o600})
   last=Date.now()
   const child=start(p)
   const j=job={p,owner,id:randomUUID(),step:'waiting',child}
   let buf='',closed=false
   const finish=(step,clean)=>{
    if(closed)return
    closed=true;clearTimeout(timer);buf='';j.step=step;j.view=undefined
    child.stdin.end()
    try{
      if(step==='success')writeFileSync(stamp(p),servername,{mode:0o600})
      if(clean)unlinkSync(marker);else locked=true
    }catch{locked=true}
    setTimeout(()=>{if(job===j)job=null},10000).unref()
   }
   const timer=setTimeout(()=>{finish('failed',false);child.kill()},425000)
   child.stdin.on('error',()=>{})
   child.on('error',()=>finish('failed',false))
   child.on('close',code=>finish('failed',code===3||code===4))
   child.stdout.setEncoding('utf8')
   child.stdout.on('data',data=>{
    if(closed)return
    buf+=data
    if(buf.includes('TEAM16_LOGIN_COMPLETE\n'))return finish('success',true)
    if(buf.includes('TEAM16_LOGIN_FAILED\n'))return finish('failed',true)
    if(buf.length>65536){finish('failed',false);child.kill();return}
    if(j.step==='waiting'){
     try{const v=challenge(p,buf);if(v){j.view=v;j.step=p==='astra'?'device':'prompt'}}catch{}
    }
    if(j.step!=='waiting')buf=buf.slice(-96)
   })
   return info()
  }
  if(!job||job.owner!==owner||job.id!==q.id||job.p!==p)throw Error()
  if(q.op==='dismiss'&&['success','failed'].includes(job.step)){job=null;return info()}
  if(q.op!=='submit'||job.step!=='prompt'||!['agy','claude'].includes(p)||typeof q.answer!=='string'||!/^[A-Za-z0-9._~+#%/=-]{4,4095}$/.test(q.answer))throw Error()
  job.step='verifying';job.view=undefined
  job.child.stdin.end(q.answer+'\n')
  return info()
 }
}
export const accountAction=createAccounts(fileURLToPath(new URL('../account-state',import.meta.url)))
