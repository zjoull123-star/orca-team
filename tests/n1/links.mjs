export default async function links(x){
 const {a,b,c,go,board,v1,v3,topic,assert,result,post,query,click}=x
 x.attach=async(p,label,id)=>{
   await go(p,board)
   await p.getByText('Handoff links',{exact:true}).click()
   await p.locator('form').filter({has:x.button(p,label)}).locator('select').selectOption(id)
   await click(p,label)
   assert.equal(x.current(p),board)
 }
 await x.attach(a,'Link source',v1)
 await x.attach(a,'Link discussion',topic.split('/').pop())
 await x.attach(b,'Propose delivery',v3)
 const [{id,version}]=await query('select id,version from team.project_tasks')
 x.task=id
 const form={target:v3,kind:'official',revision:version}
 for (const p of [b,c])assert.equal(await post(p,board+'/tasks/'+id+'/link',form),403)
 await x.attach(a,'Set official version',v3)
 await go(c,board)
 assert((await c.locator('.task').textContent()).includes('Official'))
 const [row]=await query('select source_version,candidate,official,discussion from team.project_tasks')
 assert.deepEqual(row,{source_version:v1,candidate:v3,official:v3,discussion:topic.split('/').pop()})
 assert.equal((await query('select * from team.task_decisions')).length,1)
 result('N1c official',{links:3,decision:'lead',viewerAndCollaborator:403,official:3})
}
