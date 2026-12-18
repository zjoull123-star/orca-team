import https from 'node:https'
import {readFileSync,existsSync} from 'node:fs'
import {execFileSync} from 'node:child_process'
export default async function after(x){
 const {a,b,c,wa,wb,go,click,fill,current,board,post,get,query,assert,native,delay,result}=x
 const [personal]=await query("SELECT r.host,r.generation,r.container,e.runtime FROM team.runtimes r JOIN team.workbench_endpoints e USING(org,generation) WHERE r.space_kind='personal' AND r.state='ready'")
 const host='portal.team.test:'+personal.host.split(':')[1]
 const session=(await a.context().cookies(x.site)).find(c=>c.name==='__Host-session')
 const opened=await new Promise((resolve,reject)=>{
   const req=https.request({hostname:'127.0.0.1',port:personal.host.split(':')[1],servername:'portal.team.test',ca:readFileSync(x.root+'/cert'),path:'/open',method:'POST',
     headers:{Host:host,Origin:'https://'+host,Cookie:session.name+'='+session.value,'Content-Type':'application/x-www-form-urlencoded'}},res=>{
       let body=''
       res.on('data',d=>body+=d)
       res.on('end',()=>resolve(res.statusCode===200&&body.includes('https://'+personal.host+'/redeem')))
     })
   req.on('error',reject);req.end()
 })
 assert(opened)
 const live=JSON.parse(execFileSync('docker',['exec',personal.container,'orca-ide','status','--environment','local','--json']))
 assert.equal(live.result.runtime.runtimeId,personal.runtime)
 assert.equal(live.result.runtime.state,'ready')
 await go(b,x.merged)
 await x.change(b,'successor continues')
 result('personal and successor',{personalInnerLaunch:200,personalOrcad:'ready',successorEdited:true})
 const data=(await query(`select
 (select count(*) from team.project_tasks where official=candidate and official is not null) as official,
 (select count(*) from team.task_decisions) as decisions,
 (select count(*) from team.public_messages) as comments,
 (select count(*) from team.artifact_versions) as versions,
 (select count(*) from team.artifact_imports where proof_cleaned) as receipts,
 (select count(*) from team.cleanup_jobs where completed_at is null) as pending,
 (select count(*) from team.devices) as devices,
 (select count(*) from team.runtimes where state='ready' and space_kind='project') as projects,
 (select count(*) from team.runtimes where state='ready' and space_kind='personal') as personal`))[0]
 assert.deepEqual(data,{official:'1',decisions:'1',comments:'2',versions:'3',receipts:'3',pending:'0',devices:'0',projects:'1',personal:'1'})
 result('N1 end',data)
}
