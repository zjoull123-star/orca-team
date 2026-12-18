// Seed a single eligible receipt for cold copy, without calling a model.
import {writeFileSync} from 'node:fs'
export default async function imports(x){
  const {a,b,c,wa,wb,board,newDraft,stage,preview,publish,go,click,link,current,
         assert,get,post,query,result,sha}=x
  assert(!process.env.N4_REAL && !process.env.N4_GIT_TEST)
  const text='R2 导入收据冷恢复'
  const name='handoff.txt'
  await newDraft(a,wa,name,text)
  await stage(a)
  await preview(a,name)
  await publish(a)
  const [v]=await query('SELECT id, digest FROM team.artifact_versions WHERE name=$1',[name])
  assert.equal(v.digest,sha(text))
  const path=board+'/artifacts/'+v.id
  assert.equal(await post(c,path+'/import'),403)
  await go(b,path+'/view')
  await click(b,'Copy to my workbench')
  await link(b,'My workbench').click()
  assert.equal(current(b),wb)
  assert((await b.locator('main').textContent()).includes(v.digest))
  assert.equal(await get(b,path+'/import-status'),200)
  await click(b.locator('li').filter({hasText:'v1-'+name}),'Copy to workspace')
  assert.equal(await b.locator('textarea[name=text]').inputValue(),text)
  await x.until(async()=> (await query("SELECT count(*)::int AS n FROM team.artifact_imports WHERE proof_cleaned"))[0].n===1)
  assert.equal((await query("SELECT 1 FROM team.artifact_imports")).length,1)
  assert.equal(x.model.calls.length,0)
  writeFileSync(x.root+'/cold-fixture.json',JSON.stringify({program:x.freeze.program,org:x.org,project:x.project,digest:v.digest}),{mode:0o600,flag:'wx'})
  result('N1b-recovery-source',{readback:true,imports:1,reader:403,statusCode:200,proofCleaned:true,digest:v.digest})
}
