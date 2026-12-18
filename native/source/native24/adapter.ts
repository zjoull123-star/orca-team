
import {createMobileStructuredAgentSession} from "mobile-src/session/native-chat/agent-session/mobile-structured-agent-session-launch"
import {mountDesk} from "./desk";
import {place,blank} from "./places";
import { allowed, watch } from "./transport";

import { previewReply, previewStream } from "./preview-data";
import { createBridgeHost } from "mobile-src/mobile-web-shell/host-bridge/bridge-host";
import {
  closeActiveRuntimeClients,
  subscribeWebRuntimeStatus,
} from "web-src/runtime/client/web-runtime-session";
declare const BUILD: string, ROUTES: { pathname: string }[];
const bundlePath=location.pathname
const entry = (document.currentScript as HTMLScriptElement).dataset.entry!;
const noop = () => {};
const demo = location.hostname === "127.0.0.1" && location.search === "?preview" && !location.hash;
import {bar,label,portal,phase,connect} from "web-src/team-entry"
async function start() {
  const remote = demo ? null : await connect();
  let recovering=false
  function recover(){
    if(recovering || left || retired || !remote)return
    recovering=true
    // Only remount after the paired host has returned, never replay user actions.
    const resume=async()=>{
      try{
        const r=await remote.call('status.get',undefined,{force:true,timeoutMs:4000})
        if(!left && !retired && r.ok){location.replace(bundlePath);return}
      }catch{}
      if(!left && !retired)label.textContent='连接中断，请重连'
    }
    window.addEventListener('online',resume,{once:true})
    setTimeout(resume,600)
  }

  const desk=remote?mountDesk(bar,()=>client,remote,href=>{
    sessionStorage.setItem('team.route',href)
    location.replace(bundlePath)
  }):null; const disposeChat=()=>desk?.dispose();
  let state = "connected";
  let retired = false;
  const subscriptions = new Set<() => void>();
  let stop = () => {};
  let host: ReturnType<typeof createBridgeHost> | undefined;
  const interrupted = new Set<string>();
  function retire() {
    if (retired) return;
    retired = true;
    disposeChat();
    stop();
    for (const cancel of subscriptions) cancel();
    subscriptions.clear();
    host?.dispose();
    closeActiveRuntimeClients();
  }
  let last = remote ? Date.now() : null;
  const listeners = new Set<(s: string) => void>();
  if (remote) label.textContent = "已连接";
  const unsubscribe = remote
    ? subscribeWebRuntimeStatus((s) => {
        const next =
          s.verification === "blocked"
            ? "auth-failed"
            : s.transport === "disconnected"
              ? "disconnected"
              : s.verification === "verified" && s.transport === "ready"
                ? "connected"
                : "reconnecting";
        if (
          retired ||
          next === state ||
          (s.transport === "ready" && s.verification === "checking" && state === "connected")
        )
          return;
        state = next;
        desk?.connected(next==="connected");
        if (state === "auth-failed") {
          retire();
          document.getElementById("root").replaceChildren();
          portal.textContent = "返回登录";
          label.textContent = "授权失效，请从门户重新进入";
          return;
        }
        if (state === "connected") last = Date.now(); else if (state==="disconnected") recover();
        label.textContent =
          state === "connected"
            ? "已连接"
            : state === "auth-failed"
              ? "授权失效，请从门户重新进入"
              : "工作台连接中断";
        for (const f of listeners) f(state);
      })
    : noop;
  stop = unsubscribe;
  if (retired) {
    stop();
    return;
  }
  const startedWorktrees = new Set<string>();
  const client = {
    notifyForeground: () => remote?.call("status.get").catch(noop),
    getState: () => state,
    getLastConnectedAt: () => last,
    getReconnectAttempt: () => 0,
    onStateChange: (f) => {
      listeners.add(f);
      return () => listeners.delete(f);
    },
    sendRequest: async (method, params, opts) => {
      // The web transport supports structured chat, not both launch.v2 outcomes.
      // Refuse before dispatch so mobile can use its own worktree.create fallback.
      if(!retired && state==="connected" && method==="agent.launchReplay" && params?.target?.kind==="create-worktree")
        return {ok:false,id:crypto.randomUUID(),error:{code:"agent_launch_replay_unsupported",message:"Use worktree.create"}};
      let catalog
      if (!retired && state==='connected' && remote &&
          (method==='agentSession.setOption'||method==='agentSession.setTargetSelection')) {
        const result=await remote.call('bots.agentChoices',{})
        if (result.ok && Array.isArray(result.result?.teamCatalog)) catalog=result.result.teamCatalog
      }
      // Only a policy refusal before dispatch permits the stock ID fallback.
      if(!retired && state==='connected' && !allowed(method,params,catalog))
        return {ok:false,id:crypto.randomUUID(),error:{code:'forbidden',message:'Unavailable on this workbench'}}
      if (
        retired ||
        state !== "connected" ||
        (["agentSession.send","agentSession.respondToApproval","agentSession.respondToQuestion","agentSession.skipAsyncQuestions","agentSession.queuedMessageSend","agentSession.queuedMessagesResume","agentSession.continueInterrupted"].includes(method)
          && interrupted.size>0 && (interrupted.has("*")||! (params?.envelope?.sessionId ?? params?.sessionId) || interrupted.has(params?.envelope?.sessionId ?? params?.sessionId)))
      )
        return {
          ok: false,
          id: crypto.randomUUID(),
          error: { code: "unsupported", message: "Unavailable" },
        };

      // Only a structured launch in the current paired runtime. Never fall through to a shell.
      if (!demo && method==="agent.launchReplay") {
        const {nativeChatDefault,...args}=params
        params={...args,surface:"chat"}
      }
      if (demo && method === "agent.launchReplay")
        return {
          ok: false,
          id: crypto.randomUUID(),
          error: { code: "agent_launch_replay_unsupported", message: "Use structured chat" },
        };
      if (remote && method==="worktree.create") {
        const agent=params?.startupAgent;
        if(agent && (params.createdWithAgent!==agent || !["codex","claude","antigravity"].includes(agent) ||
          Object.keys(params).some(k=>!["repo","name","displayName","displayNameKind","nameWasGenerated","comment","clientMutationId","clientMutationReplayOnly","createdWithAgent","startupAgent","approvedSetupHash","setupDecision"].includes(k)) ||
          ![undefined,"inherit","skip"].includes(params.setupDecision)))
          return {ok:false,id:crypto.randomUUID(),error:{code:"unsupported",message:"暂不支持此启动选项，请先创建空白工作区。"}};
        const active=()=>!retired && state==="connected";
        const result = await blank(remote,agent?{...params,startupAgent:undefined,createdWithAgent:undefined}:params,active);
        const worktree=result.ok && result.result?.worktree?.id;
        if(agent && typeof worktree==="string" && worktree && active() && !params.clientMutationReplayOnly && !startedWorktrees.has(worktree)){
          startedWorktrees.add(worktree);
          try{
            const started=await createMobileStructuredAgentSession(client,worktree,agent);
            if(started.kind!=="created")throw Error();
          }catch{
            if(active())result.result.warning="工作区已创建，会话启动未确认，请先查看工作区标签。";
          }
        }
        if (retired || state !== "connected") throw Error("Workspace closed");
        return result;
      }
      if (remote && ["repo.add","repo.create","repo.defaultCreateParent","files.browseServerDir"].includes(method)) {
        const reply = await place(remote,method,params,()=>!retired && state==="connected");
        if (retired || state !== "connected") throw Error("Workspace closed");
        return reply;
      }
      if (demo) return previewReply(method, params);
      const response = await remote!.call(method, params, opts);
      if (retired) throw Error("Workspace closed");
      return response;
    },
    subscribe: (method, params, deliver) => {
      if (retired) return noop;
      const cancel = demo
        ? previewStream(method, params, deliver)
        : watch(
            remote,
            method,
            params,
            (event) => {
              if (
                method === "agentSession.subscribe" &&
                ["snapshot", "reset"].includes(event?.type) &&
                interrupted.delete(params.sessionId)
              )
                label.textContent = "已连接";
              deliver(event);
            },
            () => !retired && state === "connected",
            () => {
              if (retired) return;
              if (method === "agentSession.subscribe") recover()
              if (method !== "agentSession.subscribe") {
                if (method === "agentSession.subscribeStatus") {
                  interrupted.add("*");
                }
                label.textContent = "工作台状态同步中断，请重新连接";
                return;
              }
              interrupted.add(params.sessionId);
              label.textContent = "对话中断，请重新连接核对消息";
            },
          );
      subscriptions.add(cancel);
      return () => {
        subscriptions.delete(cancel);
        cancel();
      };
    },
  };
  const id = "team";
  const channel = (window.orcaBridge = {
    onmessage: null,
    postMessage: (json) => queueMicrotask(() => host?.receive(json)),
  });
  const unavailable = () => {
    label.textContent = "当前 Web 版暂不支持此操作";
  };
  host = createBridgeHost({
    client,
    post: async (data) => queueMicrotask(() => channel.onmessage?.({ data })),
    buildId: BUILD,
    sessionId: crypto.randomUUID(),
    route: resumeRoute(),
    pageRoutes: ROUTES.map((r) => r.pathname),
    routeGrants: ["storage", "navigate"],
    ownsHostArea: true,
    sessionEstablished: false,
    host: {
      id,
      name: demo ? "示例团队" : "Orca Team",
      endpoint: "wss://" + location.host,
      lastConnected: last ?? 0,
    },
    colorScheme: "light",
    readClientIdentity: () => null,
    readStorage: () => ({ storage: {}, storageOversize: [] }),
    onStorageWrite: noop,
    onNavigate: unavailable,
    serveNativeVerb: () => Promise.reject(Error("Unsupported")),
    onExternalLink: unavailable,
    onHaptic: noop,
    onNavigateBack: () => "nothing-to-pop",
    onPageFault: unavailable,
    onPageReady: noop,
    onPagePainted: pinDocument,
    onPageBackClaim: noop,
    onPageLocation: href=>{sessionStorage.setItem("team.route",href);desk?.route(href);pinDocument()},
    onRouteParamClear: noop,
    onRouteRefused: unavailable,
    onDiagnostic: noop,
  });
  window.addEventListener(
    "pagehide",
    () => {
      retire();
      document.getElementById("root").replaceChildren();
    },
    { once: true },
  );
  window.addEventListener("pageshow", (e) => {
    if (e.persisted) location.reload();
  });
  const script = document.createElement("script");
  script.type = "module";
  script.src = entry;
  script.onerror = unavailable;
  document.head.append(script);
}
let left = false;
window.addEventListener("pagehide", () => { left = true }, {once:true});
start().catch(async () => {
  closeActiveRuntimeClients();
  label.textContent = "工作台未连接";
  const root = document.getElementById("root")!;
  const info = document.createElement("p");
  const reason = phase === "EXPIRED" ? "未能确认本次配对，请从门户重新打开并及时确认。" :
    phase === "IDENTITY" ? "设备保存的服务器身份与新配对不一致，请联系管理员。" :
    phase === "CHANNEL" ? "工作台实时连接失败，请点重新连接。" :
    phase === "SAVED" ? "此浏览器没有可用配对，请从门户重新打开。" :
    "工作台初始化失败，请从门户重新打开。";
  info.textContent = reason + "（WB-" + phase + "）";
  info.style.cssText = "padding:20px;line-height:1.65";
  root.replaceChildren(info);
});

// Expo reports its route over the native bridge, then also updates HTML5 history.
// Preserve its history.state and popstate stack without navigating off the immutable release.
const replace=history.replaceState.bind(history)
let painted=false
function pinDocument(){
 painted=true
 if(location.pathname!==bundlePath)replace(history.state,'',bundlePath)
}
for(const method of ['pushState','replaceState'] as const){
 const original=history[method].bind(history)
 history[method]=(data,title,url)=>{
   original(data,title,url)
   if(painted && location.pathname.startsWith('/h/team'))pinDocument()
 }
}
window.addEventListener('popstate',()=>{if(painted)queueMicrotask(pinDocument)})
function resumeRoute(){
 const saved=sessionStorage.getItem('team.route')??''
 const work=/^\/h\/team\/session\/([^/?#]+)/.exec(saved)
 if(work){
   const paneKey=new URL(saved,location.origin).searchParams.get('paneKey')
   return {pathname:'/h/team/session/'+work[1],...(paneKey?{params:{paneKey}}:{})}
 }
 return {pathname:'/h/team'}
}
