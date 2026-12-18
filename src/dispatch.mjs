import {spawn} from 'node:child_process'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import {requireSelection} from './model-selection.mjs'

// No shell. The only variable data passed to the fixed helper is line-delimited
// JSON on stdin. systemd supplies the logged-in user's normal service context.
export async function dispatch(turn,admit,abort,observe=()=>{}){
 const listing=turn.modelsOnly===true
 if(listing&&(turn.messages.length||turn.limitsOnly))throw Error('Invalid catalog request')
 const summary=turn.limitsOnly===true
 if(summary&&turn.messages.length)throw Error('Invalid summary request')
 const choice=requireSelection(turn.engine,turn.model,turn.effort,turn.listed)
 const base=import.meta.dirname
 const unit=['--user','--quiet','--pipe','--wait','--collect',...(listing||summary?[]:['--unit=orca-r2-test-cli-turn']),
             '-p','UMask=0077','-p','NoNewPrivileges=yes','-p','LimitCORE=0','-p','KillMode=control-group',
             '-p','RuntimeMaxSec=135s','-p','TimeoutStopSec=4s','-p','Restart=no',
             '-p','WorkingDirectory='+join(base,'../state/tmp'),
             '-p','UnsetEnvironment=NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS OPENAI_API_KEY ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN GOOGLE_API_KEY GEMINI_API_KEY CODEX_API_KEY',
             '--',process.execPath,join(base,'turn.mjs')]
 const signal=AbortSignal.any([abort,AbortSignal.timeout(140000)])
 signal.throwIfAborted()
 const child=spawn('/usr/bin/systemd-run',unit,{stdio:['pipe','pipe','ignore'],signal,
   env:{PATH:'/usr/bin:/bin',LANG:'C.UTF-8',HOME:process.env.HOME,XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR}})
 const ended=once(child,'close').catch(()=>[-1])
 child.stdin.on('error',()=>{})
 const lines=createInterface({input:child.stdout,crlfDelay:Infinity,terminal:false,signal})
 let sent=false,out=null
 try{
   child.stdin.write(JSON.stringify({...turn,...choice})+'\n')
   for await(const row of lines){
     const data=JSON.parse(row)
     if(out||signal.aborted)throw Error('interrupted')
     if(listing){
       if(data.kind!=='models'||!Array.isArray(data.rows))throw Error('Catalog unavailable')
       out=data
     }else if(turn.limitsOnly===true){
       if(data.kind!=='limits')throw Error('Status unavailable')
       out=data
     }else if(data.kind==='ready'&&!sent&&data.engine===turn.engine&&data.model===choice.model&&
       data.effort===choice.effort&&data.quota?.verified===true){
       observe(data)
       if(!await admit()||signal.aborted||turn.until<=Date.now())break
       sent=true
       child.stdin.write('proceed\n')
     }else if(data.kind==='progress'&&sent)observe(data)
     else if(data.kind==='closed'&&!sent||data.kind==='failed'||data.kind==='answer'&&sent)out=data
     else throw Error('invalid reply')
   }
 }finally{child.stdin.destroy();lines.close()}
 const [code]=await ended
 if(listing){
    if(signal.aborted||code!==0||out?.kind!=='models')throw Error('Catalog unavailable')
    return out.rows
 }
 if(turn.limitsOnly===true){
    if(signal.aborted||code!==0||out?.kind!=='limits')throw Error('Status unavailable')
    return out.quota
 }
 if(!signal.aborted&&code===0&&out?.kind==='answer'&&out.model===choice.model&&out.effort===choice.effort&&
    typeof out.text==='string'&&out.text.trim()&&out.text.length<=20000)return out
 if(!sent&&out?.kind==='closed'&&['login','reserve','unconfirmed','model'].includes(out.reason))return {kind:'closed',reason:out.reason}
 return {kind:'closed',reason:sent?'unknown':'unconfirmed'}
}
