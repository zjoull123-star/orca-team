// The company view uses Orca's account-card section ordering and percentages.
// It does not persist identities or readings, or offer paid reset actions.
import {getUsageWindowSections} from '../native/upstream/src/shared/agent-usage/display/usage-provider-windows.ts'
import {DEFAULT_USAGE_PERCENTAGE_DISPLAY,getDisplayedUsagePercentage} from '../native/upstream/src/shared/agent-usage/display/usage-percentage-display.ts'

const periods={session:'5 小时',weekly:'每周',monthly:'每月',fableWeekly:'Fable 每周',sonnetWeekly:'Sonnet 每周'}
function caption({kind,name,window}){
 if(kind!=='bucket')return periods[kind]||'订阅额度'
 const pool=(window.group||name.split(' · ')[0]).replace('Claude and GPT models','Claude / GPT').replace('Gemini Models','Gemini')
 const period=window.windowMinutes===300?'5 小时':window.windowMinutes===10080?'每周':''
 return period?pool+' · '+period:name
}
function entries(data){
 const items=getUsageWindowSections(data)
 if(data.sonnetWeekly)items.push({kind:'sonnetWeekly',window:data.sonnetWeekly})
 return items.filter(e=>Number.isFinite(e.window?.usedPercent))
}
const clock=(ms,day=false)=>new Date(ms).toLocaleString('zh-CN',{
 ...(day?{month:'short',day:'numeric'}:{}),hour:'2-digit',minute:'2-digit',hour12:false})
function label(state,policy){
 if(policy.mode==='off')return '已停用'
 if(policy.signing)return '正在登录'
 if(policy.mode==='default')return '系统默认'
 const active=state?.selectedAccountId||state?.activeAccountId
 const account=state?.accounts?.find(a=>a.id===active)
 return account?.displayName||account?.email||(active?'当前账号':'系统默认')
}
export function companyStatistics({el,get,providers,rpc,onRefresh,onDenied}){
 const container=get('#statistics'),root=get('#readings'),reload=get('#refresh-stats')
 let view=DEFAULT_USAGE_PERCENTAGE_DISPLAY,version=0,rows=[],signature,last=0
 function meter(entry){
   const {usedPercent,resetsAt}=entry.window
   const title=caption(entry),amount=getDisplayedUsagePercentage(usedPercent,view)
   const remaining=getDisplayedUsagePercentage(usedPercent,'remaining')
   const bar=el('meter'),tile=el('div','','period'),row=el('div','','period-head')
   const accessible=title+' '+(view==='used'?'已用':'剩余')+' '+amount+'%'
   bar.min=0;bar.max=100;bar.value=amount
   bar.setAttribute('aria-label',accessible)
   bar.setAttribute('aria-valuetext',accessible)
   tile.dataset.tone=remaining<=10?'critical':remaining<=25?'warning':'normal'
   row.append(el('span',title),el('b',amount+'%'))
   const reset=Number.isSafeInteger(resetsAt)&&resetsAt>0
     ? resetsAt>Date.now()?clock(resetsAt,true)+' 重置':'重置时间已到，请刷新'
     : '未提供重置时间'
   tile.append(row,bar,el('div',reset,'meta'))
   return tile
 }
 function paint(row){
   const {name,kind,node,info}=row
   const header=el('div','','summary-id')
   const link=el('a',providers[kind]);link.href='#'+kind
   const plan=info?.planType
   header.append(link,el('div',name+(plan?' · '+plan.slice(0,1).toUpperCase()+plan.slice(1):''),'meta'))
   if(info?.updatedAt)header.append(el('div',clock(info.updatedAt)+' 更新','meta clock'))
   const list=el('div','','periods')
   const items=info?entries(info):[]
   if(items.length){
     list.append(...items.map(meter))
     if(info.blocked)list.append(el('p','服务商暂不允许继续使用本期额度。','meta restricted'))
   }else list.append(el('p',row.message||'正在读取额度…','meta notice'))
   node.replaceChildren(header,list)
 }
 function paintMode(mode){
   view=mode
   for(const key of ['used','remaining'])get('#'+key).setAttribute('aria-pressed',String(key===mode))
   for(const row of rows)paint(row)
 }
 for(const key of ['used','remaining'])get('#'+key).onclick=()=>paintMode(key)
 reload.onclick=()=>onRefresh()
 function clear(){
   version++;rows=[];signature=undefined;last=0
   root.replaceChildren();container.hidden=true;reload.disabled=false
 }
 function update(snapshot,agy,force=false){
   const id=JSON.stringify(snapshot.company)
   if(!force&&signature===id&&Date.now()-last<60000)return
   last=Date.now();signature=id
   const generation=++version
   container.hidden=false
   rows=Object.keys(providers).map(kind=>{
     const engine=kind==='antigravity'?'agy':kind
     const policy=snapshot.company[engine]
     const state=engine==='agy'?agy:snapshot[kind]
     const message=policy.signing?'登录完成后可查看统计。':policy.mode==='off'?'服务已停用。':
       !state||!policy.usageRevision?'暂时无法确认当前账号。':''
     return {kind,engine,name:label(state,policy),message,selection:policy.usageRevision,
       node:el('div','','summary-provider')}
   })
   root.replaceChildren(...rows.map(r=>r.node))
   reload.disabled=true;reload.textContent='刷新中…'
   root.setAttribute('aria-busy','true')
   void Promise.all(rows.map(async row=>{
     paint(row)
     if(row.message)return
     try{
       const answer=await rpc('companyUsage',{engine:row.engine,selection:row.selection,refresh:force})
       if(generation!==version)return
       if(answer.available&&answer.limits?.provider===row.kind)row.info=answer.limits
       else row.message=answer.reason==='login'?'登录已失效，请重新登录。':'暂时没有可确认的额度。'
     }catch(e){
       if(generation!==version)return
       if(e.status===403){clear();onDenied(e);return}
       row.message=e.status===409?'账号已变化，请刷新统计。':'读取失败，请稍后刷新。'
     }
     paint(row)
   })).finally(()=>{
     if(generation!==version)return
     root.setAttribute('aria-busy','false')
     reload.textContent='刷新统计';reload.disabled=false
   })
 }
 return {update,clear}
}
