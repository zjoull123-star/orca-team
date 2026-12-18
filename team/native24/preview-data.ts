const worktrees = ["移动工作台", "项目讨论", "发布记录"].map((displayName, i) => ({
  worktreeId: "team::/sample/" + i,
  worktreeInstanceId: "demo-" + i,
  repoId: "team",
  repo: "Orca Team",
  branch: ["main", "feature/discussion", "release"][i],
  displayName,
  path: "/sample/" + i,
  hostId: "local",
  liveTerminalCount: 0,
  hasAttachedPty: false,
  unread: i === 1,
  isPinned: false,
  linkedPR: null,
  lastActivityAt: Date.now() - 60000 * (i + 1),
  preview: "",
  agents: [],
}));
const chats = new Map();
export function previewReply(method: string, params: any) {
  const name = method === "rpc.callInParts" ? params.method : method;
  const id = crypto.randomUUID();
  if (name === "agentSession.send") return submit(id, params);
  if (name === "agentSession.hold" || name === "agentSession.release")
    return { id, ok: true, result: {} };
  if (name === "agentSession.createSupport") return { ok: true, id, result: { supported: true } };
  if (name === "agentSession.create") chats.set(params.worktree, params.envelope.sessionId);
  if (name === "agentSession.create")
    return {
      ok: true,
      id,
      result: { ok: true, status: "accepted", value: { sessionId: params.envelope.sessionId } },
    };
  if (name === "preflight.detectAgents") return { ok: true, id, result: ["codex"] };
  if (name === "settings.get") return { ok: true, id, result: { settings: {} } };
  if (name === "repo.list")
    return {
      ok: true,
      id,
      result: { repos: [{ id: "team", name: "Orca Team", path: "/sample", kind: "git" }] },
    };
  if (name === "worktree.show")
    return {
      ok: true,
      id,
      result: { worktree: worktrees.find((w) => "id:" + w.worktreeId === params.worktree) },
    };
  if (name === "session.tabs.list")
    return {
      ok: true,
      id,
      result: {
        worktree: params.worktree.slice(3),
        snapshotVersion: chats.size + 2,
        tabs: chats.has(params.worktree)
          ? [
              {
                type: "agent-session",
                id: "structured-agent-session-" + chats.get(params.worktree),
                sessionId: chats.get(params.worktree),
                title: "Codex",
                agent: "codex",
                isActive: true,
              },
            ]
          : [],
      },
    };
  if (name === "worktree.ps")
    return { id, ok: true, result: { worktrees, totalCount: 3, truncated: false } };
  return { id, ok: false, error: { code: "unsupported", message: "Preview only" } };
}
const events = new Map<string, Set<Function>>();
const messages = new Map<string, any[]>();
function cursor(sequence: number) {
  return { epoch: "sample", sequence };
}
function snapshot(sessionId: string) {
  const items = messages.get(sessionId) ?? [];
  const head = cursor(items.length);
  return {
    type: "snapshot",
    sessionId,
    fence: 1,
    page: {
      sessionId,
      epoch: "sample",
      direction: "latest",
      fence: 1,
      items,
      removedItemIds: [],
      submissions: [],
      window: {
        oldest: items.length ? cursor(1) : null,
        newest: items.length ? head : null,
        nextCursor: head,
      },
      liveCursor: head,
      hasOlder: false,
      hasNewer: false,
    },
  };
}
export function previewStream(method: string, p: any, publish: Function) {
  if (method !== "agentSession.subscribe") return () => {};
  const id = p.sessionId;
  if (!events.has(id)) events.set(id, new Set());
  const handlers = events.get(id)!;
  handlers.add(publish);
  queueMicrotask(() => {
    if (handlers.has(publish)) publish(snapshot(id));
  });
  return () => handlers.delete(publish);
}
const seen = new Map();
function submit(id: string, p: any) {
  const { sessionId, clientOperationId } = p.envelope;
  if (seen.has(clientOperationId)) return { ...seen.get(clientOperationId), id };
  const items = messages.get(sessionId) ?? [];
  const add = (body: any) =>
    items.push({
      itemId: crypto.randomUUID(),
      revision: 1,
      sequence: items.length + 1,
      observedAt: Date.now(),
      body,
    });
  add(p.body);
  add({
    kind: "message",
    role: "assistant",
    blocks: [{ type: "text", text: "离线示例已收到消息，未调用模型。" }],
  });
  messages.set(sessionId, items);
  const head = cursor(items.length);
  const submission = {
    clientMessageId: clientOperationId,
    fence: 1,
    payloadFingerprint: p.envelope.payloadFingerprint,
    dispatchState: "accepted",
    providerItemId: items.at(-2).itemId,
    reason: null,
    submittedAt: Date.now(),
    resolvedAt: Date.now(),
  };
  const reply = {
    id,
    ok: true,
    result: { ok: true, value: { clientMessageId: clientOperationId, submission }, cursor: head },
  };
  seen.set(clientOperationId, reply);
  setTimeout(
    () =>
      events
        .get(sessionId)
        ?.forEach((f) =>
          f({
            type: "batch",
            sessionId,
            fence: 1,
            batch: { cursor: head, items, removedItemIds: [], submissions: [submission] },
          }),
        ),
    50,
  );
  return reply;
}
