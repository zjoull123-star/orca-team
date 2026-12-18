// Reconstructed action sequence from the same two live contexts. Only the
// diagnostic readbacks, loss injection and refusal probes use the extra client.
import * as flow from './flow.mjs'
import * as neg from './negative.mjs'
export default async x=>{
 const {a,b,assert,result,click,button}=x
 await flow.desktop(x)
 await flow.phone(x)
 await flow.refresh(x)
 await flow.approvals(x)
 await flow.bot(x)
 await neg.access(x)
 await neg.lost(x)
 await Promise.all([a.reload(),b.reload()])
 for(const p of [a,b]){
  await p.getByText('Lab reply · BOT-2',{exact:true}).first().waitFor({timeout:12000})
  assert.equal((await (await x.probe(p))('bots.list')).result.bots[0].id,x.bot.id)
  assert.equal((await x.history(p,x.bot.chatSessionId)).sessionId,x.bot.chatSessionId)
 }
 result('bot refresh',{sameHome:true,sameBot:true,rendered:true})
 await button(a,'Got it').click({timeout:2500}).catch(()=>{})
 await neg.reconnect(x)
 await click(b,'Back to worktrees')
 await button(b,'New workspace').waitFor()
 await b.screenshot({path:'evidence/mobile-workspaces.png'})
 await click(b,'New workspace')
 await b.getByRole('textbox',{name:'Start from'}).fill('lighthouse')
 await flow.workspace(x)
 await a.getByRole('option',{name:/main Primary/}).click()
 await a.getByText('note.txt',{exact:true}).first().click()
 await flow.files(x)
 await flow.reattach(x)
 await neg.archive(x)
 await neg.origin(x)
 await neg.versions(x)
 await neg.revoke(x)
 assert.equal(await b.locator('#root').count(),0)
 await b.screenshot({path:'evidence/revoked.png'})
 result('revoked view',{rootRemoved:true})
}
