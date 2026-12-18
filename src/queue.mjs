// One submitted turn per enrolled member. Local and hosted text jobs have
// independent FIFO queues. Queue state and session references never leave this process.
// On restart the store converts unsent checks to "unconfirmed", never to a retry.
export function createQueue({member,execute,current,accounts}){
 const lanes={cloud:{active:null,waiting:[]},local:{active:null,waiting:[]}}
 const jobs=new Map()
 let closing=false
 function busy(actor){return jobs.has(actor)}
 function display(actor,scope,data){
   const record=jobs.get(actor)
   if(record?.scope!==scope||!record.waiting)return
   const mark=(id,row)=>{
     if(id===record.id&&row?.rev===record.rev&&row.status==='checking')row.status='queued'
   }
   mark(data.id,data)
   mark(data.id,data.turns?.at(-1))
   for(const t of data.threads??[])mark(t.id,t)
 }
 function finish(task,result){
   const {ctx,job,lane}=task
   clearTimeout(task.timer)
   try{job.finish(result)}catch{console.warn('Team tool receipt incomplete')}
   if(jobs.get(ctx.actor)===task)jobs.delete(ctx.actor)
   if(lane.active===task)lane.active=null
   task.done()
   pump(lane)
 }
 function cancel(task){
   task.control.abort()
   if(task.waiting){
     const i=task.lane.waiting.indexOf(task)
     if(i>=0)task.lane.waiting.splice(i,1)
     finish(task,{reason:'revoked'})
   }
 }
 function revoke(peer){
   if(!peer)closing=true
   for(const task of [...jobs.values()])if(!peer||task.ctx.peer===peer)cancel(task)
 }
 async function run(task){
   const {job,ctx,scope,control}=task
   const until=Math.min(ctx.until,Date.now()+141000)
   const allowed=()=>!closing&&!control.signal.aborted&&current(ctx)&&until>Date.now()
   async function enabled(){
     if(!allowed())return false
     const now=await member(ctx)
     return allowed()&&now.scope===scope&&now.profile.enabled.includes(job.engine)
   }
   clearTimeout(task.timer)
   task.timer=setTimeout(()=>control.abort(),Math.max(1,until-Date.now()))
   try{
     // Re-read the current grant both when leaving the queue and immediately
     // before a CLI receives input, after any slow status checks.
     if(!await enabled())return {reason:'revoked'}
     // Resolve the selected subscription in this member's private profile.
     // Recheck after the provider limits read, before submitting any text.
     const subscription=await accounts.route(ctx.actor,job.engine,true)
     if(!subscription.signed||subscription.profile!==job.profile)return {reason:'login'}
     const listed=job.checkModel?await job.checkModel():undefined
     if(job.checkModel&&!listed)return {reason:'model'}
     const result=await execute({engine:job.engine,model:job.model,effort:job.effort,
       ...(listed?{listed}:{}),messages:job.messages,until,subscription},async()=>{
       const selected=await accounts.route(ctx.actor,job.engine)
       if(!selected.signed||selected.profile!==job.profile)return false
       if(job.checkModel&&!await job.checkModel())return false
       if(!await enabled()||!allowed())return false
       job.permit()
       return true
     },control.signal)
     return await enabled()?result:{reason:'revoked'}
   }catch(e){
     return {reason:control.signal.aborted||e?.status===403?'revoked':'unconfirmed'}
   }
 }
 function pump(lane){
   if(closing||lane.active||!lane.waiting.length)return
   const task=lane.active=lane.waiting.shift()
   task.waiting=false
   run(task).then(result=>finish(task,result),()=>finish(task,{reason:'unconfirmed'}))
 }
 function submit(ctx,scope,id,rev,job){
   if(closing||busy(ctx.actor)||!current(ctx)){job.finish({reason:'revoked'});return}
   const lane=job.engine==='qwen'?lanes.local:lanes.cloud
   const {promise,resolve}=Promise.withResolvers()
   const task={ctx,scope,id,rev,job,lane,control:new AbortController(),waiting:true,closed:promise,done:resolve}
   jobs.set(ctx.actor,task)
   lane.waiting.push(task)
   task.timer=setTimeout(()=>cancel(task),Math.max(1,ctx.until-Date.now()))
   pump(lane)
 }
 async function close(){
   revoke()
   await Promise.all([...jobs.values()].map(t=>t.closed))
 }
 return {busy,cloudBusy:()=>[...jobs.values()].some(t=>t.job.engine!=='qwen'),display,submit,revoke,close}
}
