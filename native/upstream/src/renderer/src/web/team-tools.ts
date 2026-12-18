// Both WebRoot and the Expo host pass their normal user mutations here.
// A model probe, a Bot kickoff, a terminal and a reconnect cannot buy a turn.
import { teamBotModel, teamBotModels, teamEffort, teamLaunch, type TeamBotModel } from '../../../shared/team-models'
type Call = (method: string, params?: any, options?: any) => Promise<any>
type Agent = 'claude' | 'antigravity' | 'codex'
const release = () => document.querySelector<HTMLMetaElement>('meta[name=team-release]')?.content
async function change(action: string, body: object) {
  const response = await fetch('/team/turn', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ action, release: release(), ...body })
  })
  return response.status
}

export async function prepareTeamText(raw: Call, method: string, params: any, bot?: any) {
  const msg = method === 'agentSession.create' ? params.firstMessage
    : method === 'agentSession.send' ? params : null
  if (!msg?.body || !release()) return
  const session = params.envelope?.sessionId
  const op = params.envelope?.clientOperationId
  const pick = params.targetSelection
  let agent: Agent = pick?.agent ?? params.agent ?? params.optionsAgent ?? bot?.agent
  const selected = pick?.options ?? msg.selection ?? params.options
  const launch = bot?.agent === agent ? bot?.launch : undefined
  let model = selected?.model ?? launch?.model
  let effort = selected?.effort ?? (model === launch?.model ? launch?.options?.effort : undefined)
  if (!agent) {
    const tabs = (await raw('session.tabs.listAll', {})).result?.snapshots ?? []
    agent = tabs.flatMap((s: any) => s.tabs).find((t: any) =>
      t.type === 'agent-session' && t.sessionId === session)?.agent
  }
  if (!pick && method === 'agentSession.send' && (!model || (!effort && !launch?.model))) {
    const read = await raw('agentSession.options', { sessionId: session })
    const current = read.result?.current
    model ??= current?.model
    if (model === current?.model) effort ??= current?.effort
  }
  let rows = teamBotModels
  if (agent !== 'codex' || (model && model !== 'default' && !teamBotModel(model, teamBotModels, agent))) {
    const answer = await raw('bots.agentChoices', {})
    const listed: TeamBotModel[] | undefined = answer.ok ? answer.result?.teamCatalog : undefined
    if (!Array.isArray(listed) || !listed.length)
      return { error: '暂时无法读取订阅模型，请重新打开设置或联系管理员。' }
    rows = listed
  }
  if (!model || model === 'default') model = rows.find((m) => m.agent === agent)?.id
  const row = teamBotModel(model, rows, agent)
  if (!row) return { error: '当前订阅不提供此模型，请重新选择。' }
  const engine = row.engine
  // Local Codex/Qwen keeps the unmodified native path.
  if (engine === 'qwen') return
  const resolved = teamEffort(row, model, effort)
  if (effort != null && resolved !== effort)
    return { error: '该模型不支持所选思考强度，请重新选择。' }
  if (engine === 'agy') model = teamLaunch(row, resolved).model
  const { role, blocks, skills } = msg.body
  if (!session || !op || role !== 'user' || skills?.length || !Array.isArray(blocks) ||
      !blocks.length || blocks.some((b: any) => b.type !== 'text' || typeof b.text !== 'string'))
    return { error: '云端工具只接收输入的文字。请移除附件与技能，或改用本地 Qwen。' }
  const text = blocks.map(b => b.text).join('\n').replaceAll('\r\n', '\n').trim()
  if (!text || text.length > 4000) return { error: '云端文字对话每次限 1 至 4000 字符。' }
  const status = await change('prepare', { session, op, engine, model, effort: resolved, text })
  if (status !== 204)
    return { error: status === 422 ? '模型或思考强度不可用，请重新选择。'
      : status === 428 ? '当前服务未连接订阅，请联系公司管理员或选择本地 Qwen。' : status === 409 || status === 429
      ? '工具请求正在处理或已提交，请先查看原会话。' : '无法确认工具权限，请从团队门户重新打开工作台。' }
  return { cancel: () => change('cancel', { session, op }).catch(() => {}) }
}
