import {getDiskBaselineSignature} from 'orca-shared/file-write/disk-baseline-signature'
const commands=new Map([
 ['pwd','/bin/pwd'],['ls','/bin/ls -1 --color=never'],
 ['git status','/usr/bin/git --no-pager --no-optional-locks -c core.fsmonitor=false status --short --ignore-submodules=all'],
 ['git diff --stat','/usr/bin/git --no-pager --no-optional-locks -c core.fsmonitor=false diff --no-ext-diff --no-textconv --ignore-submodules=all --stat'],
 ['node --version','node --version'],['python3 --version','python3 --version']
])
const clean=(s:any)=>typeof s==='string'&&/^[\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,120}$/u.test(s)&&s===s.trim()&&!/^(lost\+found|node_modules|credentials|id_rsa|id_ed25519)$|\.(key|pem|p12|pfx|env)$/i.test(s)
export function proposal(answer:string){
 try{
  const a=JSON.parse(answer.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''))
  if(a.op==='run')return commands.has(a.command)?{op:a.op,command:a.command}:null
  if(!['list','read','write'].includes(a.op)||typeof a.path!=='string')return null
  if(!(a.op==='list'&&!a.path)&&(a.path.split('/').length>8||!a.path.split('/').every(clean)))return null
  if(a.op==='write'&&(typeof a.content!=='string'||a.content.length>12000||a.content.includes('\0')))return null
  return {op:a.op,path:a.path,content:a.op==='write'?a.content:undefined}
 }catch{return null}
}
export async function operate(remote:any,key:string,a:any,current:()=>boolean,approve:(s:string)=>Promise<boolean>){
 const id=decodeURIComponent(key),worktree='id:'+id
 const check=()=>{if(!current())throw Error('工作区已变化，请核对操作结果。')}
 async function call(method:string,params:any){
  check()
  const r=await remote.call(method,params,{timeoutMs:12000})
  if(!r.ok)throw Error('操作未完成，请检查工作区、路径和权限。')
  return r.result
 }
 const w=(await call('worktree.show',{worktree})).worktree
 const root='/work/'
 if(w?.id!==id||w.hostId!=='local'||!w.path?.startsWith(root)||w.path.slice(root.length).split('/').some((s:string)=>!s||s==='.'||s==='..'))throw Error('仅支持工作卷内的本地工作区。')
 if(a.op==='run'){
  const cmd=commands.get(a.command)
  if(!cmd)throw Error()
  const nonce=crypto.randomUUID().replaceAll('-','')
  const line="printf '\\n%s\\n' "+nonce+"; /usr/bin/env -i PATH=/release/node/bin:/server/bin:/usr/local/bin:/usr/bin:/bin LC_ALL=C.UTF-8 "+cmd+"; printf '\\n%s=%s\\n' "+nonce+" \"$?\""
  const t=(await call('terminal.create',{worktree,command:line,focus:false,activate:false})).terminal
  if(!t?.handle)throw Error('未确认终端启动。')
  try{
   for(let i=0;i<24;i++){
    await new Promise(r=>setTimeout(r,350))
    const lines=(await call('terminal.read',{terminal:t.handle,limit:160})).terminal.tail
    const start=lines.indexOf(nonce),end=lines.findIndex((s:string)=>s.startsWith(nonce+'='))
    if(start>=0&&end>start)return '退出码 '+lines[end].slice(nonce.length+1)+'\n'+lines.slice(start+1,end).join('\n').slice(0,6000)
   }
   throw Error('未收到完整输出，已请求关闭本次终端。')
  }finally{await remote.call('terminal.close',{terminal:t.handle},{timeoutMs:4000}).catch(()=>{})}
 }
 const parts=a.path?a.path.split('/'):[]
 const dir=(relativePath:string)=>call('files.readDir',{worktree,relativePath,followSymlinks:false})
 async function inspect(){
 let present=true
 for(let i=0;i<parts.length;i++){
  const item=(await dir(parts.slice(0,i).join('/'))).find((e:any)=>e.name===parts[i])
  if(!item&&i===parts.length-1&&a.op==='write'){present=false;break}
  if(!item||item.isSymlink!==false||item.isDirectory!==(i<parts.length-1||a.op==='list'))throw Error('请选择现有目录或普通文件。')
 }
 return present
 }
 const present=await inspect()
 if(a.op==='list')return (await dir(a.path)).filter((e:any)=>!e.isSymlink&&clean(e.name)).map((e:any)=>e.name+(e.isDirectory?'/':'')).join('\n').slice(0,6000)||'目录为空'
 const target={worktree,relativePath:a.path}
 const read=async()=>{
  const file=await call('files.read',target)
  if(file.worktree!==id||file.relativePath!==a.path||file.truncated!==false||typeof file.content!=='string'||file.content.length>12000||file.content.includes('\0'))throw Error('仅支持 12000 字符以内的完整文本。')
  return file.content
 }
 const old=present?await read():''
 if(a.op==='read')return old||'空文件'
 if(a.op!=='write'||typeof a.content!=='string')throw Error()
 check()
 if(!await approve((present?'替换文件 '+a.path+'\n原文\n'+old:'新建文件 '+a.path)+'\n新内容\n'+a.content))return '已取消'
 if(await inspect()!==present)throw Error('路径已变化，请重新确认。')
 const opts={...target,expectedExecutionHostId:'local'}
 if(!present&&!(await call('files.createFile',opts)).ok)throw Error('新建未完成。')
 if(!present&&!await inspect())throw Error('新建文件未确认。')
 const result=await call('files.writeIfUnchanged',{...opts,content:a.content,diskPrecondition:{expectedSignature:getDiskBaselineSignature(old),requireLosslessUtf8:true}})
 if(!result.ok||await read()!==a.content)throw Error('未确认写入，文件可能已变化，请重新读取。')
 return '已写入并核对 '+a.path
}
