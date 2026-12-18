// Shared by the three read-only workspace clients. This is a text transport,
// not a second login. The host only accepts a matching browser-authorized turn.
import net from 'node:net'
import {readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
export const models=Object.freeze(JSON.parse(readFileSync(new URL('./routes.json',import.meta.url))))
const catalog=JSON.parse(readFileSync(new URL('./team-models.json',import.meta.url))).models
export const localModels=catalog.filter(m=>m.slug===models.qwen.id)
export const agentFor=(model,listed)=>model===models.qwen.id?'qwen':
 listed?.some(m=>m.modelId===model)?'codex':undefined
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
// A catalog read uses the enrolled workbench socket, never a login or a
// separate network connection. Only the host can choose a subscription.
export function subscriptionModels(engine){
 if(!['agy','codex','claude'].includes(engine))throw Error(errors.model)
 return new Promise((resolve,reject)=>{
  const socket=net.connect('/link/team-cli.sock')
  let buf=''
  const fail=()=>{socket.destroy();reject(Error(errors.model))}
  socket.setTimeout(25000,fail)
  socket.once('error',fail)
  socket.once('connect',()=>socket.write(JSON.stringify({list:engine})+'\n'))
  socket.setEncoding('utf8').on('data',chunk=>{
   if((buf+=chunk).length>65536)return fail()
   if(!buf.endsWith('\n'))return
   try{
    const msg=JSON.parse(buf)
    if(msg.kind!=='models'||!Array.isArray(msg.rows)||!msg.rows.length||msg.rows.length>128||
       msg.rows.some(m=>typeof m.modelId!=='string'||typeof m.name!=='string'||/[\t\r\n]/.test(m.modelId+m.name)||
         (engine!=='agy'&&(!Array.isArray(m.efforts)||m.efforts.some(level=>typeof level!=='string')))))return fail()
    resolve(msg.rows)
    socket.destroy()
   }catch{fail()}
  })
  socket.once('close',()=>reject(Error(errors.model)))
 })
}
export const agyModels=()=>subscriptionModels('agy')
export function ask(engine,blocks,signal,model,listed){
 if(!['claude','agy','codex'].includes(engine)||
   !listed?.some(m=>m.modelId===model))throw Error(errors.model)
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
  socket.once('connect',()=>socket.write(JSON.stringify({engine,model,hashes:[...parts].slice(-80)})+'\n'))
  let buf=''
  socket.setEncoding('utf8').on('data',s=>{
   if((buf+=s).length>128000)return stop()
   if(!buf.endsWith('\n'))return
   try {
    const msg=JSON.parse(buf)
    if(msg.kind==='answer'&&msg.model===model&&typeof msg.text==='string'&&msg.text.trim()&&msg.text.length<=20000)resolve(msg.text)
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
