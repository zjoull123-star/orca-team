import {operate,proposal} from './actions'
type Msg={role:'user'|'assistant',content:string}
type Thread={plan?:boolean,task?:any,report?:string,engine:string,id:string,bot:string,label:string,rev:number,loaded:boolean,title:string,messages:Msg[],draft:string,error:string,busy:boolean}
const make=():Thread =>({engine:"local",id:crypto.randomUUID(),bot:'',label:'Qwen4 35B',rev:0,loaded:true,title:"新会话",messages:[],draft:"",error:"",busy:false})
const el=(tag:string,text:string)=>{const e=document.createElement(tag);e.textContent=text;return e}
export function mountDesk(bar:HTMLElement,remote:any){
 const box=document.createElement('dialog')
 box.id='desk'
 box.setAttribute('aria-label','桌面会话')
 box.innerHTML=`<aside><div class="brand">Orca Team<button id="fold" aria-label="收起侧栏">×</button></div><button id="new">＋　新会话</button><button id="bots">◈　Bot 列表</button><small>历史会话</small><nav></nav><button id="remove">删除当前会话</button><button id="home">工作区管理 ↗</button></aside>
 <main><header><button id="menu" aria-label="会话列表">☰</button><b>个人会话</b><button id="bot">Bot</button><button id="close">返回</button></header>
 <div id="engines" hidden><select aria-label="选择会话模型"><option value="">切换模型并新建会话</option><option value="local">Qwen4 35B · 本地</option></select><span></span></div><section role="log"></section><label id="toolmode" hidden><input type="checkbox"> 工作区操作 · 逐次确认</label><div role="status"></div><form><textarea rows="2" maxlength="4000" aria-label="提问" placeholder="给 Qwen 发消息…" required></textarea><button>发送</button></form><footer>Qwen4 35B · 仅处理文字，不读取文件 · 会话保存在 681f</footer></main>
 <article hidden><header><strong>Bot</strong><button id="dismiss">关闭</button></header><small>内置助手</small><button id="qwen">Qwen4 35B　开始对话 →</button><div id="external"></div><details><summary>＋ 创建 Bot</summary><form id="createBot"><input aria-label="Bot 名称" placeholder="Bot 名称" required maxlength="32"><textarea aria-label="Bot 职责" placeholder="用一句话描述它的职责" rows="3" required maxlength="120"></textarea><button>创建并对话</button><output></output></form></details><small>当前工作台的 Bot · 本地 Qwen 文字模式</small><div id="list"></div><button id="refresh">刷新列表</button></article>`
 document.body.append(box)
 const q=(s:string)=>box.querySelector(s) as HTMLElement
 const form=box.querySelector("form")!,input=box.querySelector("textarea")!,log=q('section'),notice=q('[role=status]'),send=form.querySelector('button')!
 // Expo commits its own history entry after the bridge location callback.
 // Keep internal paths out of HTTP requests and preserve its navigation state.
 const push=history.pushState,replace=history.replaceState
 let bookmark=""
 function wrap(original:History["replaceState"]):History["replaceState"]{
   return function(data,unused,url){
     if(url!=null){
       const target=new URL(url,location.href)
       if(target.origin===location.origin && target.pathname.startsWith("/h/team/session/")){
         return original.call(history,{...data,teamDesk:bookmark},unused,"/web-index.html")
       }
     }
     return original.call(history,data,unused,url)
   }
 }
 history.pushState=wrap(push)
 history.replaceState=wrap(replace)
 let nav=0
 function canonical(id:string){
   bookmark=id
   replace.call(history,{...history.state,teamDesk:id},"","/web-index.html")
 }
 const sessions=new Map<string,Thread[]>()
 const stop=new AbortController()
 let key='',thread=make(),alive=true,online=true,seq=0,page='',title="工作台会话"
 function open(){if(!box.open)box.showModal()}
 function hideBots(){q('article').hidden=true;seq++}
 function fold(){box.classList.remove("expanded")}
 const mode=q('#toolmode input') as HTMLInputElement
 mode.onchange=()=>{thread.plan=mode.checked;render()}
 let promptBox:HTMLDialogElement|null=null
 function invalidate(){
   nav++;thread.task=null
   promptBox?.close('cancel')
 }
 function leaveThread(){
   if(thread.task&&!window.confirm('切换将取消尚未确认的操作，继续吗？'))return false
   invalidate()
   return true
 }
 function approve(content:string){
   const epoch=nav,owner=thread
   const d=document.createElement('dialog')
   d.style.cssText='width:min(90vw,620px);max-height:85dvh;border:0;border-radius:14px'
   const pre=el('pre',content);pre.style.cssText='white-space:pre-wrap;overflow-wrap:anywhere;max-height:55dvh;overflow:auto'
   const yes=el('button','确认写入'),no=el('button','取消')
   d.append(el('strong',title),pre,no,yes);document.body.append(d)
   return new Promise<boolean>(resolve=>{
    promptBox=d
    d.onclose=()=>{if(promptBox===d)promptBox=null;d.remove();resolve(d.returnValue==='yes'&&nav===epoch&&thread===owner&&alive&&online&&box.open)}
    yes.onclick=()=>d.close('yes');no.onclick=()=>d.close();d.showModal()
   })
 }
 const picker=q('#engines select') as HTMLSelectElement
 const labels=new Map([['local','Qwen4 35B']])
 picker.onchange=()=>{
   const id=picker.value;picker.value=''
   if(!online||!alive||!labels.has(id))return
   fresh('',labels.get(id)!,id)
 }
 let tools=false
 function render(){
   q('b').textContent=thread.bot||thread.engine!=="local"?thread.label:title
   input.placeholder="给 "+thread.label+" 发消息…"
   q('#remove').hidden=!thread.rev||thread.busy
   q('footer').textContent=(thread.bot?thread.label+" · ":"")+(thread.engine==="local"?"Qwen4 35B":thread.label+" · 指令外发")+" · 仅文字 · 会话保存在 681f"

   picker.disabled=!online||thread.busy
   q('#engines span').textContent=thread.engine==='local'?'本地':'外发本会话文字'
   q('footer').textContent+=(thread.plan?' · 操作需确认，结果不自动发给模型':' · 切换模型会新建对话')
   input.value=thread.draft
   log.replaceChildren()
   if(!thread.messages.length){
     const empty=el('div',''); empty.className='empty'
     empty.append(el('small','ORCA TEAM   /   '+(thread.engine==='local'?'Qwen4 35B':thread.label)),el('h2','今天想聊些什么？'),el('p','从一个问题开始，或打开 Bot 列表。'))
     log.append(empty)
   }
   for(const msg of thread.messages){
     const block=el('div','');block.className=msg.role
     block.append(el('small',msg.role==='user'?'你':thread.label),el('p',msg.content));log.append(block)
   }
   q('#toolmode').hidden=!tools||!key
   q('#toolmode').lastChild!.textContent=thread.engine==='local'?' 工作区操作 · 逐次确认':' 工作区操作 · 指令发往外部，结果留在本页'
   mode.checked=!!thread.plan
   mode.disabled=thread.busy
   if(thread.plan)input.placeholder="例如：新建 hello.txt，写入你好"
   if(thread.task&&thread.plan&&key&&online&&!thread.busy){
     const a=thread.task,t=thread,scope=key
     const run=el('button',({run:'确认执行 ',write:'预览写入 ',list:'列出目录 ',read:'读取文件 '} as any)[a.op]+(a.command||a.path||'当前目录'))
     run.onclick=async()=>{
       const epoch=nav;const current=()=>alive&&online&&nav===epoch&&key===scope&&thread===t&&box.open
       if(!current()||t.busy||t.task!==a||!t.plan)return
       t.task=null;t.busy=true;t.error='';render()
       try{t.report=await operate(remote,scope,a,current,approve)}
       catch(e:any){t.error=e.message||'操作未完成，请检查文件。'}
       finally{t.busy=false;if(alive&&thread===t)render()}
     }
     log.append(run)
   }
   if(thread.report){
     log.append(el('small','工作区结果 · 仅本页可见'),el('p',thread.report))
     const copy=el('button','填入输入框，检查后再发送')
     copy.onclick=()=>{thread.draft=input.value=thread.report!.slice(0,4000);input.focus()}
     copy.disabled=!!thread.draft||thread.busy
     if(thread.engine==='local')log.append(copy)
     else log.append(el('small','文件和终端结果不会自动发送给外部模型。'))
   }
   notice.textContent=!online?"连接已中断":thread.busy?(thread.loaded?"处理中…":"正在读取会话…"):thread.error
   send.disabled=input.disabled=!online||thread.busy||!thread.loaded
   q('nav').replaceChildren()
   for(const item of sessions.get(key)??[]){
     const btn=el("button",(item.bot||item.engine!=="local"?item.label+" · ":"")+item.title)
     btn.setAttribute('aria-current',String(item===thread))
     btn.onclick=()=>{choose(item)}
     q('nav').append(btn)
   }
   log.scrollTop=log.scrollHeight
 }
 async function api(body:any){
   const r=await fetch('/team/chat',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify({space:key||"lobby",...body}),redirect:'error',signal:stop.signal})
   if(!r.ok)throw Error(r.status===409?'此会话已变化，请刷新后重试。':r.status===422?'已达到会话上限，请新建会话或删除旧记录。':r.status===403?'请重新进入工作台。':r.status===429?'助手忙，请稍后再试。':'请求未完成，请稍后重试。')
   return r.json()
 }
 async function choose(t:Thread){
   if(thread!==t&&!leaveThread())return
   thread=t;fold();render()
   if(t.loaded||t.busy)return
   t.busy=true;t.error='';render()
   try{
    const result=await api({action:'load',id:t.id})
    t.messages=result.messages;t.rev=result.rev;t.loaded=true
   }catch{t.error='读取失败，请点侧栏会话重试。'}
   finally{t.busy=false;if(alive&&thread===t)render()}
 }
 const initialized=new Set<string>()
 async function restore(){
   const scope=key,rows=sessions.get(scope)!
   if(initialized.has(scope)){if(!thread.loaded)void choose(thread);return}
   initialized.add(scope)
   try{
     const list=await api({action:'list'})
     if(!alive)return
     for(const row of list)if(!rows.some(t=>t.id===row.id))rows.push({...make(),...row,label:!row.bot&&row.engine==="local"?"Qwen4 35B":row.label,loaded:false})
     if(rows.length>1&&!rows[0].busy&&!rows[0].draft&&!rows[0].rev&&!rows[0].bot&&rows[0].engine==='local'&&rows[0].title==='新会话'){
       const blank=rows.shift()
       if(key===scope&&thread===blank)void choose(rows[0])
     }
     if(key===scope)render()
   }catch{initialized.delete(scope);if(key===scope)notice.textContent='历史暂不可用，请重新打开。'}
 }
 function select(id:string,name:string){
   key=id;title=name
   if(!sessions.has(id))sessions.set(id,[make()])
   thread=sessions.get(id)![0]
   box.close();fold();hideBots();render()
 }
 function fresh(bot='',label='Qwen4 35B',engine='local'){
   const rows=sessions.get(key)!
   if(!thread.loaded||thread.messages.length||thread.task||thread.report||thread.rev||thread.draft||thread.busy||thread.bot!==bot||thread.engine!==engine){if(!leaveThread())return;thread={...make(),bot,label,engine};rows.unshift(thread)}
   hideBots();fold();render();input.focus();return true
 }
 let deleting:Thread|null=null
 q('#remove').onclick=async()=>{
   const t=thread,rows=sessions.get(key)!
   if(!t.rev||t.busy)return
   if(deleting!==t){
    deleting=t;q('#remove').textContent="再次点击确认删除"
    setTimeout(()=>{deleting=null;q('#remove').textContent="删除当前会话"},4000);return
   }
   deleting=null;q('#remove').textContent="删除当前会话";t.busy=true;render()
   try{
     await api({action:"delete",id:t.id,rev:t.rev})
     rows.splice(rows.indexOf(t),1)
     if(!rows.length)rows.push(make())
     if(alive&&thread===t)void choose(rows[0])
   }catch{t.error="删除失败，请重新打开后核对。"}
   finally{t.busy=false;if(alive&&thread===t)render()}
 }
 const creator=box.querySelector<HTMLFormElement>('#createBot')!
 const createBtn=creator.querySelector("button")!
 creator.onsubmit=async e=>{
   e.preventDefault()
   if(!online||!alive||createBtn.disabled)return
   const name=creator.querySelector('input')!.value.trim(),purpose=creator.querySelector('textarea')!.value.trim()
   const status=creator.querySelector('output')!
   if(!name||!purpose||/[\r\n]/.test(purpose)){status.textContent="请填写名称和单行职责。";return}
   const scope=key,n=seq
   createBtn.disabled=true;status.textContent="创建中…"
   try{
    const r=await remote.call("bots.create",{name,seed:{purpose}},{timeoutMs:20000})
    const b=r.result?.bot
    if(!r.ok||!b?.id)throw Error()
    creator.reset();status.textContent="已创建";q("details").removeAttribute("open")
    if(alive&&online&&key===scope&&seq===n)fresh(b.id,b.name)
   }catch{status.textContent="未确认创建，请先刷新列表，检查名称或权限。"}
   finally{createBtn.disabled=false}
 }
 async function profile(id:string){
   const r=await remote.call("bots.roster",{withoutChats:true},{timeoutMs:8000})
   const b=r.result?.bots?.find((b:any)=>b.id===id&&!b.server)
   if(!r.ok||!b||b.paused)throw Error()
   return String(b.specialty||b.name).slice(0,500)
 }
 let providersLoaded=false
 async function providers(){
   if(providersLoaded)return
   try{
     const names=await api({action:'providers'})
     if(!alive||providersLoaded||!Array.isArray(names))return
     providersLoaded=true;tools=names.length>0;q('#engines').hidden=!tools;render()
     const area=q('#external')
     if(names.length)area.append(el('small','外部 CLI · 开启独立文字会话，仅发送该会话内容。请勿输入敏感信息。'))
     for(const [id,label] of [['claude','Claude Sonnet 5.5'],['codex','Codex GPT-6.2 Sol'],['astra','GPT-6.3 Astra'],['agy','agy · Gemini 4 Neon']]){
       if(!names.includes(id))continue
       labels.set(id,label)
       picker.add(new Option(label,id))
       const btn=el('button',label+'　新对话 →')
       btn.onclick=()=>fresh('',label,id)
       area.append(btn)
     }
   }catch{}
 }
 async function bots(){
   void providers()
   if(!online)return
   open();fold();q('article').hidden=false
   const list=q('#list'),n=++seq
   list.textContent='读取中…'
   try{
     const r=await remote.call("bots.list",undefined,{timeoutMs:8000})
     if(!alive||seq!==n||!online)return
     if(!r.ok||!Array.isArray(r.result?.bots))throw Error()
     list.replaceChildren()
     if(r.result.botsEnabled===false){list.textContent="此工作台未启用 Bot。";return}
     if(!r.result.bots.length){list.textContent="当前工作台暂无 Bot。点击上方「创建 Bot」添加。";return}
     for(const b of r.result.bots){
       const row=el('p','')
       row.append(el('strong',b.name),el('small',b.paused?'已暂停':'已登记'))
       const use=document.createElement("button")
       use.textContent="开始对话";use.disabled=!!b.paused
       use.onclick=()=>fresh(b.id,b.name)
       row.append(use);list.append(row)
     }
   }catch{if(alive&&seq===n)list.textContent='读取失败，请重新连接后重试。'}
 }
 const chatButton=el('button','模型与工具')
 chatButton.hidden=true;
 chatButton.onclick=()=>{hideBots();open();render();void restore();void providers()}
 q('#bot').onclick=q('#bots').onclick=q('#refresh').onclick=bots
 q('#dismiss').onclick=hideBots
 q('#new').onclick=q('#qwen').onclick=()=>fresh()
 q('#fold').onclick=fold
 q('#menu').onclick=()=>box.classList.toggle('expanded')
 q('#close').onclick=()=>{canonical('');box.close()}
 q('#home').onclick=()=>{if(!page){box.close();return}if(q("#home").textContent==="确认返回，草稿不保存"){canonical("");location.reload()}else{q("#home").textContent="确认返回，草稿不保存";setTimeout(()=>q("#home").textContent="工作区管理 ↗",5000)}}
 box.oncancel=e=>{if(!q('article').hidden){e.preventDefault();hideBots()}else if(box.classList.contains('expanded')){e.preventDefault();fold()}}
 input.oninput=()=>{thread.draft=input.value}
 input.onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing&&matchMedia('(pointer:fine)').matches){e.preventDefault();form.requestSubmit()}}
 form.onsubmit=async e=>{
   e.preventDefault()
   const t=thread,content=input.value.trim()
   if(!online||!alive||!content||t.busy||!t.loaded)return
   if(!t.messages.length)t.title=content.slice(0,32)
   const plan=!!(t.plan&&key&&tools);t.report='';t.task=null
   t.busy=true;t.draft='';t.error='';t.messages.push({role:'user',content});render()
   const scope=key,epoch=nav
   try{
     let purpose=''
     if(t.bot){
       try{purpose=await profile(t.bot)}catch{t.error='Bot 已暂停、不可用或无法读取，请刷新列表。';throw Error()}
     }
     if(!online||!alive||key!==scope)throw Error()
     const result=await api({action:'send',plan,engine:t.engine,external:t.engine!=='local',id:t.id,bot:t.bot,label:t.label,rev:t.rev,question:content,purpose}).catch(e=>{t.error=e.message;throw e})
     t.rev++
     if(!alive||typeof result.text!=='string')throw Error()
     t.messages.push({role:'assistant',content:result.text})
     if(plan&&epoch===nav&&online&&scope===key){t.task=proposal(result.text);if(!t.task)t.error='没有可确认的操作。可列目录、读写文本或执行 pwd、ls、git status、git diff --stat、node --version、python3 --version。'}
   }catch{t.messages.pop();t.draft=content;t.error||='对话中断，请重试。'}
   finally{t.busy=false;if(alive&&thread===t)render()}
 }
 sessions.set('',[thread])
 return {
  async hostChoices(scope:string){
    if(!alive||!online||scope!==key)return []
    await providers()
    if(!alive||!online||scope!==key||!providersLoaded)return null
    return [...labels].filter(([id])=>id!=='local')
  },
  openHost(scope:string,id:string){
    if(!alive||!online||scope!==key||!providersLoaded||id==='local'||!labels.has(id))return
    if(!fresh('',labels.get(id)!,id))return
    open();input.focus();void restore()
  },
  openLegacy(){if(online&&alive)chatButton.click()},
  route(href:string){
   if(!alive)return
   const match=/^\/h\/team\/session\/([^/?#]+)/.exec(href)
   if(!match){
     if(page){invalidate();page='';canonical('');box.close();fold();hideBots();key='';title='工作台会话';thread=sessions.get('')![0];render()}
     return
   }
   let id
   try{id=encodeURIComponent(decodeURIComponent(match[1]))}catch{return}
   canonical(id)
   if(page===id)return
   invalidate();page=id
   select(id,"工作区会话")
   try{remote.call("worktree.show",{worktree:"id:"+decodeURIComponent(id)}).then((r:any)=>{
    if(alive&&online&&page===id&&r.ok&&r.result?.worktree?.displayName){title=r.result.worktree.displayName;if(!thread.bot&&thread.engine==="local")q('b').textContent=title}
   }).catch(()=>{})}catch{}
  },
  connected(value:boolean){online=value;if(!online){invalidate();hideBots();for(const rows of sessions.values())for(const t of rows)t.task=null};if(alive)render()},
  dispose(){invalidate();history.pushState=push;history.replaceState=replace;alive=false;stop.abort();sessions.clear();box.remove();chatButton.remove()}
 }
}
const style=document.createElement('style')
style.textContent=`
#desk{width:100%;height:100dvh;max-width:none;max-height:none;margin:0;padding:0;border:0;color:#182a42;background:#fff;font:16px/1.5 system-ui}
#desk[open]{display:flex}#desk *{box-sizing:border-box}
#desk #engines:not([hidden]){display:flex;align-items:center;gap:8px;padding:8px 12px;background:#f1f6fc}
#desk #engines select{min-width:0;flex:1;font:inherit;color:#173962;background:white;border:1px solid #bdcde1;border-radius:8px;padding:8px}
#desk #engines span{font-size:12px;color:#485c76}
#desk button{background:#eef3fa;color:#244774;font:inherit;border:0;padding:9px 13px;cursor:pointer;border-radius:10px}
#desk button:hover,#desk button[aria-current=true]{background:#dceaff;color:#164bb0}
#desk aside{width:260px;background:#f3f6fb;display:flex;flex-direction:column;padding:16px;gap:10px}
#desk .brand{font-weight:750;font-size:21px;margin:0 0 16px;display:flex;align-items:center;justify-content:space-between}
#desk nav{overflow:auto;flex:1}
#desk nav button{display:block;text-align:left;width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;background:transparent}
#desk main{flex:1;min-width:0;display:flex;flex-direction:column}
#desk #toolmode{font-size:14px;padding:5px 14px;color:#245295}#desk section button{overflow-wrap:anywhere;max-width:100%}
#desk header{display:flex;gap:8px;align-items:center;border-bottom:1px solid #e4eaf3;padding:12px 16px}
#desk header b,#desk header strong{flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
#desk small,#desk footer,#desk [role=status]{color:#62768f;font-size:13px}
#desk section{overflow:auto;flex:1;min-height:0;padding:16px max(16px,calc((100% - 780px)/2))}
#desk p{margin:5px 0 22px;white-space:pre-wrap;overflow-wrap:anywhere}
#desk .user{width:fit-content;max-width:88%;margin-left:auto}
#desk .user p{background:#eaf2ff;border-radius:15px;padding:10px 16px}
#desk .empty{text-align:center;padding-top:15vh;color:#536985}
#desk h2{color:#1a3559;margin:10px 0;font-size:clamp(22px,4vw,32px)}
#desk .empty small{letter-spacing:2px;color:#285bc0;font-weight:650}
#desk form{display:flex;align-items:end;gap:8px;border-radius:20px;border:1px solid #bacce3;padding:10px;width:min(94%,780px);margin:6px auto;box-shadow:0 6px 25px #223f6710}
#desk textarea{min-width:0;flex:1;font:inherit;padding:6px;resize:none;color:#17273e;background:white;border:0}
#desk form button,#desk #new{background:#225aca;color:white}
#desk footer,#desk [role=status]{text-align:center;padding:4px 12px}
#desk footer{padding-bottom:max(env(safe-area-inset-bottom),12px);font-size:12px}
#desk article:not([hidden]){position:absolute;inset:0 0 0 auto;width:min(100%,380px);background:white;box-shadow:0 0 42px #14294728;overflow:auto;padding:16px}
#desk article small{display:block;margin:22px 0 10px}
#desk article p small{margin:0}
#desk #list{margin-bottom:20px;color:#465b79;overflow-wrap:anywhere}
#desk details{margin:18px 0;color:#164791;cursor:pointer}
#desk #createBot{display:grid;width:100%;padding:14px;gap:12px}
#desk #createBot input,#desk #createBot textarea{font:inherit;width:100%;min-width:0;border:1px solid #ccdaec;border-radius:9px;padding:10px}
#desk output{font-size:13px}
#desk #list small{margin-bottom:6px}
#desk #fold,#desk #menu{display:none}
@media(max-width:720px){
#desk aside{display:none}
#desk.expanded aside{display:flex;position:absolute;inset:0 auto 0 0;box-shadow:0 0 0 100vw #08193366}
#desk #fold,#desk #menu{display:block}
#desk #toolmode{font-size:14px;padding:5px 14px;color:#245295}#desk section button{overflow-wrap:anywhere;max-width:100%}
#desk header{padding:10px;gap:5px}
#desk button{padding:9px;font-size:15px}
#team-status{gap:4px;padding:7px}
#team-status>button{padding:7px 6px;font-size:12px}
#team-status span{font-size:12px}
}`
document.head.append(style)
