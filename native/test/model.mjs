#!/tools/bin/node
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import {appendFileSync} from 'node:fs'
if(process.argv.includes('--version')){console.log('codex-cli 0.142.0');process.exit(0)}
const log=s=>appendFileSync('/state/simulator.log',s+'\n')
log('start '+process.argv.slice(2).filter(v=>['app-server','exec'].includes(v)).join(','))
let threadId=randomUUID(),turnId,active
const write=o=>console.log(JSON.stringify(o))
const event=(method,params)=>write({method,params})
const item=(type,data)=>({id:randomUUID(),type,...data})
function finish(text){
 const message=item('agentMessage',{text,phase:'final_answer'})
 event('item/started',{threadId,turnId,item:{...message,text:''}})
 event('item/agentMessage/delta',{threadId,turnId,itemId:message.id,delta:text})
 event('item/completed',{threadId,turnId,item:message})
 event('turn/completed',{threadId,turn:{id:turnId,items:[message],status:'completed',error:null}})
}
for await(const line of createInterface({input:process.stdin})){
 const {id,method,params:p,result}=JSON.parse(line)
 const answer=result=>write({id,result})
 if(method)log(method)
 if(id===8142&&!method){
   const accepted=['accept','acceptForSession'].includes(result?.decision)
   log(accepted?'approved':'refused')
   if(accepted)appendFileSync('/work/sample/approved.txt','approved\n')
   event('item/completed',{threadId,turnId,item:{...active,status:accepted?'completed':'declined',exitCode:accepted?0:1}})
   finish(accepted?'Approved once':'Declined')
 }else if(method==='initialize')answer({userAgent:'codex-cli/0.142.0',platformFamily:'unix',platformOs:'linux'})
 else if(method==='model/list')answer({data:[{id:'gpt-5',model:'gpt-5',displayName:'Simulator',isDefault:true,supportedReasoningEfforts:[],defaultReasoningEffort:'medium'}],nextCursor:null})
 else if(method==='thread/start'||method==='thread/resume'){
   threadId=p.threadId||threadId
   const cwd=p.cwd||process.cwd()
   answer({thread:{id:threadId,turns:[],cwd,preview:'',createdAt:1,updatedAt:1,status:{type:'idle'},source:'cli',modelProvider:'lab',cliVersion:'0.142.0',path:null},model:'gpt-5',modelProvider:'lab',cwd,approvalPolicy:'on-request',sandbox:{type:'workspaceWrite'},reasoningEffort:'medium'})
 }else if(method==='turn/start'){
   turnId=randomUUID()
   const turn={id:turnId,items:[],status:'inProgress',error:null}
   answer({turn})
   event('turn/started',{threadId,turn})
   const text=p.input?.map(i=>i.text).join(' ')||''
   if(text.includes('CHECK-WRITE')){
     active=item('commandExecution',{command:'printf approved >> approved.txt',cwd:process.cwd(),commandActions:[],status:'inProgress'})
     event('item/started',{threadId,turnId,item:active})
     write({id:8142,method:'item/commandExecution/requestApproval',params:{threadId,turnId,itemId:active.id,reason:'Write the synthetic test marker?',command:active.command,cwd:active.cwd}})
   }else finish('Lab reply · '+(text.match(/(PHONE|DESK|BOT)-[0-9]+/)?.[0]??'Ready'))
 }else if(id!==undefined)answer({})
}
