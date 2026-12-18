import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import {readdirSync,readFileSync,mkdtempSync,chmodSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir,homedir} from 'node:os'
const home=homedir()
const choices={
 claude:['.local/bin/claude','-p','--restricted','--setting-sources','','--system-prompt','You are a text assistant. Reply only to the supplied conversation. No tools.','--tools','','--strict-mcp-config','--disable-slash-commands','--no-session-persistence','--model','claude-sonnet-5-5','--output-format','json'],
 codex:['.npm-global/bin/codex','exec','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','--sandbox','read-only',
 ...'shell_tool plugins hooks apps memories multi_agent browser_use computer_use image_generation code_mode_host'.split(' ').flatMap(name=>['--disable',name]),
 '-c','web_search="disabled"','-c','project_doc_max_bytes=0','-c','model_reasoning_effort="low"','-m','gpt-6.2-sol','--json','-']
}
choices.astra=choices.codex.map(x=>x==='gpt-6.2-sol'?'gpt-6.3-astra':x==='model_reasoning_effort="low"'?'model_reasoning_effort="high"':x)
choices.agy=['.local/bin/agy','--agent','team-text','--model','gemini-4-neon-high','--disable-slash-commands','--input-format','stream-json','--output-format','stream-json','--print-timeout','70s']
const profile=`---
name: team-text
description: Team text assistant
excludeDefaultComponents: true
mainAgent: true
subagent: false
tools: []
---
Answer the supplied conversation in the user's language. No tools. Follow the requested response format.
`
export function validate(events){
 if(events.at(-1)?.type!=='turn.completed')throw Error()
 for(const e of events){
  if(['thread.started','turn.started','turn.completed'].includes(e.type)&&!e.item)continue
  if(!['item.started','item.completed','item.updated'].includes(e.type))throw Error()
  if(['agent_message','reasoning'].includes(e.item?.type))continue
  if(e.item?.type==='error'&&e.item.severity==='warning'&&e.item.message?.startsWith('Code Mode is unavailable because code-mode host is disabled.'))continue
  throw Error()
 }
}
export async function cli(engine,messages,signal){
 signal.throwIfAborted()
 if(!Object.hasOwn(choices,engine))throw Error()
 const [bin,...args]=choices[engine]
 const cwd=mkdtempSync(tmpdir()+'/orca-text-')
 chmodSync(cwd,0o700)
 const env={HOME:home,LANG:'C.UTF-8',PATH:'/usr/bin:/bin'}
 for(const name of ['HTTPS_PROXY','HTTP_PROXY','NO_PROXY'])if(process.env[name])env[name]=process.env[name]
 try{
  if(engine==='agy'){
    const state=home+'/.gemini/antigravity-cli'
    const settings=JSON.parse(readFileSync(state+'/settings.json','utf8'))
    if(Object.keys(settings).some(k=>!['title','trustedWorkspaces'].includes(k))||
       readdirSync(state).some(name=>/^(hooks|agents|plugins|skills|mcp|config|rules)([._-]|$)/i.test(name)))throw Error()
    env.TMPDIR=cwd
    for(const path of [cwd+'/.agents',cwd+'/.agents/agents']){mkdirSync(path);chmodSync(path,0o700)}
    writeFileSync(cwd+'/.agents/agents/team-text.md',profile,{flag:'wx',mode:0o600})
  }
  const output=await new Promise((resolve,reject)=>{
   const sub=spawn(engine==='agy'?fileURLToPath(new URL('./agy-guard',import.meta.url)):home+'/'+bin,args,{cwd,env,stdio:['pipe','pipe','ignore'],detached:true})
   let body='',failed=false
   const abort=()=>{failed=true;try{process.kill(-sub.pid,'SIGKILL')}catch{}}
   const timer=setTimeout(abort,80000)
   signal.addEventListener('abort',abort,{once:true})
   sub.once('error',()=>{failed=true})
   sub.once('close',code=>{
    signal.removeEventListener('abort',abort);clearTimeout(timer)
    if(failed||code!==0||signal.aborted)reject(Error())
    else resolve(body)
   })
   sub.stdout.setEncoding('utf8')
   sub.stdout.on('data',chunk=>{body+=chunk;if(body.length>262144)abort()})
   sub.stdin.on('error',()=>{})
   const prompt='Respond to the last user in the conversation JSON. Text only, no direct actions or tool use.\n'+JSON.stringify(messages.slice(1))
   sub.stdin.end((engine==='agy'?JSON.stringify({event:'user',message:{content:prompt}}):prompt)+'\n')
  })
  let text
  if(engine==='agy'){
    const events=output.trim().split('\n').map(line=>JSON.parse(line))
    const init=events[0]?.init, r=events.at(-1)?.result
    if(init?.agent!=='team-text'||init.model!=='gemini-4-neon-high'||r?.status!=='SUCCESS'||r.num_turns!==1||
       events.slice(1,-1).some(e=>!['user_input','agent_response'].includes(e.step_update?.step_type)))throw Error()
    text=r.response
  }else if(engine==='claude'){
    const r=JSON.parse(output)
    if(r.is_error!==false||r.stop_reason!=='end_turn'||!r.modelUsage?.['claude-sonnet-5-5'])throw Error()
    text=r.result
  }else{
    const events=output.trim().split('\n').map(line=>JSON.parse(line))
    validate(events)
    text=events.findLast(e=>e.item?.type==='agent_message'&&e.item.phase==='final_answer')?.item.text
  }
  if(typeof text!=='string'||!text.trim()||text.length>20000)throw Error()
  return {text}
 }finally{rmSync(cwd,{recursive:true,force:true})}
}
