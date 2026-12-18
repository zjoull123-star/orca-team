import {randomUUID} from 'node:crypto'
export default async function discuss(x) {
  const {board,go,click,link,fill,current,a,b,c,post,assert,result}=x
  await go(a,board)
  await link(a,'Project discussions').click()
  await fill(a,'title','Release review')
  await click(a,'Create discussion')
  if(current(a).endsWith('/threads'))await link(a,'Release review').click()
  x.topic=current(a)
  assert.match(x.topic,/\/threads\/[a-f0-9-]{36}$/)
  await fill(a,'body','Review the delivery')
  await click(a,'Post message')
  await a.locator('.message-body').first().waitFor()
  await go(b,x.topic)
  await fill(b,'body','Received')
  await click(b,'Post message')
  await b.locator('.message-body').nth(1).waitFor()
  await go(c,x.topic)
  assert.equal(await c.locator('.message-body').count(),2)
  assert.equal(await post(c,x.topic,{requestId:randomUUID(),body:'denied'}),403)
  result('discussion',{messages:2,viewerPost:403})
}
