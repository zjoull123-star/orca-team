// Only the bundled mobile client invokes this adapter. Authorization stays on the Team gateway and Orcad.
const reads = new Set([
  "files.readDir","files.list","files.listAll","files.read","files.stat","files.readChunk","files.pathsExist",
  "git.status","git.diff","git.branchDiff","git.history","git.refs","git.upstreamStatus","git.checkIgnored","git.localBranches",
  "terminal.list","terminal.read","terminal.show","terminal.getDisplayMode","agentSession.agents",
  "status.get",
  "worktree.ps",
  "worktree.lineageList", "bots.groups.list",
  "worktree.show",
  "worktree.listRetiredNames",
  "repo.list",
  "bots.avatar.read", "bots.upNext.unseen", "bots.list", "bots.roster", "bots.chats", "bots.chats.own", "bots.chatTree",
  "bots.activity", "bots.agentChoices", "bots.items.owner.list", "bots.items.owner.show",
  "agentSession.find","agentSession.earlierOperations","bots.chats.unseen",
  "repo.hooks",
  "mobileRelay.projectSections",
  "settings.get",
  "settings.getAgentLaunch",
  "preflight.detectAgents",
  "session.tabs.list",
  "agentSession.createSupport",
  "agentSession.history",
  "agentSession.currentRequests",
  "agentSession.item",
  "agentSession.modelCatalog",
  "agentSession.options",
  "agentSession.commands",

  "rpc.readStagedReply",
]);
import {teamSelectionAllowed, type TeamBotModel} from 'orca-shared/team-models'
const writes = new Set([
  "files.writeIfUnchanged","files.write","files.createFile","git.stage","git.unstage","git.bulkStage","git.bulkUnstage",
  "terminal.send","terminal.create","terminal.resizeForClient","terminal.ackOutput","session.tabs.createTerminal",
  "worktree.create", "repo.add", "repo.create", "repo.defaultCreateParent", "files.browseServerDir",
  "worktree.activate","agentSession.reveal","agentSession.acknowledgeAttention","bots.chats.open","bots.chats.seen",
  "session.tabs.activate",
  "agentSession.sendRecorded", "agentSession.restartResumable",
  "agentSession.create",
  "agentSession.hold",
  "agentSession.release",
  "agentSession.send",
  "agentSession.cancel", "agentSession.respondToApproval", "agentSession.respondToQuestion",
  "agentSession.skipAsyncQuestions", "agentSession.rename", "agentSession.continueInterrupted",
  "agentSession.queuedMessageDelete", "agentSession.queuedMessageMove",
  "agentSession.queuedMessageSend", "agentSession.queuedMessageUpdate",
  "agentSession.queuedMessageEditHold", "agentSession.queuedMessagesResume",
   "bots.upNext.seen",
  "bots.update","bots.groups.create","bots.groups.read","bots.groups.update","bots.create", "bots.session.start", "bots.chat.open", "bots.kickoff.retry",
  "bots.items.owner.opened",
]);
const streams = new Set([
  "terminal.subscribe","files.watch","runtime.clientEvents.subscribe",
  "session.tabs.subscribe",
  "agentSession.subscribe",
  "agentSession.subscribeStatus",
]);
const launchFields=new Set(["agent","surface","nativeChatDefault","operationId","target","prompt","sessionOptions","chatOptions","launchSource","paneKey","sessionId","placement"])
export function allowed(method: string, params: any, catalog?: readonly TeamBotModel[]) {
  if (method === "agentSession.setOption" || method === "agentSession.setTargetSelection")
    return teamSelectionAllowed(method,params,catalog)
  if (method === "agent.launchReplay")
    return params?.target?.kind==="existing" && typeof params.target.worktree==="string"
      && /^id:.+/.test(params.target.worktree)
      && Object.keys(params.target).every(k=>k==="kind"||k==="worktree")
      && Object.keys(params).every(k=>launchFields.has(k))
      && (params.surface===undefined||params.surface==="chat")
      && (params.nativeChatDefault===undefined||params.nativeChatDefault===true)
  if (method === "rpc.callInParts") return reads.has(params?.method);
  return reads.has(method) || writes.has(method);
}
export function watch(remote, method, params, deliver, current, failed) {
  if (!streams.has(method) || !current()) return () => {};
  const ctrl = new AbortController();
  let handle;
  function stop() {
    if (ctrl.signal.aborted) return;
    ctrl.abort();
    handle?.unsubscribe();
  }
  function fail() {
    if (ctrl.signal.aborted) return;
    stop();
    failed();
  }
  remote
    .subscribe(
      method,
      params,
      {
        onResponse: (r) => {
          if (ctrl.signal.aborted || !current()) return;
          if (!r.ok) return fail();
          if (r.result?.type === "end") {
            if(method==="agentSession.subscribeStatus" || method==="agentSession.subscribe") return fail();
            stop();
            return;
          }
          if (method === "agentSession.subscribe" && r.result?.sessionId !== params.sessionId)
            return fail();
          deliver(r.result);
        },
        onClose: fail,
        onError: fail,
        onTransportInterrupted: fail,
      },
      { signal: ctrl.signal },
    )
    .then((sub) => {
      if (ctrl.signal.aborted) sub.unsubscribe();
      else handle = sub;
    })
    .catch(fail);
  return stop;
}
