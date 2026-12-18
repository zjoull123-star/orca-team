import {randomUUID} from 'node:crypto'
export default async function open(x) {
  const {site,credentials,members,pages,admin,a,b,c,button,link,fill,click,go,current,query,pin,assert,result}=x
  for (const [i,p] of pages.entries()) {
    await go(p,'/')
    await fill(p,'user',members[i])
    await fill(p,'password',credentials[members[i]])
    await click(p,'Sign in')
    await link(p,'Projects').waitFor()
  }
  await link(admin,'Projects').click()
  assert.equal(await admin.locator('[name=pin]').inputValue(),pin)
  await fill(admin,'title','Text relay')
  await fill(admin,'lead','alice')
  await click(admin,'Create project')
  await go(a,'/projects')
  await link(a,'Text relay').click()
  x.board=current(a)
  assert((await a.locator('main').textContent()).includes(pin))
  assert.equal(await x.get(admin,x.board),404)
  assert.equal(await x.get(c,x.board),404)
  x.add=async(name,role)=>{
    const f=a.locator('form').filter({has:button(a,'Add member')})
    await fill(f,'name',name)
    await f.locator('select').selectOption(role)
    await click(f,'Add member')
  }
  await x.add('bravo','writer')
  await x.add('charlie','reader')
  await fill(a,'title','Deliver handoff')
  const id=await a.locator('[name=assignee] option').filter({hasText:'alice'}).first().getAttribute('value')
  await a.locator('[name=assignee]').selectOption(id)
  await click(a,'Add task')
  await go(c,x.board)
  assert.equal(await button(c,'Add task').count(),0)
  assert.equal(await x.post(c,x.board+'/tasks',{requestId:randomUUID(),title:'denied',state:'todo',assignee:''}),403)
  assert.equal(await x.post(c,x.board+'/open'),403)
  result('roles',{adminOutside:true,viewerTaskAndOpen:403,pin})
  await go(b,x.board)
  await Promise.all([a,b].map(p=>click(p,'Open my project workbench')))
  assert.equal(await x.post(a,'/open'),202)
  result('reserve',{project:2,personal:1})
}
