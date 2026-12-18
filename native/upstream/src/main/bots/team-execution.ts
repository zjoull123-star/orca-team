// Team-only policy. Look up the live owner instead of treating a client-supplied
// bot id, provider selection or an already-open tab as authority.
import type { Bot } from '../../shared/bot-types'
import { botOfHomeWorkspace } from '../../shared/bots/bot-homes'
import { botHomes } from '../../shared/bots/bot-home-of'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'

type Roster = readonly Bot[]
let currentBots: (() => Roster) | undefined
export function bindTeamRoster(read: () => Roster) {
  if (process.env.ORCA_TEAM_WORKDIR === '/work') currentBots = read
}
function identity(bots: Roster, id: string) {
  const host = getStructuredAgentSessionHost()
  const record = host?.deps.store.getRecord(id)
  const conversation = host?.deps.store.getConversation(id)
  const home = bots.find((b) => botHomes(b).some((h) => h.sessionId === id))
  const owner = botOfHomeWorkspace(
    bots,
    conversation?.location.workspaceId ?? record?.location.workspaceId
  )
  const bot = owner ?? home
  const live = host?.deps.adapter?.runningPermissionMode?.(id)
  return { bot, record, live, conflict: !!owner && !!home && owner.id !== home.id }
}
const dangerous = new Set([
  'agentSession.reveal',
  'agentSession.setOption',
  'agentSession.setTargetSelection',
  'agentSession.send',
  'agentSession.respondToApproval',
  'agentSession.respondToQuestion',
  'agentSession.skipAsyncQuestions',
  'agentSession.restartResumable',
  'agentSession.queuedMessageSend',
  'agentSession.queuedMessagesResume',
  'agentSession.queuedMessageUpdate',
  'agentSession.continueInterrupted',
  'agentSession.release'
])
function safeSession(bots: Roster, id: string, target?: string, mode?: string) {
  const { bot, record, live, conflict } = identity(bots, id)
  if (conflict) return false
  if (!bot) return !!record
  if (bot.agent !== 'claude' && record?.provider !== 'claude' && target !== 'claude') return true
  return (
    bot.agent === 'claude' &&
    bot.permissionMode === 'ask' &&
    record?.provider === 'claude' &&
    record.permissionMode === 'ask' &&
    (live == null || live === 'ask') &&
    (!target || target === 'claude') &&
    (mode === undefined || mode === 'ask')
  )
}
export function teamExecutionAllowed(m: string, p: any, bots: Roster) {
  if (
    ['bots.chat.open', 'bots.chats.open', 'bots.kickoff.retry', 'bots.session.start'].includes(m)
  ) {
    // For the plural verb the native selector takes precedence over botId.
    const selector = m === 'bots.chats.open' && p.bot ? p.bot : p.botId
    if (typeof selector !== 'string' || (p.bot && p.botId)) return false
    const matches = bots.filter(
      (b) => b.id === selector || (p.bot && b.name.toLowerCase() === selector.toLowerCase())
    )
    if (matches.length !== 1) return false
    const b = matches[0]
    if (b.agent === 'claude' || p.agent === 'claude' || b.chatAgent === 'claude') {
      if (b.agent !== 'claude' || b.permissionMode !== 'ask' || (p.agent && p.agent !== 'claude'))
        return false
      if (b.chatSessionId && !safeSession(bots, b.chatSessionId)) return false
      if (m === 'bots.chats.open') {
        if (typeof p.chatId !== 'string') return false
        const id = p.chatId.trim().replace(/^chat:/, '')
        if (identity(bots, id).bot?.id !== b.id || !safeSession(bots, id)) return false
      }
    }
    return true
  }
  if (m === 'agentSession.create') {
    const b = botOfHomeWorkspace(
      bots,
      typeof p.worktree === 'string' ? p.worktree.replace(/^id:/, '') : null
    )
    // Use bots.session.start for a new Claude chat in a Bot workspace.
    if (b && (b.agent === 'claude' || p.agent === 'claude')) return false
  }
  if (!dangerous.has(m)) return true
  const id = p.envelope?.sessionId ?? p.sessionId
  if (typeof id !== 'string' || (p.sessionId && p.sessionId !== id)) return false
  if (!safeSession(bots, id, p.targetSelection?.agent, p.targetSelection?.permissionMode))
    return false
  if (identity(bots, id).bot?.agent === 'claude') {
    for (const opts of [p.options, p.selection, p.targetSelection?.options]) {
      if (opts?.permissionMode !== undefined && opts.permissionMode !== 'ask') return false
    }
  }
  return true
}

// The actual provider boundary also covers delayed dispatch, queued work, steers,
// old tabs and a concurrent switch. Never rely on a successful settings write.
export function assertTeamClaude(id: string, mode: string | undefined, workspace?: string) {
  if (process.env.ORCA_TEAM_WORKDIR !== '/work') return
  if (!currentBots) throw Error('Bot roster unavailable')
  const bots = currentBots()
  const state = identity(bots, id)
  const owner = botOfHomeWorkspace(bots, workspace)
  if (!state.bot && !owner && state.record) return
  if (
    !state.bot ||
    (owner && state.bot.id !== owner.id) ||
    mode !== 'ask' ||
    !safeSession(bots, id, 'claude')
  )
    throw Error('Claude Bot requires confirmed ask permissions on this session')
}
