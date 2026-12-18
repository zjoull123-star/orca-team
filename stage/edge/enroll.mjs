import {createHash} from 'node:crypto'
import {tests} from './pilots.mjs'
function batch(names){
 const f=document.querySelector(names?'form':'#add-member'),msg=f.parentElement.querySelector('output')
 const record=s=>msg.textContent+=s+'\n'
 async function post(path,data){
   for(let i=0;i<4;i++){
     const r=await fetch(path,{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(data).toString(),redirect:'manual',cache:'no-store'})
     if(r.status!==429)return r
     record('等待限流窗口结束，请保持此页打开。')
     await new Promise(resolve=>setTimeout(resolve,62000))
   }
   throw Error()
 }
 f.onsubmit=async e=>{
   e.preventDefault()
   if(f.querySelector('button').disabled)return
   const users=names||[f.querySelector('#member-name').value.trim()]
   msg.textContent=''
   if(!users.every(n=>/^[a-z][a-z0-9_-]{2,63}$/.test(n))){record('用户名须以小写字母开头，共 3–64 位，仅限小写字母、数字、下划线和短横线。');return}
   const password=f.querySelector('input[type=password]').value
   if(password.length<12){record('密码至少需要 12 个字符。');return}
   if(new TextEncoder().encode(password).length>256){record('密码过长');return}
   f.reset()
   f.querySelector('button').disabled=true
   try{
    for(const user of users){
     record('正在添加 '+user+'…')
     const r=await post('/invites',{user})
     if(r.status===409){record(user+' 已存在或不可邀请，跳过。');continue}
     if(r.status!==201)throw Error()
     const code=(await r.text()).match(/<code id="invite-code">([A-Za-z0-9_-]{43})<\/code>/)?.[1]
     if(!code)throw Error()
     const accepted=await post('/accept-invite',{code,password})
     if(accepted.type!=='opaqueredirect'&&accepted.status!==303)throw Error()
     const check=await fetch(location.pathname==='/members'&&location.search==='?disabled=1'?'/members?disabled=1':'/members',{cache:'no-store',redirect:'error'})
     const verified=await check.text()
     if(!check.ok||!verified.includes('<strong>'+user+'</strong><span>Active</span>'))throw Error()
     record(user+' 已激活，可以登录。')
     if(!names){
       const listing=new DOMParser().parseFromString(verified,'text/html').querySelector('ul.members')
       const previous=document.querySelector('ul.members')
       if(previous&&listing)previous.replaceWith(listing)
     }
    }
    if(names)record('处理完成，请查看成员列表。')
   }catch{record('流程中止，请先核对成员列表。已存在的账号不会重置密码。')}
   finally{f.querySelector('button').disabled=false}
 }
}
export function enroll(reply,res,fail){
 let html=''
 reply.setEncoding('utf8')
 reply.on('error',()=>fail(502))
 reply.on('data',c=>{html+=c;if(html.length>262144)reply.destroy(Error())})
 reply.on('end',()=>{
  if(!reply.complete||reply.statusCode!==200||!html.includes('<div class="account"><div><strong>@OWNER@</strong><span>Administrator</span>')||!html.includes('href="/invites"'))return fail(403)
  const script='('+batch.toString()+')('+JSON.stringify(tests)+')'
  const hash=createHash('sha256').update(script).digest('base64')
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'private, no-store','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; style-src 'self'; connect-src 'self'; script-src 'sha256-"+hash+"'"})
  res.end('<!doctype html><html lang="zh"><meta name="viewport" content="width=device-width, initial-scale=1"><title>添加测试成员</title><link rel="stylesheet" href="/portal.css"><main><section class="panel narrow"><h1>添加测试成员</h1><p>'+tests.join('、')+'</p><p>仅创建普通成员，跳过已有账号。请输入测试密码，请勿使用管理员密码。受邀请限流影响，请保持页面打开约三分钟。</p><form class="stack" method="post"><input type="password" required minlength="12" autocomplete="new-password" placeholder="测试密码"><button>创建测试成员</button></form><pre><output></output></pre><a href="/members">查看成员</a></section></main><script>'+script+'</script></html>')
 })
}

export function membersForm(reply,res,out,fail){
 let html=''
 reply.setEncoding('utf8')
 reply.on('error',()=>fail(502))
 reply.on('data',s=>{html+=s;if(html.length>1048576)reply.destroy(Error())})
 reply.on('end',()=>{
  if(!reply.complete)return fail(502)
  const anchor='<p><a href="/invites">Invite a member</a></p>'
  if(html.includes(anchor)&&/<div class="account"><div><strong>[a-z][a-z0-9_-]{2,63}<\/strong><span>Administrator<\/span>/.test(html)){
   const script='('+batch.toString()+')(null)'
   const hash=createHash('sha256').update(script).digest('base64')
   out['content-security-policy']="default-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'; style-src 'self'; connect-src 'self'; script-src 'sha256-"+hash+"'"
   html=html.replace(anchor,()=>`<section class="panel narrow" lang="zh">
   <h2>添加用户</h2><form id="add-member" class="stack" method="post" action="/members">
   <label>用户名<input id="member-name" required maxlength="64" placeholder="至少 3 位，以小写字母开头" autocomplete="off" autocapitalize="none" spellcheck="false"></label>
   <label>密码<input type="password" required minlength="12" placeholder="至少 12 个字符" autocomplete="new-password"></label>
   <button type="submit">添加并激活</button></form>
   <output role="status" aria-live="polite"></output>
   <noscript>请启用 JavaScript 后添加用户。</noscript></section>
   <p><a href="/invites">改用邀请码</a></p><script>${script}</script>`)
  }
  delete out['content-length']
  delete out.etag
  res.writeHead(200,out)
  res.end(html)
 })
}
