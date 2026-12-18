import {publicInput} from './models.mjs'
import {randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {writeFileSync} from 'node:fs'
export default async function publicRuns(x){
  const {a,b,c,board,wa,link,click,go,fill,current,query,org,project,prg,model,newDraft,stage,preview,publish,
    post,get,until,assert,button,fields,sha,root,snap,result}=x
  const {ProjectQwen}=await import(prg+'/packages/orca-adapter/project-qwen.mjs')
  const {openPublicAIWorkerPool}=await import(prg+'/services/team-api/postgres/pool.mjs')
  const {startPostgresPublicAIConsumer}=await import(prg+'/services/team-api/postgres/public-execution.mjs')
  const conf=JSON.stringify({format:'orca-team-project-qwen-v1',organization:'lab',projects:[project]})
  writeFileSync(root+'/project.json',conf,{mode:0o600,flag:'wx'})
  const program='import json,sys,pathlib;sys.path.insert(0,sys.argv[1]);import pg_public_provider as p;print(json.dumps(p.load(pathlib.Path(sys.argv[2]),sys.argv[3])))'
  const config=JSON.parse(execFileSync('python3',['-IB','-c',program,prg+'/bin',root+'/project.json',sha(conf)]))
  const profile=config.projects[project]
  await query('INSERT INTO team.public_ai_profiles(org,project,identity,generation) VALUES ($1,$2,$3,$4)',
    [org,project,profile.identity,profile.generation])
  const engine=new ProjectQwen(config,model.socket)
  assert(!engine.authorized({org:'lab',project,...profile,run:randomUUID(),generation:randomUUID()}))
  x.publicPool=await openPublicAIWorkerPool({database:'n1',dbPort:55427,socketDirectory:root})
  x.consumer=await startPostgresPublicAIConsumer(x.publicPool,engine)
  const version=async(name,body)=>{
    await newDraft(a,wa,name,body)
    await stage(a)
    await preview(a,name)
    await publish(a)
    const [v]=await query('SELECT id FROM team.artifact_versions WHERE name=$1',[name])
    return v.id
  }
  const v1=await version(publicInput.name,publicInput.text)
  const v2=await version('large.txt','L'.repeat(8190))
  model.article=v1
  await go(a,board)
  await link(a,'Project discussions').click()
  await fill(a,'title','Release review')
  await click(a,'Create discussion')
  if(current(a).endsWith('/threads')) await link(a,'Release review').click()
  const topic=x.topic=current(a)
  const ai=topic+'/ai'
  const message=async(p,body,attachments=[])=>{
    const pairs=[['requestId',randomUUID()],['body',body],...attachments.map(v=>['attachmentId',v])]
    assert.equal(await post(p,topic,pairs),303)
    return (await query('SELECT max(sequence)::int AS seq FROM team.public_messages'))[0].seq
  }
  const sequence=await message(b,publicInput.message,[v1,v2])
  assert.equal(sequence,1)
  assert.equal(await post(b,ai,{sequence,version:v2}),422)
  assert.equal(await post(b,ai,[['sequence',sequence],['version',v1],['version',v1]]),422)
  assert.equal(await post(c,ai,{sequence,version:v1}),403)
  assert.equal((await query('SELECT 1 FROM team.public_ai_runs')).length,0)
  await go(b,ai)
  const choice=b.locator('details.ai-choice')
  await choice.locator('summary').click()
  assert.equal(await choice.locator('[name=version]').count(),2)
  assert.equal(await choice.locator('[name=version]:checked').count(),0)
  await choice.locator(`input[value="${v1}"]`).check()
  await snap(b,'public-input')
  const count=model.calls.length
  model.permitted={mode:'primary',expected:{message:publicInput.message,references:[{id:v1,name:publicInput.name,version:1,text:publicInput.text}]}}
  await click(b,'Request project AI')
  const path=current(b)
  assert(path.startsWith(ai+'/'))
  assert.equal(await post(b,ai,{sequence,version:v1}),303)
  assert.equal(await post(b,ai,{sequence}),409)
  const run=async seq=>(await query('SELECT id,state,reason,answer_hash,runtime_id,session_id,request_id,identity,selected_versions FROM team.public_ai_runs WHERE sequence=$1',[seq]))[0]
  const settle=async seq=>{
    await until(async()=>['review','unknown','unavailable','revoked','cancelled'].includes((await run(seq))?.state),47000)
    return run(seq)
  }
  const row=await settle(sequence)
  assert.equal(row.state,'review')
  assert.equal(row.id,row.session_id)
  assert.equal(row.identity,profile.identity)
  assert(row.runtime_id && row.request_id && row.request_id[14]==='8')
  assert.deepEqual(row.selected_versions,[v1])
  assert.equal(model.calls.length-count,1)
  assert.equal(await get(a,path),404)
  await go(b,path)
  const answer=await b.locator('#ai-candidate').textContent()
  assert(answer.toLowerCase().includes('cobalt'))
  assert.equal(sha(answer),model.calls[count].hash)
  const form=await fields(b,'Confirm and publish')
  assert([403,404].includes(await post(a,path+'/confirm',form)))
  assert.equal((await query('SELECT 1 FROM team.public_messages')).length,1)
  await click(b,'Confirm and publish')
  assert.equal(await post(b,path+'/confirm',form),303)
  const [published]=await query('SELECT body FROM team.public_messages WHERE sequence=2')
  assert.equal(published.body,answer)
  assert.equal((await query('SELECT 1 FROM team.public_messages')).length,2)
  assert.equal((await query('SELECT 1 FROM team.public_ai_decisions')).length,1)
  assert.equal(model.calls.length-count,1)
  result('N5-primary',{...model.calls[count],totalAttached:2,tooLarge:422,changedSelection:409,peerReview:false,
    privateBeforeConfirm:true,identityMatched:true,receiptMatched:true,publicReplies:1})
  const make=async(mode,body,actor=b,refs=[])=>{
    const seq=await message(actor,body,refs)
    const form={sequence:seq,...(refs.length?{version:refs[0]}:{})}
    model.permitted={mode,expected:{message:body,references:refs.length?[{id:v1,name:publicInput.name,version:1,text:publicInput.text}]:[]}}
    const n=model.calls.length
    assert.equal(await post(actor,ai,form),303)
    const row=await settle(seq)
    assert.equal(model.calls.length-n,1)
    return {row,form,url:ai+'/'+row.id}
  }
  const limit=await make('oversize','Response size check',a)
  assert.equal(limit.row.reason,'reply_too_large')
  assert(!limit.row.answer_hash)
  const lost=await make('disconnect','Unknown response check')
  assert.equal(lost.row.state,'unknown')
  const before=model.calls.length
  assert.equal(await post(b,ai,lost.form),303)
  assert.equal(model.calls.length,before)
  const cancel=await make('cancel','Cancelled before confirmation')
  await go(b,cancel.url)
  const unused=await fields(b,'Confirm and publish')
  await click(b,'Cancel run')
  assert.equal(await post(b,cancel.url+'/confirm',unused),409)
  const withdraw=await make('withdraw','This reference will be withdrawn',a,[v1])
  await go(a,withdraw.url)
  const approval=await fields(a,'Confirm and publish')
  assert.equal(await post(a,board+'/artifacts/'+v1+'/withdraw',{}),303)
  assert.equal(await post(a,withdraw.url+'/confirm',approval),409)
  assert.equal((await query('SELECT 1 FROM team.public_ai_decisions WHERE published_sequence IS NOT NULL')).length,1)
  x.pendingPublic=await make('review','Hold for permission change',b)
  await go(b,x.pendingPublic.url)
  x.pendingPublic.approval=await fields(b,'Confirm and publish')
  result('N5-errors',{controlled:true,reply2049:limit.row.reason,unknownNoResend:true,cancelledAndWithdrawn:409})
}
