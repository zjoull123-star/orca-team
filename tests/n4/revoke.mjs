import {readFileSync,existsSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
export default async function revoke(x){
 const {a,b,wa,wb,board,go,query,current,get,post,assert,result,click,fill,model,newDraft,fields,until,native}=x
 const gen=wb.split('/').pop()
 const pending=[]
 const plan=async(name,text)=>{
   const path=await newDraft(b,wb,name,text)
   await click(b,'Allow for this draft')
   await fill(b,'instruction','Shorten it')
   const job=await fields(b,'Suggest changes')
   return {path,job,file:x.bWork+'/'+job.id+'/'+name,text}
 }
 const first=await plan('pending.txt','Hold the pending suggestion')
 const queued=await plan('queued.txt','Withhold queued suggestion')
 x.previous=first
 const before=model.calls.length
 model.permitted={mode:'hold',expected:{draft:first.text,instruction:first.job.instruction}}
 let late,waiting
 try{
   late=post(b,wb+'/assist',first.job)
   await until(()=>model.calls.length===before+1)
   waiting=post(b,wb+'/assist',queued.job)
   await until(async()=>{
     const page=await b.request.get(x.site+queued.path)
     return page.status()===200 && (await page.text()).includes('Preparing a suggestion')
   })
   await go(a,board)
   const row=a.locator('li').filter({hasText:'bravo'}).filter({has:a.locator('select[name=role]')})
   await row.locator('[name=role]').selectOption('revoked')
   await click(row,'Save role')
   assert.equal(current(a),board)
   assert.equal(await get(b,board),404)
   assert.equal(await get(b,wb),404)
   assert.equal(await post(b,wb+'/assist',first.job),404)
   x.removed=true
 } finally {
   model.release()
   await Promise.all([late,waiting])
 }
 assert.equal(model.calls.length,before+1)
 for(const item of [first,queued]) assert.equal(readFileSync(item.file,'utf8'),item.text)
 await until(async()=>!!(await query('SELECT completed_at FROM team.cleanup_jobs WHERE generation=$1',[gen]))[0]?.completed_at)
 assert(existsSync(native+'/registry/'+gen+'/retired'))
 assert.equal(await get(a,first.path),403)
 assert.equal(await get(a,wa),200)
 result('N4b-revocation',{controlled:true,queuedSent:0,lateWrites:0,access:404,otherActor:403,sealed:true})
 if(x.late){
   assert.equal(await post(b,x.target,x.late.push),404)
   assert.equal(await post(a,x.target,x.late.approve),409)
   const main=execFileSync('git',['-C',x.remote,'rev-parse','main'],{encoding:'utf8'}).trim()
   assert.equal(main,x.merged)
   assert.equal((await query("SELECT 1 FROM team.code_requests WHERE state='merged'")).length,1)
   result('N6-revocation',{formerAuthor:404,priorApproval:409,unchangedMain:true})
 }
 if(x.pendingPublic){
   assert([403,404].includes(await post(b,x.pendingPublic.url+'/confirm',x.pendingPublic.approval)))
   assert.equal((await query('SELECT 1 FROM team.public_ai_decisions WHERE published_sequence IS NOT NULL')).length,1)
   result('N5-revocation',{formerAuthorDenied:true,noLatePublication:true})
 }
 x.noMarkers()
}
