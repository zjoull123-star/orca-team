import {execFileSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
export default async function code(x){
  const {a,b,c,admin,board,go,click,link,fill,query,fields,get,post,current,assert,result,snap,org,project,ws}=x
  const repo=ws+'/state/project-remotes/'+org+'/'+project
  const git=(...args)=>execFileSync('/usr/bin/git',['-C',repo,...args],{encoding:'utf8'}).trim()
  await go(b,board)
  await link(b,'Code delivery').click()
  const target=x.target=current(b)
  assert(target.endsWith('/code'))
  assert.equal(await get(c,target),403)
  assert.equal(await get(admin,target),404)
  await go(a,target)
  assert.equal(await x.button(a,'Open file').count(),0)
  x.propose=async(title,initial='',target=x.target,drop=false)=>{
    await go(b,target)
    await fill(b,'filename','src/note.ts')
    await click(b,'Open file')
    assert.equal(await b.locator('[name=text]').inputValue(),initial)
    await fill(b,'text',title)
    await click(b,'Preview Git diff')
    const push=await fields(b,'Push branch and request review')
    const preview=await b.locator('pre').textContent()
    assert.equal(x.sha(preview),push.diff)
    assert.equal(await post(a,target,push),403)
    if(drop){
      const writes=x.bridge.writes
      x.bridge.drop=true
      assert.equal(await post(b,target,push),503)
      const [uncertain]=await query('SELECT state FROM team.code_requests WHERE id=$1',[push.id])
      assert.equal(uncertain.state,'pushing')
      await go(b,target+'/'+push.id)
      await click(b,'Check Git receipt')
      assert.equal(x.bridge.writes,writes+1)
      assert.equal(x.bridge.lost,1)
      assert.equal(x.bridge.receipts,1)
      result('N6-receipt',{lostAfterPush:503,dispatched:1,checks:1})
    }else await click(b,'Push branch and request review')
    const path=current(b)
    const [row]=await query('SELECT * FROM team.code_requests WHERE id=$1',[push.id])
    assert.equal(row?.state,'open')
    assert.equal(path,target+'/'+row.id)
    assert.equal(git('rev-parse','refs/heads/tasks/'+row.task+'/'+row.author+'/'+row.id),row.head)
    assert.equal(git('rev-parse','main'),row.base)
    assert.equal(await post(b,target,push),303)
    assert.equal(await x.button(b,'Approve and merge').count(),0)
    await go(a,path)
    assert.equal(await a.locator('pre').textContent(),preview)
    assert.equal(await a.locator('textarea[name=note]').count(),1)
    await fill(a,'note','Checked the sample change.')
    const approve=await fields(a,'Approve and merge')
    assert.equal(await post(b,target,approve),403)
    assert.equal(await post(c,target,approve),403)
    return {row,approve,push}
  }
  const body='export const summary = "reviewed";'
  const first=await x.propose(body)
  assert.equal(first.row.base,x.pin)
  let older
  if(x.bridge){
    const title='Second staged task'
    assert.equal(await post(a,board+'/tasks',{title,requestId:randomUUID(),assignee:first.row.author,state:'todo'}),303)
    const [task]=await query('SELECT id FROM team.project_tasks WHERE title=$1',[title])
    const alternate=board+'/tasks/'+task.id+'/code'
    older={...await x.propose('export const summary = "older";','',alternate,true),target:alternate}
    await go(a,target+'/'+first.row.id)
    await fill(a,'note','Checked the sample change.')
  }
  await click(a,'Approve and merge')
  const [merged]=await query('SELECT r.result,r.state,r.author,r.reviewer,t.git_commit FROM team.code_requests r JOIN team.project_tasks t ON r.task=t.id WHERE r.id=$1',[first.row.id])
  assert.equal(merged.state,'merged')
  assert.equal(merged.git_commit,merged.result)
  assert.notEqual(merged.author,merged.reviewer)
  assert.equal(git('rev-list','--parents','-n','1','main'),[merged.result,x.pin,first.row.head].join(' '))
  assert.equal(git('show','main:src/note.ts'),body)
  assert.equal(git('remote'),'')
  assert.equal(await post(a,target,first.approve),409)
  await snap(a,'git-merged')
  await go(b,board)
  assert((await b.locator('main').textContent()).includes(merged.result))
  x.remote=repo
  x.merged=merged.result
  result('N6-git',{initial:x.pin,branch:first.row.head,approvedByOther:true,merge:merged.result,mainParents:2,
    taskReceipt:true,unapproved:403,staleDecision:409,externalRemotes:0})
  if(older){
    assert.equal(await post(a,older.target,older.approve),409)
    await go(a,older.target+'/'+older.row.id)
    assert.equal(await x.button(a,'Approve and merge').count(),0)
    await fill(a,'note','Please rebase onto reviewed main.')
    await click(a,'Request changes')
    assert.equal((await query('SELECT state FROM team.code_requests WHERE id=$1',[older.row.id]))[0].state,'rejected')
    assert.equal(git('rev-parse','main'),merged.result)
    result('N6-review',{noteFields:1,movedMain:409,oldApprovalHidden:true,rejected:true})
  }
  x.late=await x.propose('export const summary = "second review";',body)
  assert.equal(x.late.row.base,merged.result)
  await snap(a,'git-review')
  if(x.bridge){
    await go(a,board)
    const member=a.locator('li').filter({hasText:'bravo'}).filter({has:a.locator('select[name=role]')})
    await member.locator('[name=role]').selectOption('revoked')
    await click(member,'Save role')
    assert.equal(await post(b,target,x.late.push),404)
    assert.equal(await post(a,target,x.late.approve),409)
    assert.equal(git('rev-parse','main'),merged.result)
    result('N6-final-revocation',{formerAuthor:404,priorApproval:409,unchangedMain:true})
  }
}
