import {readFileSync,readdirSync} from 'node:fs'
import {privateInput} from './models.mjs'
export default async function draft(x){
 const {a,b,wa,wb,c,admin,assert,model,newDraft,get,post,click,fill,go,button,query,sha,snap,fields,result}=x
 const path=await newDraft(b,wb,'notes.txt',privateInput.draft)
 const oldId=path.split('/').pop()
 x.saved=path
 const grant=await fields(b,'Allow for this draft')
 for (const p of [a,c,admin]) {
   assert([403,404].includes(await get(p,path)))
   assert([403,404].includes(await post(p,wb+'/assist',grant)))
 }
 assert.equal(model.calls.length,0)
 await click(b,'Allow for this draft')
 assert.equal(await post(b,wb+'/assist',grant),409)
 await fill(b,'instruction',privateInput.instruction)
 const ask=await fields(b,'Suggest changes')
 model.permitted={mode:'primary',expected:privateInput}
 await click(b,'Suggest changes')
 await x.until(async()=>{
   if(await button(b,'Approve and save').count())return true
   if(!(await b.locator('main').innerText()).includes('Preparing a suggestion')) throw Error('Missing complete answer')
   await go(b,path)
 },40000)
 const suggestion=await b.locator('[aria-label="Private draft assistant"] pre').textContent()
 assert(suggestion.toLowerCase().includes('friday') && suggestion!==privateInput.draft)
 assert.equal(model.calls.length,1)
 assert.equal(sha(suggestion),model.calls[0].hash)
 assert.equal(await b.locator('[name=text]').inputValue(),privateInput.draft)
 assert.equal(await post(b,wb+'/assist',ask),409)
 assert([403,404].includes(await get(a,path)))
 await snap(b,'private-review')
 const approval=await fields(b,'Approve and save')
 await click(b,'Approve and save')
 await go(b,path)
 assert.equal(await b.locator('[name=text]').inputValue(),suggestion)
 assert.equal(readFileSync(x.bWork+'/'+oldId+'/notes.txt','utf8'),suggestion)
 assert.equal(await post(b,wb+'/assist',approval),409)
 assert.equal((await query('SELECT 1 FROM team.artifact_versions')).length,0)
 assert.deepEqual(readdirSync(x.bOut),[])
 x.approved=suggestion
 result('N4b-primary',{...model.calls[0],beforeApprovalUnchanged:true,approvedReadback:true,replays:409,noPublication:true})
 const save=await newDraft(b,wb,'delayed.txt','Draft for lost save receipt')
 await click(b,'Allow for this draft')
 const input={draft:'Draft for lost save receipt',instruction:'Use a short title'}
 model.permitted={mode:'ack',expected:input}
 await fill(b,'instruction',input.instruction)
 await click(b,'Suggest changes')
 const approve=await fields(b,'Approve and save')
 x.dropped.id=save.split('/').pop()
 assert.equal(await post(b,wb+'/assist',approve),503)
 assert.equal(await post(b,wb+'/assist',approve),409)
 await go(b,save)
 assert((await b.locator('main').textContent()).includes('saved draft matches'))
 assert.equal(x.dropped.count,1)
 assert.equal(sha(await b.locator('[name=text]').inputValue()),model.calls.at(-1).hash)
 await click(b,'Revoke access')
 assert.equal(await post(b,wb+'/assist',approve),409)
 assert.equal(await button(b,'Allow for this draft').count(),1)
 result('N4b-receipt',{controlled:true,dropped:503,stale:409,realSaves:x.dropped.count,readMatch:true,revoked:true})
}
