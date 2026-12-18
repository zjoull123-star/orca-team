// Shared by the official Web preload and the Expo bridge. No message bodies or credentials in storage.
import { prepareTeamText } from './team-tools'
type Call = (method: string, params?: any, options?: any) => Promise<any>
const pending = 'orca.team.pending.'
const stop = (message: string) => ({
  ok: false,
  id: crypto.randomUUID(),
  error: { code: 'forbidden', message }
})
let known = new Map<string, any>()
// The native picker publishes an optimistic agent change before the host
// finishes switching Home. Chain edits from this picker to the exact reply
// for this Bot. Never refetch a newer version to overwrite another device.
const savingSetup = new Map<string, Promise<any>>()
async function saveBot(raw: Call, p: any, opts: any, bot: any) {
  if (!bot || bot.shareViewer) return stop('请由所有者刷新后编辑。')
  if (
    (p.updates.launch !== undefined || p.updates.agent !== undefined) &&
    (p.updates.agent ?? bot.agent) === 'claude' &&
    bot.permissionMode !== 'ask' && p.updates.permissionMode === undefined
  ) {
    p = { ...p, updates: { ...p.updates, permissionMode: 'ask' } }
  }
  if (p.updates.permissionMode !== undefined) {
    if (p.updates.permissionMode !== 'ask') return stop('仅支持按需确认。')
    if (!confirm('将「' + bot.name + '」永久保存为按需确认？'))
      return stop('已取消，权限未改变。')
  }
  const r = await raw('bots.update', { ...p, expectedUpdatedAt: p.expectedUpdatedAt ?? bot.updatedAt }, opts)
  if (r.ok) known.set(bot.id, r.result.bot)
  return r
}
const tell = (s: string) => window.dispatchEvent(new CustomEvent('team-notice', { detail: s }))
function note(key: string, record: any) {
  sessionStorage.setItem(key, JSON.stringify(record))
}
export async function reconcile(call: Call) {
  for (const key of Object.keys(sessionStorage).filter((k) => k.startsWith(pending))) {
    const { method, sessionId, id, worktree, itemId } = JSON.parse(sessionStorage.getItem(key)!)
    try {
      const found =
        method === 'worktree.create'
          ? (await call(method, { ...worktree, clientMutationReplayOnly: true })).result?.worktree
              ?.id
          : method === 'agentSession.send'
            ? (await call('agentSession.sendRecorded', { sessionId, clientMessageId: id })).result
                ?.recorded
            : method === 'agentSession.create'
              ? (await call('agentSession.history', { sessionId, direction: 'tail' })).ok
              : method === 'agentSession.respondToApproval'
                ? await call('agentSession.history', { sessionId, direction: 'tail' }).then(
                    (r) => r.ok && r.result?.page?.actionablePromptIds?.includes(itemId) === false
                  )
                : false
      if (found) {
        sessionStorage.removeItem(key)
        tell(
          method === 'worktree.create'
            ? '已找回工作区，请从列表进入。'
            : '已找到会话记录，请查看原会话。'
        )
      } else tell('操作回执未确认，请先核对工作区及原会话。系统不会自动重发。')
    } catch {
      tell('暂时无法核对，请重新连接。')
    }
  }
}
function showSubscription(v: any) {
  if (!v || typeof v !== 'object') return
  if (typeof v.description === 'string' && v.description.startsWith('公司工具池 · '))
    v.description = v.description.replace('公司工具池 · ', '公司订阅 · ')
  Object.values(v).forEach(showSubscription)
}

export async function teamCall(raw: Call, method: string, p: any, opts?: any) {
  if (['agentSession.modelCatalog','agentSession.options','agentSession.agents','bots.agentChoices'].includes(method)) {
    const r = await raw(method,p,opts)
    if (r.ok) showSubscription(r.result)
    return r
  }
  if (method === 'bots.list') {
    const r = await raw(method, p, opts)
    if (r.ok && r.result?.bots) known = new Map(r.result.bots.map((b: any) => [b.id, b]))
    return r
  }
  if (method === 'bots.create' && p.agent === 'claude' && p.permissionMode !== 'ask') {
    if (!confirm('Team 的 Claude Bot 需要按需确认工具权限。使用此设置创建吗？'))
      return stop('已取消创建。')
    p = { ...p, permissionMode: 'ask' }
  }
  if (method === 'bots.update') {
    const bot = known.get(p.botId)
    if (!bot || bot.shareViewer) return stop('请由所有者刷新后编辑。')
    if (p.expectedUpdatedAt !== undefined ||
        (p.updates.agent === undefined && p.updates.launch === undefined) ||
        !Object.keys(p.updates).every(k => k === 'launch' || k === 'agent')) {
      return saveBot(raw, p, opts, bot)
    }
    const previous = savingSetup.get(bot.id)
    const edit = previous ? previous.then(reply => {
      const saved = reply.ok && reply.result?.bot
      if (saved?.id !== bot.id || !Number.isSafeInteger(saved.updatedAt) ||
          !known.has(bot.id) || known.get(bot.id)?.shareViewer)
        return stop('上次设置未确认，请刷新后再修改。')
      return saveBot(raw, p, opts, saved)
    }) : saveBot(raw, p, opts, bot)
    savingSetup.set(bot.id, edit)
    try {
      return await edit
    } finally {
      if (savingSetup.get(bot.id) === edit) savingSetup.delete(bot.id)
    }
  }
  const owner = await confirmBotMode(raw, method, p)
  if (owner?.denied) return stop(owner.denied)
  if (owner?.saved) {
    tell('已保存按需确认，正在提交原操作…')
    try {
      const response = await perform(raw, method, p, opts, owner.bot)
      const accepted =
        response.ok && response.result?.ok !== false && response.result?.retried !== false
      tell(accepted ? '权限已保存，原请求已受理。' : '权限已保存，原操作未启动，请核对会话权限。')
      return response
    } catch (error) {
      tell('权限已保存，启动结果未知，请检查主聊天。')
      throw error
    }
  }
  const response = await perform(raw, method, p, opts, owner?.bot)
  if (response.error?.code === 'forbidden' && owner?.checked)
    tell('当前会话未获授权，请核对 Bot 和会话权限。')
  return response
}

