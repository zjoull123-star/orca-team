import {openMobileStructuredSession,mobileStructuredSessionHref} from "mobile-src/session/native-chat/agent-session/open-mobile-structured-session"
import {createMobileStructuredAgentSession} from "mobile-src/session/native-chat/agent-session/mobile-structured-agent-session-launch"
import {loadMobileAgentLaunchContext,newTabAgentOptionsFrom,hostRefusesOtherRuntimeWorkspace} from "mobile-src/session/agent-launch/mobile-new-tab-agent-loader"
import {readProbedHostStatus} from "mobile-src/transport/connection/host-status-probe-operations"
const element=(tag:string,text:string)=>{const e=document.createElement(tag);e.textContent=text;return e}
export function mountDesk(bar:HTMLElement,getClient:()=>any,remote:any,go:(href:string)=>void){

 const box=document.createElement("dialog")
 box.id="team-ai"
 box.setAttribute("aria-label","工作区会话")
 const top=document.createElement("header"),body=document.createElement("section")
 const button=(title:string,fn:()=>void)=>{
   const b=document.createElement("button");b.textContent=title;b.onclick=fn;return b
 }
 let scope="",online=true,epoch=0,busy=false
 const trigger=button("会话",()=>{box.showModal();void menu()})
 bar.insertBefore(trigger,bar.lastChild)
 function clear(){
   epoch++;body.replaceChildren()
 }
 function close(){clear();box.close()}
 box.oncancel=e=>{e.preventDefault();if(!busy)close()}
 const dismiss=button("关闭",close)
 top.append(element("strong","工作区会话"),dismiss)
 box.append(top,body);document.body.append(box)
 async function menu(){
   if(busy)return
   clear()
   const ticket=epoch, current=()=>online&&ticket===epoch&&box.open
   const client=getClient()
   // Bound every original retry to the same visible workspace and transport epoch.
   const guarded={getState:()=>client.getState(),onStateChange:(f:any)=>client.onStateChange(f),sendRequest:(method:string,p:any,opts:any)=>{
     if(!current())throw Error()
     return client.sendRequest(method,p,opts)
   }}
   const note=element("p",scope?"正在查询工作台智能体…":"请先进入工作区。Bot 请从原版 Bot 列表创建或打开。")
   const list=element("div","")
   body.append(note,list)
   // The stock Expo history search needs a wider API. Limit this picker to
   // the current user's native Bot chats returned by the existing roster.
   const history=button("Bot 原生历史",async()=>{
     if(!current()||busy)return
     busy=true
     try{
       const roster=await guarded.sendRequest('bots.list',{},undefined)
       if(!current()||!roster.ok)throw Error()
       history.remove()
       list.replaceChildren()
       note.textContent='选择 Bot 查看原生会话'
       for(const bot of roster.result.bots.filter(b=>!b.shareViewer)){
         list.append(button(bot.name,async()=>{
           if(!current()||busy)return
           busy=true
           try{
             const rows=await guarded.sendRequest('bots.chats',{botId:bot.id,all:true},undefined)
             if(!current()||!rows.ok)throw Error()
             list.replaceChildren()
             note.textContent=bot.name+' · 原生历史'
             for(const row of rows.result.chats){
               const sessionId=row.id.replace(/^chat:/,'')
               const title=row.home?'Home':row.title||'未命名'
               list.append(button(title+' · '+(row.lastAsked||row.lastSaid||sessionId.slice(0,8)).slice(0,52),async()=>{
                 if(!current()||busy)return
                 busy=true
                 try{
                   const opened=await openMobileStructuredSession({client,current,
                     source:{kind:'history',agent:bot.agent,structuredSession:{sessionId,workspaceId:'folder:'+bot.folderWorkspaceId}}})
                   if(!current())return
                   if(opened.kind!=='opened'||opened.target.sessionId!==sessionId){
                     note.textContent='无法打开原会话：'+(opened.kind==='failed'?opened.failure.reason:opened.kind);return
                   }
                   close()
                   go(mobileStructuredSessionHref('team',opened.target))
                 }catch{if(current())note.textContent='打开原会话失败，请检查连接。'}finally{busy=false}
               }))
             }
             if(!list.childElementCount)note.textContent='没有原生会话。'
           }catch{if(current())note.textContent='无法读取原生历史。'}finally{busy=false}
         }))
       }
       if(!list.childElementCount)note.textContent='没有可用的 Bot。'
     }catch{if(current())note.textContent='无法读取 Bot 列表。'}finally{busy=false}
   })
   body.insertBefore(history,list)
   if(!scope)return
   const worktreeId=decodeURIComponent(scope)
   try{
     const caps=readProbedHostStatus(await guarded.sendRequest("status.get",{},undefined))?.status?.capabilities
     if(!caps)throw Error()
     const {settings,detectedAgents}=await loadMobileAgentLaunchContext({client:guarded,worktreeId,hostRefusesOtherRuntime:hostRefusesOtherRuntimeWorkspace(caps)})
     const options=newTabAgentOptionsFrom(settings,detectedAgents)
     if(!current()||busy||!history.isConnected)return
     note.textContent="Codex 可选本地和云端模型。云端仅发送你输入的文字和本模型的近期对话。"
     for(const {agent,label} of options){
       if(!["codex","claude","antigravity"].includes(agent))continue
       const support=await guarded.sendRequest("agentSession.createSupport",{worktree:"id:"+worktreeId,agent},undefined)
       if(!current()||busy)return
       if(!support.ok||support.result?.supported!==true)continue
       const launch=button("新建 "+(agent==="antigravity"?"agy · Gemini":agent==="claude"?"Claude Code":label),async()=>{
         if(!current()||busy)return
         busy=true;dismiss.disabled=true;trigger.disabled=true;body.querySelectorAll("button").forEach(b=>b.disabled=true)
         let interrupted=true
         note.textContent="正在启动…"
         try{
           const result=await createMobileStructuredAgentSession(guarded,worktreeId,agent)
           if(!current())return
           interrupted=false
           if(result.kind==="created"){
             // A host-active tab can differ from the phone's local pane. Do
             // not leave the composer pointing to the preceding provider.
             const href=mobileStructuredSessionHref('team',{worktreeId,sessionId:result.sessionId,agent})
             close()
             go(href)
           }
           else note.textContent="未确认会话完整启动，请先检查工作区标签。"
         }catch{interrupted=!current();if(current())note.textContent="启动结果未知，请先检查工作区标签。"}
         finally{if(interrupted&&trigger.isConnected)window.alert("连接或工作区已切换，启动结果未知，请检查原工作区标签。")
           busy=false;dismiss.disabled=false;trigger.disabled=!online}
       })
       launch.dataset.native=agent
       list.append(launch)
     }
     if(!list.childElementCount)note.textContent="当前工作区没有可用的原生会话智能体。"
   }catch{if(current())note.textContent="无法读取工作台能力，请重新连接。"}
 }
 return {
   route(href:string){

     const part=/^\/h\/team\/session\/([^/?#]+)/.exec(href)?.[1]
     let next=""
     try{if(part)next=encodeURIComponent(decodeURIComponent(part))}catch{}
     if(next===scope)return
     close();scope=next
   },
   connected(value:boolean){online=value;trigger.disabled=!online||busy;if(!online)close()},
   dispose(){online=false;close();box.remove();trigger.remove()}
 }
}
