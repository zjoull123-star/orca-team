import {createStructuredAgentSessionOperationId} from "orca-shared/agent-session/lifecycle/operations/structured-agent-session-mutation"
import {structuredAgentSessionMessageSendMutation, structuredAgentSessionSendBody} from "orca-shared/agent-session/requests/structured-agent-session-send-mutation"
// Separate controlled test client. No bridge or test hooks are added to the product.
import {initWebDeviceKeySupport} from 'web-src/runtime/security/web-device-key-support'
import {getClientForEnvironment,requireActiveEnvironment} from 'web-src/runtime/client/web-runtime-session'
import {teamCall} from 'web-src/team-call'
window.probe=async (method,params)=>{
 await initWebDeviceKeySupport()
 const c=getClientForEnvironment(requireActiveEnvironment())
 if(method.startsWith('wrapped:'))return c.call(method.slice(8),params)
 if(method==='direct-send') {
   const message=structuredAgentSessionMessageSendMutation({...params,clientOperationId:createStructuredAgentSessionOperationId(()=>crypto.randomUUID()),body:structuredAgentSessionSendBody('DENIED',[])})
   return c.transport.call('agentSession.send',message)
 }
 if(method.startsWith('drop:')){
   if(method==='drop:agentSession.send')params=structuredAgentSessionMessageSendMutation({...params,clientOperationId:createStructuredAgentSessionOperationId(()=>crypto.randomUUID()),body:structuredAgentSessionSendBody('DESK-3',[])})
   const requests=[]
   let lost=false
   const call=async(m,p)=>{
     requests.push([m,!!p.clientMutationReplayOnly])
     const r=await c.transport.call(m,p)
     if(!lost&&r.ok&&r.result?.ok!==false){lost=true;throw Error('controlled acknowledgement loss')}
     return r
   }
   await teamCall(call,method.slice(5),params).catch(()=>{})
   return {lost,requests,pending:Object.keys(sessionStorage).filter(k=>k.startsWith('orca.team.pending.')).length}
 }
 return c.transport.call(method,params)
}
