// Scope Team's model and provider pickers to the installed text transports.
// Full upstream mutations still validate workspace, record, fence and payload.
const codex = new Set(['qwen4-35b-a3b-uncensored-fp8', 'gpt-6.2-sol',
  'claude-sonnet-5-5', 'gemini-4-neon-high'])
export function teamSelectionAllowed(method: string, params: any) {
  if (!params?.envelope || typeof params.envelope.sessionId !== 'string') return false
  if (method === 'agentSession.setOption')
    return params.key === 'model' && codex.has(params.value)
  if (method !== 'agentSession.setTargetSelection') return false
  const t = params.targetSelection
  if (t === null) return true
  if (!t || !['claude', 'codex', 'antigravity'].includes(t.agent)) return false
  if (t.permissionMode !== undefined && t.permissionMode !== 'ask' && t.permissionMode !== 'own') return false
  if (t.options === undefined) return true
  if (!t.options || Object.keys(t.options).some(k => k !== 'model')) return false
  const model = t.options.model
  return model === undefined || (t.agent === 'codex' ? codex.has(model) :
    model === (t.agent === 'claude' ? 'claude-sonnet-5-5' : 'gemini-4-neon-high'))
}
