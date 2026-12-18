// Shared by the three read-only workspace clients. This is a text transport,
// not a second login. The host only accepts a matching browser-authorized turn.
import net from 'node:net'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
export const models=Object.freeze(JSON.parse(readFileSync(new URL('./routes.json',import.meta.url))))
export const agentFor=model=>Object.keys(models).find(k=>models[k].id===model)
export function userText(blocks) {
 if(typeof blocks==='string')return [blocks]
 if(!Array.isArray(blocks))return []
 return blocks.flatMap(b=>b&&['text','input_text'].includes(b.type)&&typeof b.text==='string'?[b.text]:[])
}
export const errors={
 forbidden:'工作台未确认这条文字或模型。请从门户重新进入，检查模型后再发送。',
 revoked:'工作台或项目授权已变化，本次请求已停止。',
 busy:'仍有工具请求在处理，请稍后再发送。',
 login:'公司工具需要重新登录，请联系管理员。',
 reserve:'当前订阅剩余额度不足，未启用额外付费。',
 unconfirmed:'未能核实可用额度或服务状态，请稍后重试。',
 unknown:'服务未确认结果，系统不会自动重发。',
 model:'当前模型不可用，请改选其他模型。'
}
export function ask(engine,blocks,signal){
 if(!['claude','agy','codex'].includes(engine))throw Error(errors.model)
 // The model never gets the full CLI input. Check only hashes of text blocks
 // against the explicit composer input. System instructions and tool output
 // from the CLI stay inside the isolated workspace.
 const candidates=userText(blocks).slice(-24)
 const parts=new Set()
 for(const s of [...candidates,candidates.join('\n')]){
  for(const v of [s,...s.split(/\n\n+/).slice(-6)]){
   const t=v.replaceAll('\r\n','\n').trim()
   if(t.length>0&&t.length<=4000)parts.add(createHash('sha256').update(t).digest('hex'))
  }
 }
 if(!parts.size)throw Error(errors.forbidden)
 return new Promise((resolve,reject)=>{
  if(signal?.aborted){reject(Error(errors.revoked));return}
  const socket=net.connect('/link/team-cli.sock')
  const stop=()=>socket.destroy()
  const timer=setTimeout(stop,302000)
  signal?.addEventListener('abort',stop,{once:true})
  socket.once('connect',()=>socket.write(JSON.stringify({engine,hashes:[...parts].slice(-80)})+'\n'))
  let buf=''
  socket.setEncoding('utf8').on('data',s=>{
   if((buf+=s).length>128000)return stop()
   if(!buf.endsWith('\n'))return
   try {
    const msg=JSON.parse(buf)
    if(msg.kind==='answer'&&msg.model===models[engine].id&&typeof msg.text==='string'&&msg.text.trim()&&msg.text.length<=20000)resolve(msg.text)
    else reject(Error(Object.hasOwn(errors,msg.reason)?errors[msg.reason]:errors.unknown))
   }catch{reject(Error(errors.unknown))}
   stop()
  })
  socket.on('error',()=>{}).on('close',()=>{
   signal?.removeEventListener('abort',stop)
   clearTimeout(timer)
   reject(Error(signal?.aborted?errors.revoked:errors.unknown))
  })
 })
}
