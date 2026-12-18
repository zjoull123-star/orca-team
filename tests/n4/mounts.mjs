import {createHash} from 'node:crypto'
import {readFileSync,readdirSync,writeFileSync,existsSync,mkdirSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
export default async function drafts(x){
 const {wa,wb,go,a,b,c,admin,fill,current,click,button,post,assert,result,query,native,board}=x
 const scopes=await query("SELECT r.container,r.generation,a.name,r.space_kind FROM team.runtimes r JOIN team.portal_accounts a USING(org,actor) WHERE r.state='ready'")
 const mounts=scopes.map(row=>JSON.parse(execFileSync('docker',['inspect','--format','{{json .Mounts}}',row.container])).filter(m=>m.Type==='bind'))
 assert.equal(new Set(mounts.flatMap(ms=>ms.filter(m=>['/work','/state'].includes(m.Destination)).map(m=>m.Source))).size,6)
 for(const [i,r] of scopes.entries()) {
   const ms=mounts[i]
   const inbox=ms.find(m=>m.Destination==='/exchange/in')
   assert(!ms.some(m=>m.Source.endsWith('orca-team-35b') || m.Source.includes('project-remotes') || m.Source.includes('project-git') || m.Destination==='/root' || m.Destination==='/home'))
   if (r.space_kind==='personal'){
     assert(!inbox)
     x.personal=ms.find(m=>m.Destination==='/state').Source
     assert(x.personal.startsWith(native+'/volumes/'))
     mkdirSync(x.personal+'/home',{recursive:true})
     writeFileSync(x.personal+'/home/marker.txt','LAB_PRIVATE_HOME',{flag:'wx'})
     continue
   }
   assert.equal(inbox.RW,false)
   assert(inbox.Source.startsWith(x.ws+'/in/'))
   const work=ms.find(m=>m.Destination==='/work').Source
   assert.equal(execFileSync('git',['-C',work+'/repo','rev-parse','HEAD'],{encoding:'utf8'}).trim(),x.pin)
   const out=ms.find(m=>m.Destination==='/exchange/out').Source
   assert(out.startsWith(native+'/artifact-out/'))
   if(r.name==='bravo') {
     x.bOut=out
     x.bWork=work
     x.bState=ms.find(m=>m.Destination==='/state').Source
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
   await fill(p.locator('form[action$="/new"]'),'name',name)
   await fill(p,'text',text)
   await click(p,'Save draft')
   await button(p,'Stage saved draft').waitFor()
   return current(p)
 }
 x.stage=async(p)=>{
   await click(p,'Stage saved draft')
   await button(p,'Preview staged file').first().waitFor()
 }
 x.preview=async(p,name)=>click(p.locator('form[action$="/preview"]').filter({has:p.locator('input[name=name][value="'+name+'"]')}),'Preview staged file')
 x.publish=async(p)=>click(p,'Confirm publication')
 x.change=async(p,text)=>{
   await fill(p,'text',text)
   await click(p,'Save changes')
   assert.equal(await p.locator('textarea[name=text]').inputValue(),text)
 }
 x.sha=t=>createHash('sha256').update(t).digest('hex')
 assert(x.bState && x.aState && x.personal)
 assert(!existsSync(x.bState+'/home/marker.txt') && !existsSync(x.aState+'/home/marker.txt'))
 x.noMarkers=()=>{
   for(const file of ['postgres.log','controller.log','git.log']) {
     assert(!readFileSync(x.root+'/'+file,'utf8').includes('LAB_PRIVATE_'))
   }
 }
 x.noMarkers()
 result('N4a',{sealedHome:true,sharedWorkOrStateMounts:0,modelOrGitMounts:0})
}
