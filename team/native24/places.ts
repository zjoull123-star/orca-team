// The Team work volume, never the Orcad profile or the VM filesystem.
const root = "/work";
const valid = (s:unknown):s is string => typeof s==="string" && !!s &&
  s===s.trim() && !s.startsWith(".") && s!=="lost+found" &&
  !/[\\/\x00-\x1f\x7f]/.test(s) && new TextEncoder().encode(s).length<=255;
export async function place(remote:any, method:string, params:any, active:()=>boolean) {
  const id = crypto.randomUUID();
  const fail=(message:string)=>({id,ok:false,error:{code:"unsupported",message}});
  if(method==="repo.defaultCreateParent")return {id,ok:true,result:{parentPath:root}};
  const create=method==="repo.create";
  const raw=create?params?.parentPath:params?.path;
  const path=raw==="~"?root:typeof raw==="string"&&raw.startsWith("~/")?root+raw.slice(1):raw;
  const denied=()=>fail("请选择当前工作台的工作目录（"+root+"）。");
  if(typeof path!=="string" || (path!==root&&!path.startsWith(root+"/")))return denied();
  const parts=path===root?[]:path.slice(root.length+1).split("/");
  if(parts.length>8||!parts.every(valid))return denied();
  let current=root;
  for(const next of [...parts,null]){
    if(!active())return denied();
    const response=await remote.call("files.browseServerDir",{path:current});
    if(!active() || !response.ok)return fail("无法读取工作目录，请重新连接工作台。");
    const data=response.result;
    if(data?.resolvedPath!==current||!Array.isArray(data.entries))return denied();
    const entries=data.entries.filter((e:any)=>e.isDirectory&&!e.isSymlink&&valid(e.name));
    if(next!==null){
      if(!entries.some((e:any)=>e.name===next))return denied();
      current+="/"+next;
      continue;
    }
    const git=data.entries.some((e:any)=>e.name===".git"&&!e.isSymlink);
    if(method==="repo.add"){
      if(current===root)return fail("请选择工作目录下的子文件夹。");
      if(params.kind!==(git?"git":"folder"))return denied();
      return remote.call("repo.add",{path:current,kind:params.kind});
    }
    if(!create)return {id,ok:true,result:{resolvedPath:current,pathFlavor:"posix",entries,isGitRepo:git}};
    if(params.kind!=="git"||!valid(params.name))return fail("请填写有效的仓库名称。");
    if(data.entries.some((e:any)=>e.name===params.name))return fail("此处已有同名文件或目录，请更换名称。");
    const reply=await remote.call("repo.create",{parentPath:current,name:params.name,kind:"git"},{timeoutMs:60000});
    if(reply.ok && reply.result?.errorCode==="gitIdentityMissing"){
      if(!active() || !await chooseFolder(params.name) || !active())return fail("未创建仓库。请先配置 Git 提交身份。");
      const check=await remote.call("files.browseServerDir",{path:current});
      if(!active()||!check.ok||check.result?.resolvedPath!==current||!Array.isArray(check.result.entries)||check.result.entries.some((e:any)=>e.name===params.name))return denied();
      return remote.call("repo.create",{parentPath:current,name:params.name,kind:"folder"},{timeoutMs:60000});
    }
    return reply;
  }
  return denied();
}
export async function blank(remote:any,p:any,active:()=>boolean){
  const deny={ok:false,id:crypto.randomUUID(),error:{code:"unsupported",message:"请选择工作台仓库并创建空白工作区。"}};
  if(!p || typeof p.repo!=="string" || !p.repo.startsWith("id:") ||
    !valid(p.name) || p.startupAgent || p.createdWithAgent || p.setupDecision==="run")return deny;
  const list=await remote.call("repo.list");
  if(!active()||!list.ok||!list.result.repos?.some((r:any)=>"id:"+r.id===p.repo && r.path?.startsWith(root+"/") && r.path.slice(root.length+1).split("/").every(valid)))return deny;
  const {repo,name,displayName,displayNameKind,nameWasGenerated,comment,clientMutationId,clientMutationReplayOnly}=p;
  return remote.call("worktree.create",{repo,name,displayName,displayNameKind,nameWasGenerated,comment,clientMutationId,clientMutationReplayOnly,setupDecision:"skip"},{timeoutMs:60000});
}
function chooseFolder(name:string):Promise<boolean>{
  return new Promise(resolve=>{
    const dialog=document.createElement("dialog");
    dialog.style.cssText="max-width:min(340px,88vw);box-sizing:border-box;border:0;border-radius:18px;padding:22px;color:#142844;background:white;line-height:1.55";
    const title=document.createElement("strong");
    title.textContent="改用普通文件夹？";
    const detail=document.createElement("p");
    detail.style.overflowWrap="anywhere";
    detail.textContent="此工作台尚未设置 Git 提交身份。可将「"+name+"」创建为普通文件夹项目，支持创建工作区，不支持 Git 分支或独立工作树。";
    const no=document.createElement("button"),yes=document.createElement("button");
    no.textContent="取消";yes.textContent="创建普通文件夹";
    for(const b of [no,yes]) b.style.cssText="padding:12px;border:0;border-radius:9px;font-size:15px;margin:3px;background:#e9eef7;color:#183458";
    yes.style.background="#164793";yes.style.color="white";
    dialog.append(title,detail,no,yes);
    document.body.append(dialog);
    const cancel=()=>finish(false);
    const timer=setTimeout(cancel,45000);
    function finish(value:boolean){
      clearTimeout(timer);
      window.removeEventListener("pagehide",cancel);
      dialog.remove();
      resolve(value);
    }
    no.onclick=cancel;
    yes.onclick=e=>finish(e.isTrusted);
    dialog.oncancel=cancel;
    window.addEventListener("pagehide",cancel);
    try{dialog.showModal()}catch{cancel()}
  });
}
