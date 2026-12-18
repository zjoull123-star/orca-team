// Turn the official company's text-only CLI result into Responses SSE for
// the original Codex client's normal chat journal. There is no tool output.
import {randomUUID} from 'node:crypto'
import {ask,errors,subscriptionModels} from './drivers.mjs'
export async function respond(res,payload,engine) {
 const abort=new AbortController()
 res.once('close',()=>abort.abort())
 const id='resp_'+randomUUID().replaceAll('-',''),mid='msg_'+randomUUID().replaceAll('-','')
 let seq=0
 const event=(type,data)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:seq++,...data})+'\n\n')
 const base={id,object:'response',created_at:Math.floor(Date.now()/1000),model:payload.model,output:[]}
 res.writeHead(200,{'content-type':'text/event-stream','cache-control':'no-store'})
 event('response.created',{response:{...base,status:'in_progress'}})
 const keep=setInterval(()=>res.write(': working\n\n'),13000)
 try {
  const user=Array.isArray(payload.input)?payload.input.findLast(m=>m.role==='user'):null
  const text=await ask(engine,user?.content??(typeof payload.input==='string'?payload.input:[]),abort.signal,payload.model,await subscriptionModels(engine))
  if(abort.signal.aborted)return
  const at={item_id:mid,output_index:0,content_index:0}
  const item={id:mid,type:'message',role:'assistant',status:'in_progress',content:[]}
  const part={type:'output_text',text,annotations:[]}
  event('response.output_item.added',{output_index:0,item})
  event('response.content_part.added',{...at,part:{...part,text:''}})
  event('response.output_text.delta',{...at,delta:text})
  event('response.output_text.done',{...at,text})
  event('response.content_part.done',{...at,part})
  const complete={...item,status:'completed',content:[part]}
  event('response.output_item.done',{output_index:0,item:complete})
  event('response.completed',{response:{...base,status:'completed',output:[complete]}})
 }catch(e){
  const message=Object.values(errors).includes(e.message)?e.message:errors.unknown
  if(!abort.signal.aborted)event('response.failed',{response:{...base,status:'failed',error:{code:'invalid_request_error',message}}})
 }finally{clearInterval(keep);res.end()}
}
