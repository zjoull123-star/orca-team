// Both WebRoot and the Expo host pass their normal user mutations here.
// A model probe, a Bot kickoff, a terminal and a reconnect cannot buy a turn.
type Call = (method: string, params?: any, options?: any) => Promise<any>
type Agent = 'claude' | 'antigravity' | 'codex'
const engines: Record<string, string> = {
  'claude-sonnet-5-5': 'claude',
  'gemini-4-neon-high': 'agy',
  'gpt-6.2-sol': 'codex'
}
const release = () => document.querySelector<HTMLMetaElement>('meta[name=team-release]')?.content
async function change(action: string, body: object) {
  const response = await fetch('/team/turn', {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(8000),
    body: JSON.stringify({ action, release: release(), ...body })
  })
  return response.status
}

export async function prepareTeamText(raw: Call, method: string, params: any) {
  const msg = method === 'agentSession.create' ? params.firstMessage
    : method === 'agentSession.send' ? params : null
  if (!msg?.body || !release()) return
  const session = params.envelope?.sessionId
  const op = params.envelope?.clientOperationId
  const pick = params.targetSelection
  let agent: Agent = pick?.agent ?? params.agent ?? params.optionsAgent
  let model = pick?.options?.model ?? msg.selection?.model ?? params.options?.model
  if (!agent) {
    const tabs = (await raw('session.tabs.listAll', {})).result?.snapshots ?? []
    agent = tabs.flatMap((s: any) => s.tabs).find((t: any) =>
      t.type === 'agent-session' && t.sessionId === session)?.agent
  }
  if (!model && !pick && method === 'agentSession.send' && !['claude', 'antigravity'].includes(agent)) {
    const read = await raw('agentSession.options', { sessionId: session })
    model = read.result?.current?.model
  }
  const engine = agent === 'claude' ? 'claude' : agent === 'antigravity' ? 'agy'
    : Object.hasOwn(engines, model) ? engines[model] : null
  // Local Codex/Qwen keeps the unmodified native path.
  if (!engine) return
  const { role, blocks, skills } = msg.body
  if (!session || !op || role !== 'user' || skills?.length || !Array.isArray(blocks) ||
      !blocks.length || blocks.some((b: any) => b.type !== 'text' || typeof b.text !== 'string'))
    return { error: '云端工具只接收输入的文字。请移除附件与技能，或改用本地 Qwen。' }
  const text = blocks.map(b => b.text).join('\n').replaceAll('\r\n', '\n').trim()
  if (!text || text.length > 4000) return { error: '云端文字对话每次限 1 至 4000 字符。' }
  const status = await change('prepare', { session, op, engine, text })
  if (status !== 204)
    return { error: status === 428 ? '当前服务未连接订阅，请联系公司管理员或选择本地 Qwen。' : status === 409 || status === 429
      ? '工具请求正在处理或已提交，请先查看原会话。' : '无法确认工具权限，请从团队门户重新打开工作台。' }
  return { cancel: () => change('cancel', { session, op }).catch(() => {}) }
}
