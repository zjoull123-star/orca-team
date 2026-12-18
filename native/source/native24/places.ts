// Create the workspace first, then start the structured session separately:
// the Web transport cannot carry both launch outcomes in one worktree.create.
export async function blank(remote:any,p:any,_active:()=>boolean){
  const {startupAgent:_agent,createdWithAgent:_created,...rest}=p??{}
  return remote.call("worktree.create",rest,{timeoutMs:60000});
}
