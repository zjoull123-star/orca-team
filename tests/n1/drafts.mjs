import {createHash} from 'node:crypto'
import {readFileSync,readdirSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
export default async function drafts(x){
 const {wa,wb,go,a,b,c,admin,fill,current,click,button,post,assert,result,query,native,board}=x
 const scopes=await query("SELECT r.container,r.generation,a.name,r.space_kind FROM team.runtimes r JOIN team.portal_accounts a USING(org,actor) WHERE r.state='ready'")
 const mounts=scopes.map(row=>JSON.parse(execFileSync('docker',['inspect','--format','{{json .Mounts}}',row.container])).filter(m=>m.Type==='bind'))
 assert.equal(new Set(mounts.flatMap(ms=>ms.filter(m=>['/work','/state'].includes(m.Destination)).map(m=>m.Source))).size,6)
 for(const [i,r] of scopes.entries()) {
   const ms=mounts[i]
   const inbox=ms.find(m=>m.Destination==='/exchange/in')
   if (r.space_kind==='personal'){ assert(!inbox);continue }
   assert.equal(inbox.RW,false)
   assert(inbox.Source.startsWith(x.ws+'/in/'))
   const work=ms.find(m=>m.Destination==='/work').Source
   assert.equal(execFileSync('git',['-C',work+'/repo','rev-parse','HEAD'],{encoding:'utf8'}).trim(),x.pin)
   const out=ms.find(m=>m.Destination==='/exchange/out').Source
   assert(out.startsWith(native+'/artifact-out/'))
   if(r.name==='bravo') {
     x.bOut=out
     x.bWork=work
   }
   if(r.name==='alice') {
     x.aState=ms.find(m=>m.Destination==='/state').Source
     x.work=work
     x.out=ms.find(m=>m.Destination==='/exchange/out').Source
   }
 }
 result('mounts',{distinct:6,projectInputs:'ro',personalInput:false})
 x.newDraft=async(p,wb,name,text)=>{
   await go(p,wb)
   await fill(p,'name',name)
   await fill(p,'text',text)
   await click(p,'Save draft')
   await button(p,'Stage saved draft').waitFor()
   return current(p)
 }
 x.stage=async(p)=>{
   await click(p,'Stage saved draft')
   await button(p,'Preview staged file').waitFor()
 }
 x.preview=async(p)=>click(p,'Preview staged file')
 x.publish=async(p)=>click(p,'Confirm publication')
 x.change=async(p,text)=>{
   await fill(p,'text',text)
   await click(p,'Save changes')
   assert.equal(await p.locator('textarea').inputValue(),text)
 }
 x.sha=t=>createHash('sha256').update(t).digest('hex')
 x.d1=await x.newDraft(a,wa,'first.txt','private one')
 x.d3=await x.newDraft(a,wa,'last.txt','private three')
 x.da=await x.newDraft(a,wa,'note.txt','V1 交接')
 assert.deepEqual(readdirSync(x.out),[])
 assert.notEqual(x.bOut,x.out)
 assert(!(await b.locator('main').textContent()).includes('note.txt'))
 await x.stage(a)
 assert.equal(readFileSync(x.out+'/note.txt','utf8'),'V1 交接')
 await x.preview(a)
 const preview=await a.locator('[aria-label="Selected snapshot"]').textContent()
 assert.equal(preview,'V1 交接')
 x.hash=x.sha(preview)
 const saved=await a.context().newPage()
 await go(saved,x.da)
 await x.change(saved,'private correction')
 await x.stage(saved)
 await saved.close()
 await x.publish(a)
 assert.equal(await a.locator('.artifact-version').count(),1)
 const versions=await query('SELECT name,digest,id,version FROM team.artifact_versions')
 assert.equal(versions.length,1)
 assert.equal(versions[0].digest,x.hash)
 x.v1=versions[0].id
 result('N1b publish',{threeDrafts:1+2,published:1,previewStable:true,hash:x.hash})
}
