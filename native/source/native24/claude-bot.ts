// Keep the Team runner's approval policy. Only change the selected bot on confirmation.
export async function withBotPermissions(remote:any,method:string,params:any,active:()=>boolean,opts:any){
 const stop=(message:string)=>({ok:false,id:crypto.randomUUID(),error:{code:"unsupported",message}})
 const closed=()=>stop("工作台连接已更改，请重新打开。")
 const needsAsk=(b:any)=>b?.agent==="claude" && (b.permissionMode==null || b.permissionMode==="full-access")
 if(method==="bots.create"){
   if(params?.agent==="claude" && (params.permissionMode==null || params.permissionMode==="full-access")){
     if(!window.confirm("Team 的 Claude Bot 需要按需确认工具权限。使用此设置创建吗？"))return stop("已取消创建。")
     params={...params,permissionMode:"ask"}
   }
 }else if(method==="bots.kickoff.retry" && typeof params?.botId==="string"){
   const list=await remote.call("bots.list")
   if(!active())return closed()
   const bot=list.ok&&list.result?.bots?.find((b:any)=>b.id===params.botId)
   if(!bot)return stop("无法核对 Bot，请刷新后重试。")
   if(needsAsk(bot)){
     if(bot.shareViewer)return stop("共享成员无法修改权限，请联系 Bot 所有者重试。")
     if(!window.confirm("将当前工作台的「"+bot.name+"」保存为按需确认权限，然后重试？即使启动失败也保留此设置。"))return stop("已取消重试。")
     if(!active())return closed()
     const latest=await remote.call("bots.list")
     const current=latest.ok&&latest.result?.bots?.find((b:any)=>b.id===bot.id)
     if(!active()||!needsAsk(current)||current.shareViewer||current.name!==bot.name||current.permissionMode!==bot.permissionMode||current.updatedAt!==bot.updatedAt)
       return stop("Bot 设置已变更，请刷新后查看。")
     const updated=await remote.call("bots.update",{botId:bot.id,updates:{permissionMode:"ask"}})
     if(!active())return closed()
     if(!updated.ok || updated.result?.bot?.id!==bot.id || updated.result.bot.agent!=="claude" || updated.result.bot.permissionMode!=="ask")
       return stop("无法保存权限，请联系 Bot 所有者并刷新查看。")
   }
 }else return stop("无法确认 Bot 操作。")
 if(!active())return closed()
 const result=await remote.call(method,params,opts)
 return active()?result:closed()
}