const botStarts = new Set([
  'bots.chat.open',
  'bots.chats.open',
  'bots.session.start',
  'bots.kickoff.retry'
])
const sessionStarts = new Set([
  'agentSession.send',
  'agentSession.setOption',
  'agentSession.setTargetSelection',
  'agentSession.continueInterrupted',
  'agentSession.queuedMessageSend',
  'agentSession.queuedMessagesResume',
  'agentSession.restartResumable',
  'agentSession.reveal'
])
const deciding = new Set<string>()
async function confirmBotMode(
  raw: Call,
  method: string,
  p: any
): Promise<{ denied?: string; saved?: boolean; checked?: boolean; bot?: any } | undefined> {
  const direct = botStarts.has(method)
  if (!direct && !sessionStarts.has(method)) return
  const list = await raw('bots.list')
  if (!list.ok || !Array.isArray(list.result?.bots)) return { denied: '无法核对所有者，请刷新。' }
  const id = p?.envelope?.sessionId ?? p?.sessionId
  const selector = method === 'bots.chats.open' && p.bot ? p.bot : p?.botId
  const b = list.result.bots.find((row: any) =>
    direct
      ? row.id === selector || (!!p.bot && row.name.toLowerCase() === p.bot.toLowerCase())
      : !!id && row.chatSessionId === id
  )
  if (!b && !direct) return
  if (!b || b.shareViewer) return { denied: '请由所有者操作。' }
  if (b.agent !== 'claude' || b.permissionMode === 'ask') return { checked: true, bot: b }
  if (deciding.has(b.id)) return { denied: '权限变更正在确认中。' }
  deciding.add(b.id)
  try {
    if (
      !confirm(
        '将「' + b.name + '」永久保存为按需确认，再尝试打开或运行？即使启动失败也保留此设置。'
      )
    ) {
      tell('已取消，权限未改变，未启动。')
      return { denied: '已取消，权限未改变。' }
    }
    const save = await raw('bots.update', {
      botId: b.id,
      expectedUpdatedAt: b.updatedAt,
      updates: { permissionMode: 'ask' }
    })
    if (
      !save.ok ||
      save.result?.bot?.permissionMode !== 'ask' ||
      save.result.bot.id !== b.id ||
      save.result.bot.agent !== 'claude'
    ) {
      tell('权限保存失败或版本已变化，未启动。请刷新。')
      return { denied: '保存失败或版本冲突。' }
    }
    known.set(b.id, save.result.bot)
    return { saved: true, bot: save.result.bot }
  } finally {
    deciding.delete(b.id)
  }
}

async function perform(raw: Call, method: string, p: any, opts?: any, bot?: any) {
  if (method === 'repo.defaultCreateParent')
    return { ok: true, id: crypto.randomUUID(), result: { parentPath: '/work' } }
  if (method === 'files.browseServerDir' && (!p?.path || p.path === '~' || p.path === '/'))
    p = { path: '/work' }
  if (method === 'worktree.create') {
    if (
      p.setupDecision === 'run' ||
      p.startupAgent ||
      p.startupCommand ||
      p.startupEnv ||
      p.pushTarget ||
      p.sparseCheckout
    )
      return stop('请创建空白工作区，再打开原生会话。')
    const {
      repo,
      name,
      nameWasGenerated,
      displayName,
      displayNameKind,
      baseBranch,
      comment,
      clientMutationReplayOnly
    } = p
    p = {
      repo: repo.startsWith('id:') ? repo : 'id:' + repo,
      name,
      nameWasGenerated,
      displayName,
      displayNameKind,
      baseBranch,
      comment,
      clientMutationReplayOnly,
      setupDecision: 'skip',
      clientMutationId: p.clientMutationId ?? p.creationId ?? crypto.randomUUID()
    }
  }
  if (
    ![
      'agentSession.send',
      'agentSession.create',
      'worktree.create',
      'agentSession.respondToApproval'
    ].includes(method) ||
    p.clientMutationReplayOnly
  )
    return raw(method, p, opts)
  const id = p.clientMutationId ?? p.envelope?.clientOperationId
  if (!id) return stop('缺少操作标识。')
  const sessionId = p.envelope?.sessionId
  const key =
    pending +
    method +
    '.' +
    (sessionId ?? p.repo) +
    '/' +
    (method === 'worktree.create'
      ? p.name
      : method === 'agentSession.respondToApproval'
        ? p.itemId
        : id)
  if (sessionStorage.getItem(key)) {
    await reconcile(raw)
    return stop('请求已提交，请先核对原会话。')
  }
  const worktree = method === 'worktree.create' ? p : undefined
  const turn = await prepareTeamText(raw, method, p, bot).catch(() => ({
    error: '暂时无法连接工作台工具，请检查会话和网络。', cancel: undefined
  }))
  if (turn?.error) {
    tell(turn.error)
    return stop(turn.error)
  }
  note(key, { method, id, sessionId, worktree, itemId: p.itemId })
  try {
    const r = await raw(method, p, opts)
    if (!r.ok || r.result?.ok === false || r.result?.replayed) void turn?.cancel?.()
    sessionStorage.removeItem(key)
    return r
  } catch (e) {
    tell('回执未确认，请核对原记录。')
    await reconcile(raw)
    throw e
  }
}
