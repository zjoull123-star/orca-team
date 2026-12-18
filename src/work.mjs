// Keep the existing per-member history in the project workbench.
const form=document.getElementById('work-tools')
const {engine,prompt,post,include,fresh,recent}=form.elements
const log=document.getElementById('work-replies')
const note=document.getElementById('work-note')
const status=document.getElementById('work-status')
const draft=document.querySelector('textarea[name="text"]')
const reasons={login:'公司订阅需要更新，请联系管理员。',reserve:'可用额度不足，未使用额外付费。',revoked:'项目权限或登录已变化。',
 model:'此模型暂不可用。',unconfirmed:'未能核实工具状态。',unknown:'结果未确认，请查看私人对话。'}
const vendors={claude:'Anthropic',agy:'Google',codex:'OpenAI'}
const busy=s=>['checking','sending','queued'].includes(s)
let token,thread,posting=false,timer,expired=false
function announce(s=''){status.textContent=s}
function controls(){
 const disabled=posting||expired||!token
 for(const field of [engine,prompt,recent])field.disabled=disabled
 post.disabled=disabled||!prompt.value.trim()
 fresh.disabled=disabled||!thread
 include.disabled=disabled||!draft
 const local=engine.value==='qwen'
 note.textContent=(local?'本地处理。':'发送给 '+vendors[engine.value]+'，仅含输入文字和这段对话的近期问答。')+' 对话仅自己可见，草稿不会自动发送。'
 post.textContent=posting?'处理中…':local?'发送':'发送给 '+vendors[engine.value]
}
function line(title,text){
 const box=document.createElement('div')
 const h=document.createElement('strong')
 h.textContent=title
 const p=document.createElement('p')
 p.textContent=text
 box.append(h,p)
 return box
}
function render(){
 log.replaceChildren()
 log.hidden=!thread
 if(!thread)return
 for(const row of thread.turns){
  if(row.rev>1&&row.rev===thread.contextStart)log.append(line('公司订阅已切换','从这条消息起使用新上下文，之前的对话只留在记录中。'))
  log.append(line('你',row.question))
  if(!busy(row.status))log.append(line(row.model,row.status==='ok'?row.answer:reasons[row.status]||'没有收到答案。'))
 }
 log.scrollTop=log.scrollHeight
}
function clear(){
 if(posting||expired)return
 thread=null;recent.value='';render();controls();announce('下一条将开启新对话。')
}
async function refreshThreads(){
 const {threads}=await api({action:'list'})
 recent.replaceChildren(new Option('新对话',''))
 for(const row of threads)recent.append(new Option(row.title.slice(0,32),row.id))
 recent.value=thread?.id??''
}
recent.onchange=async()=>{
 if(!recent.value)return clear()
 posting=true;controls()
 try{
   const row=await api({action:'load',id:recent.value})
   if(![...engine.options].some(o=>o.value===row.engine))throw Error()
   engine.value=row.engine
   await watch(row.id)
 }catch(e){error(e)}
}
fresh.onclick=clear
engine.onchange=clear
prompt.oninput=controls
include.onclick=()=>{
 const text=[prompt.value,draft.value].filter(Boolean).join('\n')
 if(!draft.value.trim())return announce('草稿是空的。')
 if(text.length>4000)return announce('超过 4000 字符。请选取需要的部分粘贴到消息中。')
 prompt.value=text;prompt.focus();controls()
 announce('请检查插入的文字，点击发送后才会提交。')
}
async function api(body){
 const headers={'x-gbos-cli':body?token:'workspace'}
 if(body)headers['content-type']='application/json'
 const response=await fetch(body?'/workspace/api':'/workspace/work.json',{
  method:body?'POST':'GET',body:body?JSON.stringify(body):undefined,
  credentials:'same-origin',cache:'no-store',headers,redirect:'error',signal:AbortSignal.timeout(12000)})
 if(!response.ok)throw Object.assign(Error('unavailable'),{status:response.status})
 return response.json()
}
function error(e){
 posting=false
 if(e.status===403){expired=true;thread=null;render()}
 const states={403:'登录或编辑权限已变化，请保留输入并从团队门户重新进入。',404:'此对话已删除，请新建对话。',409:'对话已更新，请重新打开私人对话核对。',428:'当前服务未连接订阅，请联系公司管理员或选择本地 Qwen。',429:'有一条消息正在处理，请稍后再试。',422:'文字或会话已达上限，请缩短输入或新建对话。'}
 announce(states[e.status]??'没有收到确认，未自动重发。请查看私人对话。')
 if(!e.status||[404,409].includes(e.status))thread=null
 controls()
}
async function watch(id){
 try{
  const updated=await api({action:'load',id})
  if(updated.engine!==engine.value||!updated.turns?.length)throw Error()
  thread=updated;render()
  const last=thread.turns.at(-1)
  posting=busy(last.status)
  const state={checking:'核对可用额度…',queued:'排队中…',sending:'等待回复…',ok:'已保存到私人对话。'}
  announce(state[last.status]??reasons[last.status]??'请查看私人对话。')
  controls()
  if(posting)timer=setTimeout(()=>watch(id),1300)
  else if(![...recent.options].some(o=>o.value===id))await refreshThreads()
 }catch(e){error(e)}
}
form.onsubmit=async event=>{
 event.preventDefault()
 if(post.disabled||posting||!token)return
 const question=prompt.value.trim()
 if(!question)return
 posting=true;controls();announce('正在提交…')
 try{
  const ack=await api({action:'send',engine:engine.value,external:engine.value!=='qwen',
    id:thread?.id??crypto.randomUUID(),rev:thread?.rev??0,ticket:crypto.randomUUID(),question})
  prompt.value=''
  await watch(ack.id)
 }catch(e){error(e)}
}
window.addEventListener('pagehide',()=>clearTimeout(timer))
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
try{
 const data=await api()
 for(const choice of [...engine.options])if(!data.enabled.includes(choice.value))choice.remove()
 if(!engine.options.length)throw Error()
 token=data.token;await refreshThreads();announce();controls()
}catch{announce('需要有效的项目编辑权限，请从团队门户重新进入。')}
