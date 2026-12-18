import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { teamBotLaunchAllowed, teamBotModels, teamCloudRows, teamSelectionAllowed, type TeamBotModel, type TeamCloudModel } from '../../../../shared/team-models'
import type { AgentSessionModelOption } from '../../../../shared/agent-session/options/model-catalog/agent-session-model-option'
import { readTeamAgyListing } from '../../../antigravity/antigravity-model-listing'
import {teamExecutionAllowed} from '../../../bots/team-execution'
import type {Bot} from '../../../../shared/bot-types'
// Team personal distribution 1.4.310. Dispatch only in a dedicated, unshared, no-network
// personal container. Upstream schemas, device revisions & resource ownership still apply.
import { realpathSync } from 'node:fs'
import type { RpcRequest } from '../core'

type TeamListing = { rows: TeamBotModel[]; models: AgentSessionModelOption[] }
const reading = new Map<string, Promise<TeamListing>>()
const levelLabel: Record<string,string> = {none:'None', minimal:'Minimal', low:'Low', medium:'Medium', high:'High',
  xhigh:'Extra high', max:'Max', ultra:'Ultra', persistent:'Persistent'}
// The private account service owns caching. Deduplicate only in-flight reads
// here, so an account switch can neither retain nor validate a stale choice.
export async function teamListing(agent: string): Promise<TeamListing> {
  if (process.env.ORCA_TEAM_WORKDIR !== '/work') return {rows:[],models:[]}
  if (agent === 'antigravity') return readTeamAgyListing()
  if (agent !== 'codex' && agent !== 'claude') return {rows:[],models:[]}
  const current = reading.get(agent)
  if (current) return current
  const task = (async (): Promise<TeamListing> => {
    let source: TeamCloudModel[] = []
    let cloud: TeamBotModel[] = []
    try {
      const {stdout} = await promisify(execFile)('/server/bin/' + agent, ['--team-models'],
        {encoding:'utf8', timeout:25500, maxBuffer:65536})
      const data = JSON.parse(stdout)
      cloud = teamCloudRows(agent, data)
      source = data
    } catch { /* A failed cloud listing must not hide installed Qwen. */ }
    const rows = [...teamBotModels.filter(r => r.agent === agent), ...cloud]
    const models = rows.map(r => ({
      id:r.id, label:r.label,
      isDefault:agent === 'codex' ? r.engine === 'qwen' : (source.find(m => m.isDefault)?.modelId ?? rows[0]?.id) === r.id,
      ...(r.defaultEffort ? {defaultEffort:r.defaultEffort} : {}),
      declaredDefaultEffort:r.defaultEffort,
      efforts:r.efforts.map(value => ({value, label:levelLabel[value] ?? value}))
    }))
    return {models,rows}
  })().finally(()=>reading.delete(agent))
  reading.set(agent,task)
  return task
}
export async function teamChoices(agents: readonly string[]) {
  const sources = ['codex','claude','antigravity'].filter(a => agents.includes(a))
  return (await Promise.all(sources.map(teamListing))).flatMap(listing => listing.rows)
}
export const teamMethods = new Set(
  `
status.get pairing.registerDeviceKey runtime.clientCapabilities.update runtime.clientEvents.subscribe
runtime.clientEvents.unsubscribe rpc.readStagedReply ui.get settings.get settings.getAgentLaunch
settings.getTerminalQuickCommands preflight.detectAgents mobileRelay.projectSections project.list projectGroup.list folderWorkspace.list folderWorkspace.show
worktree.list worktree.ps worktree.show worktree.detectedList worktree.listRetiredNames
worktree.lineageList worktree.create worktree.activate repo.list repo.show repo.hooks repo.gitAvailable
repo.defaultCreateParent repo.create repo.add repo.searchRefs repo.baseRefDefault
session.tabs.list session.tabs.listAll session.tabs.activate session.tabs.openFile
session.tabs.createTerminal session.tabs.terminalShellChoices session.tabs.subscribe session.tabs.subscribeAll
session.tabs.unsubscribe session.tabs.unsubscribeAll
agentSession.reveal agentSession.earlierOperations agentSession.acknowledgeAttention agentSession.agents agentSession.createSupport agentSession.create agentSession.send agentSession.sendRecorded
agentSession.hold agentSession.release agentSession.restartResumable agentSession.find agentSession.history
agentSession.currentRequests agentSession.item agentSession.modelCatalog agentSession.options agentSession.setOption agentSession.setTargetSelection
agentSession.commands agentSession.subscribe agentSession.unsubscribe agentSession.subscribeStatus
agentSession.subscribeTurnCompletions agentSession.cancel agentSession.respondToApproval
agentSession.respondToQuestion agentSession.skipAsyncQuestions agentSession.rename
agentSession.continueInterrupted agentSession.queuedMessageDelete agentSession.queuedMessageMove
agentSession.queuedMessageSend agentSession.queuedMessageUpdate agentSession.queuedMessageEditHold
agentSession.queuedMessagesResume
bots.list bots.roster bots.chats bots.chats.own bots.chatTree bots.avatar.read bots.upNext.unseen
bots.chats.unseen bots.chats.seen bots.upNext.seen bots.activity bots.agentChoices bots.items.owner.list
bots.items.owner.show bots.items.owner.opened bots.groups.list bots.groups.read bots.groups.create bots.groups.update
bots.create bots.session.start bots.kickoff.retry bots.chat.open bots.chats.open bots.update
files.browseServerDir files.readDir files.list files.listAll files.read files.readChunk files.stat
files.pathsExist files.watch files.unwatch files.writeIfUnchanged files.write files.createFile
git.blame git.status git.diff git.branchDiff git.branchCompare git.history git.refs git.localBranches git.checkIgnored
git.stage git.unstage git.bulkStage git.bulkUnstage git.upstreamStatus git.mutationInFlight
terminal.create terminal.list terminal.read terminal.send terminal.show terminal.subscribe terminal.unsubscribe
terminal.openInputSession terminal.multiplex terminal.resolveIdentity terminal.resolvePane terminal.focus
terminal.resizeForClient terminal.ackOutput terminal.updateViewport terminal.getDisplayMode terminal.getAutoRestoreFit
terminal.setViewerColors terminal.isRunningAgent terminal.agentStatus terminal.recoverPane terminal.close
`
    .trim()
    .split(/\s+/)
)
const name = (s: unknown) =>
  typeof s === 'string' && /^[^.\/\\\x00-\x1f][^\/\\\x00-\x1f]{0,254}$/.test(s) && s.trim() === s
