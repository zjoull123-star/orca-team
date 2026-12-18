export default async function copy(x){
 const {a,b,c,go,board,v1,link,click,current,assert,result,post,get,wb,query}=x
 x.version=id=>board+'/artifacts/'+id
 await go(c,board+'/artifacts')
 await link(c,'Open version').click()
 await link(c,'Get reference').click()
 assert.equal(await link(c,'Version link').getAttribute('href'),x.version(v1)+'/view')
 await link(c,'Version link').click()
 assert.equal(await c.locator('[aria-label="Published snapshot"]').textContent(),'V1 交接')
 assert.equal(await post(c,x.version(v1)+'/import'),403)
 assert.equal(await post(c,board+'/artifacts/preview',{name:'note.txt'}),403)
 x.importVersion=async(p,id)=>{
   await x.go(p,x.version(id)+'/view')
   await click(p,'Copy to my workbench')
   await link(p,'My workbench').click()
 }
 x.copyVersion=async(p,n)=>{
   const row=p.locator('li').filter({hasText:'v'+n+'-note.txt'})
   await click(row,'Copy to workspace')
   return current(p)
 }
 await x.importVersion(b,v1)
 assert.equal(current(b),wb)
 assert((await b.locator('main').textContent()).includes(x.hash))
 assert.equal(await get(b,x.version(v1)+'/import-status'),200)
 x.db1=await x.copyVersion(b,1)
 assert.equal(await b.locator('textarea').inputValue(),'V1 交接')
 await x.change(b,'from V1')
 assert.equal((await query('SELECT count(*)::int AS n FROM team.artifact_imports'))[0].n,1)
 result('N1b readback',{sameOrigin:true,sha:x.hash,receipt:200,copy:true})
}
