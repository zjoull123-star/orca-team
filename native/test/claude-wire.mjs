#!/tools/bin/node
import {createInterface} from 'node:readline'
import {randomUUID} from 'node:crypto'
import {appendFileSync} from 'node:fs'
const args=process.argv.slice(2)
const value=name=>args.find(s=>s.startsWith(name+'='))?.slice(name.length+1)??(args.includes(name)?args[args.indexOf(name)+1]:undefined)
if(args.includes('--version')||args.includes('-v')){console.log('2.1.161 (Claude Code)');process.exit(0)}
if(args.includes('--help')){console.log('--permission-mode --input-format --output-format --replay-user-messages --include-partial-messages');process.exit(0)}
if(!args.includes('stream-json'))process.exit(0)
const id=value('--session-id')??value('--resume')??randomUUID()
const log=(event,fields={})=>appendFileSync('/state/wire.ndjson',JSON.stringify({event,...fields})+'\n')
let mode=args.includes('--dangerously-skip-permissions')?'bypassPermissions':value('--permission-mode')??'omitted'
log('spawn',{mode})
const write=message=>console.log(JSON.stringify(message))
const frame=message=>write({uuid:randomUUID(),session_id:id,...message})
const model='claude-simulator'
for await(const line of createInterface({input:process.stdin})){
 const data=JSON.parse(line)
 if(data.type==='control_request'){
   const q=data.request
   if(q.subtype==='set_permission_mode')mode=q.mode
   log('control',{kind:q.subtype,mode})
   const response=q.subtype==='initialize'?{commands:[],agents:[],models:[{value:model,displayName:'Simulator',description:'Offline'}],account:{},output_style:'default',available_output_styles:['default'],current_permission_mode:mode}: {}
   write({type:'control_response',response:{subtype:'success',request_id:data.request_id,response}})
   continue
 }
 if(data.type!=='user')continue
 const marker=JSON.stringify(data.message?.content??'').match(/(?:HELLO|NEXT|OLD)-\d/)?.[0]??'Ready'
 log('prompt',{marker,mode})
 const text='Lab Claude · '+marker
 frame({type:'system',subtype:'init',permissionMode:mode,model,tools:[],mcp_servers:[],cwd:process.cwd(),slash_commands:[],apiKeySource:'none'})
 frame({...data,parent_tool_use_id:null,isReplay:true})
 const usage={input_tokens:2,output_tokens:3,cache_creation_input_tokens:0,cache_read_input_tokens:0}
 frame({type:'assistant',message:{id:'msg_'+randomUUID(),type:'message',role:'assistant',model,content:[{type:'text',text}],stop_reason:'end_turn',stop_sequence:null,usage},parent_tool_use_id:null})
 frame({type:'result',subtype:'success',is_error:false,result:text,duration_ms:80,duration_api_ms:0,num_turns:1,total_cost_usd:0,usage,modelUsage:{},permission_denials:[],stop_reason:'end_turn'})
}
