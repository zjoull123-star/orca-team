// Company admin only. Reuse the runtime and native sign-in client state machine.
import {HostAccountSignInRun} from '../native/upstream/src/shared/agent-accounts/host-account-sign-in-run.ts'
import {isHostAccountSignInPage} from '../native/upstream/src/shared/agent-accounts/host-account-sign-in-types.ts'
// Nothing about sign-in is written to Web Storage, query strings or telemetry.
const get=s=>document.querySelector(s)
const roster=get('#providers'),status=get('#status'),dialog=get('dialog')
const stage=get('.stage'),feedback=get('.feedback')
const providers={claude:'Claude Code',codex:'Codex',antigravity:'Antigravity'}
const target={runtime:'host'}
const names={claude:'Claude',codex:'Codex'}
const el=(tag,text,css)=>{
 const e=document.createElement(tag)
 if(css)e.className=css
 if(text)e.textContent=text
 return e
}
function button(text,click,css=''){
 const b=el('button',text,css)
 b.type='button';b.onclick=click
 return b
}
const setStatus=(node,text,warn=false)=>{node.textContent=text;node.classList.toggle('warn',warn)}
function message(e){
 return ({403:'登录已过期或项目权限已变化，请从团队工作台重新进入。',
  409:'正在使用该账号或操作未完成。请先检查所选账号，再重试。',422:'提交的内容无效，请检查后重试。',
  429:'请稍后再试。'})[e.status]||'暂时无法确认结果，请刷新查看。没有自动重试。'
}
async function rpc(method,params={},signal){
 const response=await fetch('/admin/subscriptions/api',{method:'POST',credentials:'same-origin',cache:'no-store',redirect:'error',
   headers:{'Content-Type':'application/json','X-Orca-Accounts':'company-admin'},
   body:JSON.stringify({method:'accounts.'+method,params}),signal:signal??AbortSignal.timeout(93000)})
 if(!response.ok)throw Object.assign(Error('request failed'),{status:response.status})
 return response.json()
}
let writing=false,last=0,login=null,signature=''
function disable(value){
 writing=value
 for(const b of roster.querySelectorAll('button'))b.disabled=value
}
function open(title,...nodes){
 get('#title').textContent=title
 stage.replaceChildren(...nodes);setStatus(feedback,'')
 if(!dialog.open)dialog.showModal()
}
function cancel(){
 const f=login
 login=null
 if(f){
   f.cancel.abort()
   if(f.run)void f.run.cancel().catch(()=>{})
   else if(f.id)void rpc('antigravityChatSignInCancel',{flowId:f.id}).catch(()=>{})
 }
 dialog.close()
 stage.replaceChildren()
 setStatus(feedback,'')
}
get('.close').onclick=cancel
dialog.oncancel=e=>{e.preventDefault();cancel()}
async function mutate(name,params,success){
 if(writing)return
 disable(true)
 if(dialog.open)setStatus(feedback,'正在处理…')
 else setStatus(status,'正在处理…')
 try{
   await rpc(name,params)
   cancel()
   await refresh(null,success)
 }catch(e){setStatus(dialog.open?feedback:status,message(e),true)}
 finally{disable(false)}
}
function op(kind,act,accountId,extra={}){
 const agy=kind==='antigravity'
 const method=agy?'antigravity'+act[0].toUpperCase()+act.slice(1):act+names[kind]
 return [method,{...(agy?{target}:{}),accountId,...extra}]
}
function changeName(kind,row){
 const edit=el('input');edit.value=row.displayName||'';edit.placeholder=row.email||providers[kind]
 edit.maxLength=60;edit.autocomplete='off';edit.setAttribute('aria-label','显示名称')
 const apply=button('保存',()=>mutate(...op(kind,'rename',row.id,{displayName:edit.value.trim()||null}),'名称已更新。'),'primary')
 edit.onkeydown=e=>{if(e.key==='Enter'&&!e.isComposing)apply.click()}
 open('重命名账号',el('p','只更改显示名称。清空可恢复原名称。'),edit,apply)
 edit.focus()
}
function remove(kind,row){
 open('移除账号',el('p','从公司管理后台移除「'+(row.displayName||row.email||providers[kind])+'」？成员将无法继续使用这一登录。厂商订阅和已有对话保留。'),
  button('确认移除',()=>mutate(...op(kind,'remove',row.id),'账号已移除，请核对当前选择。'),'danger'))
}
function switchTo(kind,id){
 if(id===null)return choose(kind,'default')
 void mutate(...op(kind,'select',id),'已切换 '+providers[kind]+'。之后的请求使用新选择。')
}
function identity(kind,row,selected,detail,defaultRow=false){
 const wrap=el('div','','line'),info=el('div','','identity'),actions=el('div','','buttons')
 const title=el('strong',row.displayName||row.email||providers[kind]+' 账号')
 info.append(title)
 if(selected)info.append(el('span','当前','badge'))
 const meta=[row.displayName&&row.email,row.workspaceLabel||row.organizationName,detail].filter(Boolean).join(' · ')
 if(meta)info.append(el('div',meta,'meta'))
 if(!selected)actions.append(button('切换',()=>switchTo(kind,row.id)))
 if(!defaultRow){
   actions.append(button('重命名',()=>changeName(kind,row)))
   if(kind!=='antigravity')actions.append(button('重新登录',()=>start(kind,row.id)))
   actions.append(button('移除',()=>remove(kind,row),'danger'))
 }
 wrap.append(info);if(actions.childElementCount)wrap.append(actions)
 return wrap
}
function usage(kind,data,enabled){
 const box=el('div','','usage'),list=el('div','','meta')
 const values=[['5 小时',data?.session],['本周',data?.weekly],...(data?.buckets||[]).slice(0,5).map(b=>[b.name,b])]
 if(data?.status==='ok')for(const [label,w] of values){
   if(!Number.isFinite(w?.usedPercent))continue
   const percent=Math.min(100,Math.max(0,Math.floor(100-w.usedPercent)))
   const meter=el('meter')
   meter.min=0;meter.max=100;meter.value=percent;meter.setAttribute('aria-label',label+'剩余')
   const reset=Number.isFinite(w.resetsAt)&&w.resetsAt>Date.now()?'，'+new Date(w.resetsAt).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})+' 重置':''
   list.append(el('div',label+' 剩余 '+percent+'%'+reset),meter)
 }
 if(!list.childElementCount)list.textContent=data?.status&&data.status!=='ok'?'暂时没有可确认的额度数据。':'可手动刷新当前订阅额度。'
 box.append(list)
 if(enabled)box.append(button('刷新额度',()=>refresh(kind)))
 return box
}
function choose(kind,mode){
 const engine=kind==='antigravity'?'agy':kind
 const disable=mode==='off'
 open(disable?'停用 '+providers[kind]:'使用系统默认账号',
   el('p',disable?'暂停所有成员通过 '+providers[kind]+' 发起的新请求。保留已添加的账号，之后可以切换回来。':'之后的请求会通过服务器原有的 '+providers[kind]+' 登录发送。'),
   button(disable?'确认停用':'确认切换',()=>mutate('companySelect',{engine,mode},disable?'已停用，账号仍然保留。':'已选用系统默认账号。'),disable?'danger':'primary'))
}
function defaultUsage(engine){
 const box=el('div','','usage'),info=el('div','使用时核对订阅状态和额度。','meta')
 const check=button('刷新额度',async()=>{
   disable(true)
   info.textContent='正在读取额度…'
   try{
     const result=await rpc('companyUsage',{engine})
     info.textContent=result.available?'当前最低剩余额度 '+result.remaining+'%':result.reason==='login'?'登录已失效，请添加账号。':
        result.reason==='reserve'?'可用额度不足，已暂停发送。':'暂时无法确认剩余额度。'
   }catch(e){info.textContent=message(e)}
   finally{disable(false)}
 })
 box.append(info,check)
 return box
}
function section(kind,state,limits,company){
 const agy=kind==='antigravity'
 const box=el('section'),header=el('header'),logo=el('div','','logo')
 box.id=kind
 logo.append(el('span',({claude:'✳',codex:'›_',antigravity:'✦'})[kind]),el('h2',providers[kind]))
 const add=button('＋ 添加账号',()=>start(kind),'primary')
 add.setAttribute('aria-label','添加 '+providers[kind]+' 账号')
 header.append(logo,add);box.append(header)
 if(!state){
   box.append(el('p','暂时无法读取该服务的账号。','line'))
   return box
 }
 const engine=agy?'agy':kind
 const policy=company[engine]
 const active=state.selectedAccountId||state.activeAccountId||null
 const system=kind==='codex'?state.systemDefault?.authKind==='oauth':kind==='claude'?
    !state.systemDefaultNeedsSignIn&&!!state.systemDefaultEmail:!!state.currentAccount
 const inherited=policy.mode==='default'||(policy.mode==='initial'&&!active&&!system)
 const off=policy.mode==='off'
 const entries=state.accounts||[]
 box.append(identity(kind,{id:null,displayName:'系统默认'},inherited,'服务器原有的 '+providers[kind]+' 登录',true))
 for(const entry of entries)box.append(identity(kind,entry,!off&&!inherited&&active===entry.id,entry.needsSignIn?'需要重新登录':''))
 if(agy&&state.currentAccount&&!state.activeAccountId)box.append(button('保存当前登录',()=>mutate('antigravityAddCurrent',target,'已保存当前账号。')))
 if(policy.signing)box.append(el('p','正在登录，请在发起登录的设备上完成。','line'))
 else if(off)box.append(el('p','已停用。选择一个账号即可恢复。','line'))
 else if(inherited)box.append(defaultUsage(engine))
 else if(active||system)box.append(usage(kind,limits,true))
 else box.append(el('p','没有可用账号，请添加或切换账号。','line'))
 if(!off){
   const line=el('div','','line')
   line.append(el('div',agy?'agy · Gemini':kind==='codex'?'OpenAI · ChatGPT':'Anthropic · Claude','meta'),
     button('停用服务',()=>choose(kind,'off')))
   box.append(line)
 }
 return box
}
async function refresh(provider=null,success=''){
 const id=++last
 if(provider){disable(true);setStatus(status,'正在读取 '+providers[provider]+' 额度…')}
 try{
  const snap=await rpc('list',provider?{refreshProvider:provider}:{})
  const agy=await rpc('antigravityList',target).catch(()=>null)
  if(id!==last)return
  const key=JSON.stringify([snap.claude,snap.codex,agy,...Object.keys(providers).map(k=>snap.rateLimits?.[k]),snap.company])
  if(key!==signature){
   const sections=Object.keys(providers).map(k=>section(k,k==='antigravity'?agy:snap[k],snap.rateLimits?.[k],snap.company))
   roster.replaceChildren(...sections);signature=key
  }
  roster.setAttribute('aria-busy','false')
  setStatus(status,success||(provider?'已请求更新额度。':''))
 }catch(e){
   if(id!==last)return
   if(e.status===403){roster.replaceChildren();signature='';cancel()}
   setStatus(status,message(e),true)
   status.append(' ',button('刷新',()=>refresh()))
 }finally{if(provider)disable(false)}
}
function promptFor(f,url,code,needsInput){
 const parsed=new URL(url)
 const allowed=f.agy?parsed.hostname==='accounts.google.com':isHostAccountSignInPage(f.kind,url)
 if(!allowed||parsed.protocol!=='https:'||parsed.port||parsed.username||parsed.password)throw Error()
 const link=el('a','打开 '+providers[f.kind]+' 登录页 ↗','open')
 link.href=parsed.href;link.target='_blank';link.rel='noopener noreferrer';link.referrerPolicy='no-referrer'
 const nodes=[link]
 if(code)nodes.push(el('p','只在刚打开的 OpenAI 页面输入以下一次性代码。'),el('code',code))
 if(needsInput){
   const input=el('input')
   input.type='password';input.autocomplete='off';input.spellcheck=false;input.maxLength=f.agy?8192:4096
   input.placeholder=f.agy?'粘贴 Google 授权码或回调地址':'粘贴授权码'
   input.setAttribute('aria-label',input.placeholder)
   const send=button('完成登录',async()=>{
     if(f!==login||!input.value.trim())return
     input.disabled=send.disabled=true
     const value=input.value.trim();input.value=''
     setStatus(feedback,'正在验证…')
     try{
       if(f.agy)await rpc('antigravityChatSignInComplete',{flowId:f.id,callbackUrl:value})
       else await f.run.submitCode(value)
     }catch(e){if(login===f){setStatus(feedback,message(e),true);send.disabled=input.disabled=false}}
   },'primary')
   input.onkeydown=e=>{if(e.key==='Enter')send.click()}
   nodes.push(el('p',f.agy?'在 Google 授权后，粘贴 Antigravity 显示的授权码，或授权完成后的完整回调地址。':'在 Claude 授权后，将厂商显示的授权码粘贴到这里。'),input,send)
 }
 nodes.push(button('取消登录',cancel))
 open('登录 '+providers[f.kind],...nodes)
}
async function start(kind,accountId){
 if(login||writing)return
 const f=login={kind,agy:kind==='antigravity',id:null,cancel:new AbortController()}
 const title='登录 '+providers[kind]
 const stop=()=>button('取消登录',cancel)
 open(title,el('p','正在启动登录…'),stop())
 try{
   if(!f.agy){
     let phase=''
     f.run=new HostAccountSignInRun(kind,accountId,{
       start:p=>rpc('hostSignInStart',p),
       wait:(p,timeoutMs)=>rpc('hostSignInWait',p,AbortSignal.timeout(timeoutMs)),
       submitCode:p=>rpc('hostSignInSubmitCode',p),
       cancel:p=>rpc('hostSignInCancel',p),
       isLostAnswer:e=>['TimeoutError','AbortError'].includes(e?.name),
       failureText:()=>'登录未完成',cancelledText:'已取消'
     },()=>{
        const current=f.run.status
        if(f!==login||!current||current.phase===phase)return
        f.id=current.flowId;phase=current.phase
        if(phase==='waiting')promptFor(f,current.prompt.url,current.prompt.userCode,current.prompt.needsCode)
        if(phase==='verifying')open(title,el('p','正在核对账号…'),stop())
     })
     await f.run.run()
   }else{
     const initial=await rpc('antigravityChatSignInStart',{intent:'changeAccount'})
     f.id=initial.flowId
     if(f!==login){
       if(f.id)await rpc('antigravityChatSignInCancel',{flowId:f.id})
       return
     }
     let current=initial.status?.flow,prior=''
     while(f===login){
       if(current?.flowId!==f.id&&current)throw Error()
       const phase=current?.phase
       if(phase==='signedIn')break
       if(['cancelled','expired','failed'].includes(phase))throw Error()
       if(phase==='waiting'&&prior!==phase)promptFor(f,current.url,null,true)
       if(phase==='verifying'&&prior!==phase)open(title,el('p','正在核对账号…'),stop())
       prior=phase
       await new Promise(resolve=>setTimeout(resolve,1150))
       if(f!==login)return
       current=(await rpc('antigravityChatSignInStatus',{},f.cancel.signal)).flow
     }
   }
   if(f===login){
     login=null;cancel()
     await refresh(null,providers[kind]+' 登录成功，请核对公司当前使用的账号。')
   }
 }catch(e){
   if(f===login)open(title,el('p',message(e)),stop())
 }
}
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
window.addEventListener('pagehide',()=>{cancel();roster.replaceChildren()})
window.addEventListener('focus',()=>{if(!dialog.open&&!writing)void refresh()})
await refresh()
