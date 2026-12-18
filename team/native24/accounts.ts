const names={astra:"Codex · GPT-6.3 Astra",claude:"Claude Code",agy:"Antigravity · agy"}
function el(tag:string,text=''){const n=document.createElement(tag);n.textContent=text;return n}
export function mountAccounts(bar:HTMLElement){
 const d=document.createElement('dialog'),body=el('section'),status=el('p')
 d.id='model-settings';d.setAttribute('aria-label','设置 · 模型账号')
 const button=(title:string,fn:()=>void)=>{const b=document.createElement('button');b.textContent=title;b.onclick=fn;return b}
 let alive=true,online=true,n=0,timer=0,last='',pending=false
 function close(){n++;clearTimeout(timer);body.replaceChildren();status.textContent='';last='';d.close()}
 const settings=button('设置',()=>{if(!online||d.open)return;d.showModal();void request()})
 bar.insertBefore(settings,bar.lastChild)
 const header=el('header');header.append(el('strong','设置 · 模型账号'),button('关闭',close))
 d.append(header,el('p','仅用于当前个人工作台。授权保存在容器状态卷，工作区代码与 CLI 使用同一用户，请只运行可信项目。'),body,status)
 status.setAttribute('role','status');document.body.append(d)
 d.oncancel=e=>{e.preventDefault();close()}
 async function request(data:any={op:'state'}){
   if(pending||!alive||!online||!d.open)return
   const current=n;pending=true;clearTimeout(timer)
   if(data.op!=='state'||!last)status.textContent='正在连接…'
   try{
     const r=await fetch('/team/chat',{method:'POST',credentials:'same-origin',redirect:'error',cache:'no-store',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'nativeAccount',...data}),signal:AbortSignal.timeout(14000)})
     if(!r.ok)throw Error()
     const s=await r.json()
     if(!alive||!online||current!==n||!d.open)return
     const f=s.flow,key=JSON.stringify([f?.id,f?.step,s.previous,s.busy,s.blocked])
     status.textContent=''
     if(last!==key){
       last=key;body.replaceChildren()
       if(s.blocked)body.append(el('p','登录通道状态不确定，已暂停新授权。请联系管理员。'))
       else if(s.busy)body.append(el('p','另一会话正在授权，请稍后再试。'))
       else if(f){
         body.append(el('strong',names[f.provider]))
         if(f.step==='waiting')body.append(el('p','正在启动容器内的登录程序，请保持工作台运行…'))
         if(f.url){
           const a=document.createElement('a');a.textContent='打开厂商授权页 ↗';a.target='_blank';a.href=f.url;a.rel='noopener noreferrer';a.referrerPolicy='no-referrer'
           body.append(a)
           if(f.step==='device')body.append(el('p','仅在上方 OpenAI 页面输入以下设备码，完成后返回。'),el('strong',f.userCode))
           if(f.step==='prompt'){
             const i=document.createElement('input');i.type='password';i.autocomplete='off';i.placeholder='厂商返回的一次性授权码';i.maxLength=4095
             body.append(el('p','授权后返回此处粘贴一次性授权码。请勿输入密码、API 密钥或发送到聊天。'),i,button('完成授权',()=>{
               if(pending)return
               const answer=i.value.trim();i.value=''
               if(!answer||answer.includes(':')){status.textContent='请仅粘贴授权码。';return}
               void request({op:'submit',id:f.id,provider:f.provider,answer})
             }))
           }
         }
         if(f.step==='verifying')body.append(el('p','正在等待厂商确认…'))
         if(['success','failed'].includes(f.step))body.append(el('p',f.step==='success'?'授权成功。请新建原生会话，已有进程需重新启动。':'授权未完成，请确认个人工作台正在运行。'),button('返回账号列表',()=>void request({op:'dismiss',id:f.id,provider:f.provider})))
       }else{
         for(const [provider,title] of Object.entries(names)){
           const row=el('article'),details=el('div'),done=s.previous.includes(provider)
           details.append(el('strong',title),el('small',done?'曾授权成功 · 有效性以调用为准':'暂无授权记录'))
           row.append(details,button(done?'重新登录':'登录',()=>{if(!done||confirm('重新登录会更改后续会话使用的账号，继续吗？'))void request({op:'begin',provider})}))
           body.append(row)
         }
         body.append(el('p','授权后，从「会话」下方的容器原生会话进入。切换工作区无需重复登录。'))
       }
     }
     if(f&&!s.blocked&&!['success','failed'].includes(f.step))timer=window.setTimeout(()=>void request(),3500)
   }catch{
     if(current===n&&alive&&d.open){last='';body.replaceChildren(button('重新读取状态',()=>void request()));status.textContent='仅限已连接的个人试点工作台。请求未完成，请重新读取。'}
   }finally{pending=false;if(current!==n&&alive&&online&&d.open)void request()}
 }
 return {connected(v:boolean){online=v;settings.disabled=!v;if(!v)close()},dispose(){alive=false;close();settings.remove();d.remove()}}
}
const css=document.createElement('style')
css.textContent=`
#model-settings{margin:auto;width:min(90vw,490px);max-height:85dvh;overflow:auto;border:0;border-radius:18px;padding:20px;background:#fff;color:#122849;font:16px/1.55 system-ui;box-sizing:border-box}
#model-settings::backdrop{background:#04182d88}
#model-settings header,#model-settings article{display:flex;align-items:center;justify-content:space-between;gap:8px}
#model-settings article{padding:16px 0;border-top:1px solid #dbe4f0}
#model-settings p,#model-settings small{display:block;color:#516681;font-size:14px}
#model-settings button,#model-settings a{border:0;border-radius:9px;background:#184990;color:white;font:inherit;padding:8px 12px;text-decoration:none;white-space:nowrap;cursor:pointer}
#model-settings a{display:block;margin-top:14px;text-align:center}
#model-settings input{padding:12px;width:100%;font:inherit;box-sizing:border-box;margin-bottom:12px;border:1px solid #bdcde1;border-radius:8px}
@media(max-width:490px){#team-status>span{flex-basis:100%}#team-status>button{flex:auto}}
`
document.head.append(css)