function inside(path: unknown) {
  if (
    typeof path !== 'string' ||
    !(path === '/work' || (path.startsWith('/work/') && path.slice(6).split('/').every(name)))
  )
    return false
  try {
    return realpathSync(path) === path
  } catch {
    return false
  }
}
const agent = (a: unknown) => ['codex', 'claude', 'antigravity'].includes(String(a))
// A typed purpose is the only seed the plain New Bot form needs. The native
// BotCreate schema still enforces the length limit and handles the write.
function typedPurpose(seed: unknown) {
  return (
    typeof seed === 'object' && seed !== null && !Array.isArray(seed) &&
    Object.keys(seed).length === 1 && 'purpose' in seed &&
    typeof seed.purpose === 'string' && seed.purpose.trim().length > 0
  )
}

function teamBotSetupChange(p: any, bots: readonly Bot[], models: typeof teamBotModels) {
  const u = p.updates
  const bot = bots.find((b) => b.id === p.botId)
  if (!bot || bot.updatedAt !== p.expectedUpdatedAt) return false
  if (!Object.keys(u).every((key) => ['agent', 'launch', 'permissionMode'].includes(key)))
    return false
  const next = u.agent === undefined ? bot.agent : u.agent
  if (!agent(next) || (u.permissionMode !== undefined && u.permissionMode !== 'ask')) return false
  if (next === 'claude' && (u.permissionMode ?? bot.permissionMode) !== 'ask') return false
  // Never carry a previous provider's launch into a different agent.
  return u.launch === null || teamBotLaunchAllowed(next, u.launch, models)
}
export function teamAdmits(
  request: RpcRequest,
  repos: readonly { path: string; id: string }[],
  bots: readonly Bot[],
  models = teamBotModels
) {
  const { method: m } = request
  const p: any = request.params ?? {}
  if (
    !teamMethods.has(m) ||
    request.executionHost !== undefined ||
    p.hostId ||
    p.executionHost ||
    p.allComputers ||
    p.callerSessionId ||
    p.botToken ||
    p.projectId ||
    p.sshConnectionId ||
    p.remoteBots
  )
    return false
  try { if(!teamExecutionAllowed(m,p,bots))return false }catch{return false}
  if (m === 'agentSession.setOption' || m === 'agentSession.setTargetSelection')
    return teamSelectionAllowed(m, p, models)
  if (m === 'files.browseServerDir') return inside(p.path)
  if (m === 'repo.create')
    return inside(p.parentPath) && name(p.name) && ['git', 'folder'].includes(p.kind)
  if (m === 'repo.add')
    return p.path !== '/work' && inside(p.path) && ['git', 'folder'].includes(p.kind)
  if (m === 'worktree.create')
    return (
      typeof p.clientMutationId === 'string' &&
      p.clientMutationId.length > 0 &&
      name(p.name) &&
      p.setupDecision === 'skip' &&
      Object.keys(p).every((k) =>
        [
          'repo',
          'name',
          'setupDecision',
          'clientMutationId',
          'clientMutationReplayOnly',
          'nameWasGenerated',
          'displayName',
          'displayNameKind',
          'baseBranch',
          'comment'
        ].includes(k)
      ) &&
      repos.some((r) => 'id:' + r.id === p.repo && inside(r.path))
    )
  if (m === 'bots.session.start' && p.agent && !agent(p.agent)) return false
  if (m === 'bots.create')
    return (
      agent(p.agent) &&
      (p.agent !== 'claude' || p.permissionMode === 'ask') &&
      (p.seed === undefined || typedPurpose(p.seed)) &&
      (p.launch === undefined ||
        ((p.permissionMode === undefined || p.permissionMode === 'ask') &&
          teamBotLaunchAllowed(p.agent, p.launch, models))) &&
      Object.keys(p).every((k) =>
        [
          'name',
          'agent',
          'permissionMode',
          'avatar',
          'avatarColor',
          'avatarOutfit',
          'seed',
          'launch'
        ].includes(k)
      )
    )
  if (m === 'bots.update' && (p.updates?.launch !== undefined || p.updates?.agent !== undefined))
    return Number.isSafeInteger(p.expectedUpdatedAt) && teamBotSetupChange(p, bots, models)
  if (m === 'bots.update')
    return (
      !!p.updates &&
      Number.isSafeInteger(p.expectedUpdatedAt) &&
      Object.keys(p.updates).every((k) =>
        [
          'name',
          'paused',
          'permissionMode',
          'avatarColor',
          'avatarOutfit',
          'lookAtEpoch',
          'lookAtRevision',
          'sidebarOrder'
        ].includes(k)
      ) &&
      (p.updates.permissionMode === undefined || p.updates.permissionMode === 'ask')
    )
  if (m === 'bots.kickoff.retry' || m === 'bots.session.start')
    return bots.some(
      (b) => b.id === p.botId && (b.agent !== 'claude' || b.permissionMode === 'ask')
    )
  if (m === 'agentSession.create')
    return (
      !!p.envelope &&
      agent(p.agent) &&
      /^id:.+/.test(p.worktree) &&
      !p.accountHome &&
      !p.providerHandle &&
      !p.location
    )
  if (m === 'agentSession.send')
    return (
      !!p.envelope &&
      !p.retryUnknown &&
      (!p.targetSelection ||
        (agent(p.targetSelection.agent) &&
          (!p.targetSelection.permissionMode ||
            ['own', 'ask'].includes(p.targetSelection.permissionMode))))
    )
  if (m === 'session.tabs.createTerminal' || m === 'terminal.create')
    return !p.env && !p.command && !p.shell && !p.startupCommand && (!p.cwd || inside(p.cwd))
  if (m.startsWith('files.') || m.startsWith('git.')) {
    for (const path of [
      p.path,
      p.filePath,
      p.relativePath,
      ...(Array.isArray(p.paths) ? p.paths : [])
    ]) {
      if (
        typeof path === 'string' &&
        ((path.startsWith('/') && !inside(path)) || path.split('/').includes('..'))
      )
        return false
    }
  }
  return true
}
