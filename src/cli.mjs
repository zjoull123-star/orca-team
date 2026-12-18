import {fileURLToPath} from 'node:url'
import {spawn} from 'node:child_process'
import {existsSync,readdirSync,readFileSync,mkdtempSync,chmodSync,rmSync,mkdirSync,writeFileSync} from 'node:fs'
import {tmpdir,homedir} from 'node:os'
// Based on Team edge/cli.mjs. Only named user subscriptions, launched from a private empty directory.
import {requireSelection,targets} from './model-selection.mjs'
export {targets}
const choices={
 claude:['.local/bin/claude','-p','--restricted','--safe-mode','--no-chrome','--permission-mode','dontAsk','--prompt-suggestions','false','--setting-sources','','--system-prompt','You are a text assistant. Reply only to the supplied conversation. No tools.','--tools','','--strict-mcp-config','--disable-slash-commands','--no-session-persistence','--output-format','json'],
 codex:['.npm-global/bin/codex','exec','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','--sandbox','read-only','-c','model_provider="openai"','-c','analytics.enabled=false','-c','forced_login_method="chatgpt"',
 ...'shell_tool plugins hooks apps memories multi_agent browser_use computer_use image_generation code_mode_host'.split(' ').flatMap(name=>['--disable',name]),
 '-c','web_search="disabled"','-c','project_doc_max_bytes=0']
}
choices.agy=['.local/bin/agy','--settings','{"useG1Credits":false}','--agent','team-text','--disable-slash-commands','--input-format','stream-json','--output-format','stream-json','--print-timeout','70s']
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
// Only reviewed ids may become arguments. Providers use different effort
// encodings. Keep stdin as the only source of conversation text.
export function cliArguments(engine,pick={}) {
 const {model,effort}=requireSelection(engine,pick.model,pick.effort,pick.listed)
 const args=[...choices[engine]]
 if(engine==='codex'){
   if(effort!==null)args.push('-c','model_reasoning_effort='+JSON.stringify(effort))
   args.push('-m',model,'--json','-')
 }
 else {
   args.push('--model',model)
   if(engine==='claude'&&effort!==null)args.push('--effort',effort)
 }
 return args
}
export async function cli(engine,messages,signal,observe=()=>{},selection={HOME:homedir()},pick={}){
 const home=selection.HOME
 signal.throwIfAborted()
 if(!Object.hasOwn(choices,engine))throw Error()
 const {model,effort}=requireSelection(engine,pick.model,pick.effort,pick.listed)
 const [bin,...args]=cliArguments(engine,pick)
 const cwd=mkdtempSync((selection.TMPDIR||tmpdir())+'/orca-text-')
 chmodSync(cwd,0o700)
 const env={...selection,LANG:'C.UTF-8',PATH:'/usr/bin:/bin',TMPDIR:cwd,DISABLE_AUTOUPDATER:'1',DISABLE_TELEMETRY:'1',DISABLE_ERROR_REPORTING:'1'}
 for(const name of ['HTTPS_PROXY','HTTP_PROXY','NO_PROXY'])if(process.env[name])env[name]=process.env[name]
 try{
  if(engine==='agy'){
    const state=home+'/.gemini/antigravity-cli'
    const settings=existsSync(state+'/settings.json')?JSON.parse(readFileSync(state+'/settings.json','utf8')):{}
    if(Object.keys(settings).some(k=>!['title','trustedWorkspaces','useG1Credits'].includes(k))||
       readdirSync(state).some(name=>/^(hooks|agents|plugins|skills|mcp|config|rules)([._-]|$)/i.test(name)))throw Error()
    env.TMPDIR=cwd
    for(const path of [cwd+'/.agents',cwd+'/.agents/agents']){mkdirSync(path);chmodSync(path,0o700)}
    writeFileSync(cwd+'/.agents/agents/team-text.md',profile,{flag:'wx',mode:0o600})
  }
  const output=await new Promise((resolve,reject)=>{
   const sub=spawn(engine==='agy'?fileURLToPath(new URL('./agy-guard',import.meta.url)):home+'/'+bin,args,{cwd,env,stdio:['pipe','pipe','pipe'],detached:true})
   let body='',failed=false,stderr=''
   sub.stderr.setEncoding('utf8')
   sub.stderr.on('data',part=>{if(stderr.length<8192)stderr+=part.slice(0,8192)})
   sub.once('spawn',()=>observe({stage:'spawn'}))
   const abort=()=>{failed=true;try{process.kill(-sub.pid,'SIGKILL')}catch{}}
   const timer=setTimeout(abort,80000)
   signal.addEventListener('abort',abort,{once:true})
   sub.once('error',()=>{failed=true})
   sub.once('close',code=>{
    signal.removeEventListener('abort',abort);clearTimeout(timer)
    observe({stage:'exit',code,category:/unknown (flag|argument|feature)|invalid (option|value)|unrecognized/i.test(stderr)?'option':/quota|rate limit|out of credit/i.test(stderr)?'quota':/log.?in|please sign/i.test(stderr)?'login':/timeout|network error|timed out/i.test(stderr)?'network':'none'})
    if(failed||code!==0||signal.aborted)reject(Error())
    else resolve(body)
   })
   sub.stdout.setEncoding('utf8')
   sub.stdout.on('data',chunk=>{body+=chunk;if(body.length>262144)abort()})
   sub.stdin.on('error',()=>{})
   const prompt='Respond to the last user in the conversation JSON. Text only, no direct actions or tool use.\n'+JSON.stringify(messages)
   sub.stdin.end((engine==='agy'?JSON.stringify({event:'user',message:{content:prompt}}):prompt)+'\n')
  })
  let text
  if(engine==='agy'){
    const events=output.trim().split('\n').map(line=>JSON.parse(line))
    const init=events[0]?.init, r=events.at(-1)?.result
    observe({stage:'agy',selected:init?.model===model,profile:init?.agent==='team-text',turns:r?.num_turns,success:r?.status==='SUCCESS',eventCount:events.length})
    if(init?.agent!=='team-text'||init.model!==model||r?.status!=='SUCCESS'||r.num_turns!==1||
       events.slice(1,-1).some(e=>!['user_input','agent_response'].includes(e.step_update?.step_type)))throw Error()
    text=r.response
  }else if(engine==='claude'){
    const r=JSON.parse(output)
    observe({stage:'claude',selected:!!r.modelUsage?.[model],turns:r.num_turns,success:!r.is_error,end:r.stop_reason==='end_turn'})
    if(r.is_error!==false||r.stop_reason!=='end_turn'||!r.modelUsage?.[model]||r.num_turns!==1)throw Error()
    text=r.result
  }else{
    const events=output.trim().split('\n').map(line=>JSON.parse(line))
    observe({stage:'codex',ends:events.filter(e=>e.type==='turn.completed').length,final:events.some(e=>e.item?.phase==='final_answer'),events:events.map(e=>[e.type,e.item?.type||'-'].map(s=>/^[a-z_.-]{1,40}$/.test(s)?s:'?').join('/')).slice(0,30)})
    validate(events)
    if(events.filter(e=>e.type==='turn.completed').length!==1)throw Error()
    text=events.findLast(e=>e.item?.type==='agent_message'&&e.item.phase==='final_answer')?.item.text
  }
  if(typeof text!=='string'||!text.trim()||text.length>20000)throw Error()
  return {text,model,effort}
 }finally{rmSync(cwd,{recursive:true,force:true})}
}
