// Only the local model is fixed. Subscription choices are read from the paired host.
export type TeamBotModel = {
  agent: 'codex' | 'claude' | 'antigravity'
  engine: 'qwen' | 'codex' | 'claude' | 'agy'
  family?: string
  id: string
  label: string
  efforts: readonly string[]
  defaultEffort: string | null
  variants: Readonly<Record<string, string>>
}
// BEGIN TEAM CATALOG (scripts/sync-bot-models.py)
export const teamBotModels: readonly TeamBotModel[] = [
  {"agent": "codex", "engine": "qwen", "id": "qwen4-35b-a3b-uncensored-fp8", "label": "Qwen4 35B · 本地", "efforts": ["none", "high"], "defaultEffort": "none", "variants": {}},
]
// END TEAM CATALOG

export type TeamCloudModel = {
  modelId: string
  name: string
  efforts: string[]
  defaultEffort: string | null
  isDefault: boolean
}
export function teamCloudRows(engine: 'claude' | 'codex', choices: TeamCloudModel[]): TeamBotModel[] {
  if (!Array.isArray(choices) || choices.length > 128) return []
  const prefix = engine === 'claude' ? 'Claude Code · ' : 'Codex · '
  const valid = engine === 'claude' ? /^claude-/ : /^(?:gpt-|codex-|o[0-9])/
  return choices.flatMap(({ modelId, name, efforts, defaultEffort }) => {
    if (!valid.test(modelId) || !/^[a-z0-9][a-z0-9._-]{1,117}(?:\[\d+[km]\])?$/.test(modelId) ||
        typeof name !== 'string' || !name || name.length > 128 ||
        !Array.isArray(efforts) || efforts.length > 16 || efforts.some(e => !/^[a-z][a-z0-9_-]{0,25}$/.test(e)) ||
        (efforts.length ? !defaultEffort || !efforts.includes(defaultEffort) : defaultEffort !== null)) return []
    return [{agent:engine, engine, id:modelId, label:prefix + name, efforts, defaultEffort, variants:{}}]
  })
}

const names: Record<string, string> = {
  none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高',
  max: '最高', ultra: '超高', persistent: '持续'
}

export function teamBotModel(id?: string, rows = teamBotModels, agent?: unknown) {
  if (!id) return undefined
  // agy can list the same Claude family ID as the native Claude client.
  return rows.find((m) => (!agent || m.agent === agent) &&
    (m.id === id || m.family === id || Object.values(m.variants).includes(id)))
}
export function teamBotModelName(id: string, rows = teamBotModels) {
  return teamBotModel(id, rows)?.label.replace(/^(Claude Code|Codex|agy) · /, '') ?? id
}
export function teamEffortLabel(row: TeamBotModel, level?: string | null) {
  if (!level) return '模型默认'
  if (row.engine === 'qwen') return level === 'high' ? '开启' : '关闭'
  return names[level] ?? level
}
export function teamEffort(row: TeamBotModel, id?: string, value?: string) {
  const variant = Object.entries(row.variants).find(([, model]) => model === id)?.[0]
  return variant ?? (value && row.efforts.includes(value) ? value : row.defaultEffort)
}
export function teamLaunch(row: TeamBotModel, value?: string | null) {
  const level = value && row.efforts.includes(value) ? value : row.defaultEffort
  if (!level) return { model: row.id }
  // Antigravity encodes the effort in the model id. Adding an independent
  // option to such an id is explicitly disallowed by the upstream picker.
  return row.variants[level]
    ? { model: row.variants[level] }
    : { model: row.id, options: { effort: level } }
}
function validOptions(agent: unknown, model: unknown, effort: unknown, rows: readonly TeamBotModel[]) {
  if (typeof model !== 'string') return false
  const row = teamBotModel(model, rows, agent)
  if (!row) return false
  return effort === undefined || (typeof effort === 'string' && row.efforts.includes(effort) &&
    (!row.variants[effort] || model === row.family || model === row.variants[effort]))
}
export function teamBotLaunchAllowed(agent: unknown, launch: unknown, rows = teamBotModels) {
  if (!launch || typeof launch !== 'object' || Array.isArray(launch) || !('model' in launch) ||
      Object.keys(launch).some((k) => k !== 'model' && k !== 'options')) return false
  if (!('options' in launch)) return validOptions(agent, launch.model, undefined, rows)
  const opts = launch.options
  return !!opts && typeof opts === 'object' && !Array.isArray(opts) &&
    Object.keys(opts).length === 1 && 'effort' in opts && typeof opts.effort === 'string' &&
    validOptions(agent, launch.model, opts.effort, rows)
}
export function teamSelectionAllowed(method: string, params: any, rows = teamBotModels) {
  if (!params?.envelope || typeof params.envelope.sessionId !== 'string') return false
  if (method === 'agentSession.setOption')
    return (params.key === 'model' && !!teamBotModel(params.value, rows)) ||
      (params.key === 'effort' && rows.some((m) => m.efforts.includes(params.value)))
  if (method !== 'agentSession.setTargetSelection') return false
  const t = params.targetSelection
  if (t === null) return true
  if (!t || !['claude', 'codex', 'antigravity'].includes(t.agent)) return false
  if (t.permissionMode !== undefined && t.permissionMode !== 'ask' && t.permissionMode !== 'own') return false
  if (t.options === undefined) return true
  if (!t.options || typeof t.options !== 'object' || Array.isArray(t.options) ||
      Object.keys(t.options).some((k) => k !== 'model' && k !== 'effort')) return false
  if (t.options.model === undefined) return t.options.effort === undefined
  return validOptions(t.agent, t.options.model, t.options.effort, rows)
}
