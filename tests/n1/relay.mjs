import { lstatSync, readFileSync } from 'node:fs'

// The second tab and the first one use real portal operations in one member session.
// No test code writes to the outbound volume or edits the PG marker.
export default async function relay(x) {
  const {a,b,go,board,wb,db1,assert,result,query,post,click,button,importVersion,copyVersion,
    change,stage,preview,publish,sha,current,dropped}=x
  const generation=wb.split('/').pop()
  const out=x.bOut+'/note.txt'
  const fileState=()=>{
    const s=lstatSync(out,{bigint:true})
    assert(s.isFile() && s.nlink===1n)
    return {ino:s.ino,dev:s.dev,mtime:s.mtimeNs,ctime:s.ctimeNs,digest:sha(readFileSync(out))}
  }
  const marker=async(id,digest)=>{
    const rows=await query("SELECT id,staged FROM team.text_drafts WHERE generation=$1 AND name='note.txt' AND staged IS NOT NULL",[generation])
    assert.deepEqual(rows,[{id,staged:digest}])
  }
  const version=async n=>(await query("select id,derived_from,digest from team.artifact_versions where version=$1 and revoked is null",[n]))[0]
  const submit=async(p,label,op,expected)=>{
    const [reply]=await Promise.all([p.waitForResponse(r=>r.url().endsWith('/'+op)&&r.request().method()==='POST'),click(p,label)])
    assert.equal(reply.status(),expected,label)
  }
  await importVersion(a,x.v1)
  await copyVersion(a,1)
  await change(a,'V2')
  await stage(a)
  await preview(a)
  await publish(a)
  const v2=await version(2)
  assert.equal(v2.derived_from,x.v1)
  await go(b,db1)
  await stage(b)
  const old=db1.split('/').pop()
  const prior=sha('from V1')
  await marker(old,prior)
  assert.equal(fileState().digest,prior)
  await submit(b,'Preview staged file','preview',409)
  assert.equal(await button(b,'Confirm publication').count(),0)
  assert.equal(await b.locator('[aria-label="Current version"]').textContent(),'V2')
  await b.getByRole('alert').waitFor()
  result('N1c first preview',{origin:1,head:2,http:409,prior})

  await importVersion(b,v2.id)
  x.merged=await copyVersion(b,2)
  const id=x.merged.split('/').pop()
  const text='V2 + merged edits'
  const expected=sha(text)
  await change(b,text)
  const before=fileState()
  Object.assign(dropped,{generation,id,digest:expected})
  await submit(b,'Stage saved draft','stage',503)
  assert.equal(dropped.count,1)
  assert.deepEqual(dropped.attempts,[{verify:false,status:200}])
  await button(b,'Check staged draft').waitFor()
  assert((await b.getByRole('alert').textContent()).includes('could not be confirmed'))
  const check=await b.locator('form[action$="/stage"]').evaluate(f=>Object.fromEntries(new FormData(f)))
  assert.deepEqual(check,{id,expected,verify:'1'})
  const written=fileState()
  assert.notEqual(written.ino,before.ino)
  assert.equal(written.digest,expected)
  await marker(old,prior)
  result('P1 lost reply',{controller:200,suppressed:dropped.count,http:503,oldMarker:prior,outbound:written.digest,replaced:true})
  await b.screenshot({path:x.root+'/p1-unconfirmed.png',fullPage:true})

  // The previous draft is real and readable. Now its output is unknown to BOTH
  // the PG marker and the candidate of this other tab, so staging must not replace it.
  const other=await b.context().newPage()
  await go(other,db1)
  await submit(other,'Stage saved draft','stage',409)
  assert((await other.getByRole('alert').textContent()).includes('Nothing was replaced'))
  await other.close()
  assert.equal(await post(a,wb+'/stage',check),403)
  assert.equal(await post(b,wb+'/stage',{...check,expected:prior}),409)
  assert.deepEqual(fileState(),written)
  await marker(old,prior)
  result('P1 unknown bytes',{otherDraft:409,otherMember:403,wrongRequestDigest:409,oldMarker:prior,outbound:written.digest,untouched:true})

  const [landing]=await Promise.all([
    b.waitForResponse(r=>r.request().method()==='GET' && new URL(r.url()).pathname===x.merged),
    submit(b,'Check staged draft','stage',303)])
  assert.equal(landing.status(),200)
  assert.equal(current(b),x.merged)
  assert.deepEqual(dropped.attempts,[{verify:false,status:200},{verify:false,status:409},{verify:true,status:409},{verify:true,status:200}])
  await marker(id,expected)
  assert.deepEqual(fileState(),written)
  assert.equal(readFileSync(x.bWork+'/'+old+'/note.txt','utf8'),'from V1')
  assert.equal(readFileSync(x.bWork+'/'+id+'/note.txt','utf8'),text)
  // A late check of the older draft cannot use the now matching PG/disk state
  // as permission to replace the newer draft.
  assert.equal(await post(b,wb+'/stage',{id:old,expected:prior,verify:'1'}),409)
  await marker(id,expected)
  assert.deepEqual(fileState(),written)
  result('P1 manual check',{http:[303,200],sameInodeAndTimes:true,unchangedDrafts:2,staged:expected,outbound:written.digest,lateCheck:409})
  await submit(b,'Preview staged file','preview',200)
  assert.equal(await b.locator('[aria-label="Selected snapshot"]').textContent(),text)
  const previewId=await b.locator('input[name=preview]').inputValue()
  const [selected]=await query('SELECT digest,derived_from,base FROM team.artifact_previews WHERE id=$1',[previewId])
  assert.deepEqual(selected,{digest:expected,derived_from:v2.id,base:2})
  await b.screenshot({path:x.root+'/p1-preview.png',fullPage:true})
  await publish(b)
  const v3=await version(3)
  assert.equal(v3.derived_from,v2.id)
  assert.equal(v3.digest,expected)
  x.v3=v3.id
  result('N1c resolved',{preview:200,published:3,derived:2,digest:v3.digest})
  await go(a,board+'/artifacts')
  await click(a.locator('.artifact-version').filter({hasText:'note.txt · v2'}),'Withdraw version')
  assert.equal(await version(2),undefined)
  assert.equal(await post(b,wb+'/stage',check),409)
  assert.deepEqual(fileState(),written)
  await marker(id,expected)
  result('P1 withdrawn source',{origin:2,check:409,outboundUnchanged:true})
}
