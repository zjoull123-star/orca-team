// Build into the host, never into the browser or the workspace. Only the
// selected account's public model metadata and usage windows cross this pipe.
import { execFile, spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { strict as assert } from 'node:assert'
import { promisify } from 'node:util'
import { withOrcaClaudeChatEntrypoint } from '../upstream/src/shared/agent-launch/startup/claude-chat-entrypoint'
import { once } from 'node:events'
import { buildClaudeModelListArgs, CLAUDE_MODEL_LIST_STDIN } from '../upstream/src/shared/agent-session/options/model-catalog/claude-model-list-probe'
import { readClaudeControlResponses } from '../upstream/src/main/claude/sdk-transport/claude-control-responses'
import { isCompleteClaudeModelListing, listedModels } from '../upstream/src/main/claude/structured/launch/claude-structured-model-catalog'
import { listCodexModelPages } from '../upstream/src/main/codex/structured/catalog/codex-structured-model-catalog'
import { mapCodexRpcRateLimits } from '../upstream/src/main/rate-limits/providers/codex/codex-rpc-rate-limit-mapper'
import { parseAntigravityUsageStdout, projectAntigravityUsageLimits } from '../upstream/src/main/rate-limits/providers/antigravity/antigravity-usage-response'
import { mapClaudeUsageWindow } from '../upstream/src/main/rate-limits/providers/claude/claude-usage-window'
import type { AgentSessionModelOption } from '../upstream/src/shared/agent-session/options/model-catalog/agent-session-model-option'
import type { ProviderRateLimits } from '../upstream/src/shared/agent-usage/rate-limits/rate-limit-types'

const execute = promisify(execFile)
type Env = NodeJS.ProcessEnv & { HOME: string; TMPDIR: string }
function checkLogin(value: unknown): asserts value {
  if (!value) throw new Error('login')
}

async function claude(env: Env, signal: AbortSignal) {
  const command = join(env.HOME, '.local/bin/claude')
  const options = { env, cwd: env.TMPDIR, signal, maxBuffer: 2 ** 20, timeout: 16500 }
  const { stdout } = await execute(command, ['auth', 'status', '--json'], options)
  const login = JSON.parse(stdout)
  checkLogin(login.loggedIn && login.authMethod === 'claude.ai' && login.apiProvider === 'firstParty' &&
    ['pro','max','team','enterprise'].includes(login.subscriptionType))
  const child = spawn(command, [...buildClaudeModelListArgs(true), '--no-session-persistence',
    '--restricted', '--safe-mode', '--no-chrome', '--tools', '', '--setting-sources', '',
    '--permission-mode', 'dontAsk', '--disable-slash-commands'], {
    cwd: env.TMPDIR, env: withOrcaClaudeChatEntrypoint(env as Record<string,string>,process.platform),
    signal, stdio: ['pipe', 'pipe', 'ignore']
  })
  const closed = once(child, 'close')
  child.stdin.on('error', () => {})
  let output = ''
  child.stdout.setEncoding('utf8').on('data', chunk => {
    if (output.length + chunk.length > 2 ** 20) child.kill()
    else output += chunk
  })
  // This is a control frame, with no chat message, system prompt or user text.
  child.stdin.end(CLAUDE_MODEL_LIST_STDIN)
  const [code] = await closed
  assert.equal(code, 0)
  const value = readClaudeControlResponses(output).get('orca-model-discovery')
  assert(isCompleteClaudeModelListing(value))
  return publicModels('claude', listedModels(value))
}

async function codex(env: Env, signal: AbortSignal, stats: boolean) {
  const child = spawn(join(env.HOME, '.npm-global/bin/codex'),
    ['-c','analytics.enabled=false','app-server','--listen','stdio://'],
    { cwd: env.TMPDIR, env, signal, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = once(child, 'close').catch(() => [])
  child.stdin.on('error', () => {})
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity, signal })
  const input = lines[Symbol.asyncIterator]()
  let count = 0, bytes = 0
  async function request(method: string, params: object) {
    const id = ++count
    child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
    while (true) {
      const {value,done} = await input.next()
      assert(!done && value && (bytes += value.length) <= 8 * 1024 * 1024)
      const item = JSON.parse(value)
      if (item.id !== id) continue
      assert(!item.error && item.result)
      return item.result
    }
  }
  try {
    await request('initialize', {clientInfo: {name: 'orca_desktop', title: 'Orca', version: '1.4.310'}})
    child.stdin.write('{"method":"initialized"}\n')
    const {account} = await request('account/read', {refreshToken: false})
    checkLogin(account?.type === 'chatgpt' &&
      ['pro','plus','team','business','enterprise','edu'].includes(account.planType))
    if (stats) {
      const data = await request('account/rateLimits/read', {})
      assert(data.rateLimits?.limitId === 'codex' && data.rateLimits.planType === account.planType)
      return publicUsage(mapCodexRpcRateLimits(data), data.ordinaryUsageAllowed === false ||
        !!data.rateLimits.rateLimitReachedType || !!data.rateLimits.spendControlReached)
    }
    const listing = await listCodexModelPages(params => request('model/list', params))
    assert(listing.complete)
    return publicModels('codex', listing.models)
  } finally {
    child.stdin.end()
    lines.close()
    const stop = setTimeout(() => child.kill(), 1500)
    await closed
    clearTimeout(stop)
  }
}

export function publicModels(engine: 'claude'|'codex', models: AgentSessionModelOption[]) {
  const rows = []
  const ids = new Set<string>()
  for (const m of models) {
    // Never let an alias silently change an existing Bot's pinned model.
    const modelId = m.id
    const prefix = engine === 'claude' ? /^claude-/ : /^(?:gpt-|codex-|o[0-9])/
    if (!prefix.test(modelId) || !/^[a-z0-9][a-z0-9._-]{1,117}(?:\[\d+[km]\])?$/.test(modelId) ||
        ids.has(modelId) || m.effortsKnown === false) continue
    const efforts = Array.from(new Set(m.efforts.map(item => item.value)))
    if (efforts.length > 16 || efforts.some(e => !/^[a-z][a-z0-9_-]{0,25}$/.test(e))) continue
    const defaultEffort = m.defaultEffort && efforts.includes(m.defaultEffort) ? m.defaultEffort :
      (efforts.includes('low') ? 'low' : efforts[0] ?? null)
    let name = /^[A-Za-z0-9][A-Za-z0-9 +./():_\[\]-]{0,98}$/.test(m.label) ? m.label : modelId
    if (engine === 'codex' && /^gpt-[a-z0-9.-]+$/i.test(name)) {
      name = name.split('-').map((w,i) => i ? w[0].toUpperCase()+w.slice(1) : 'GPT').join(' ').replace(/^GPT /,'GPT-')
    }
    ids.add(modelId)
    rows.push({modelId, name, efforts, defaultEffort, isDefault: !!m.isDefault})
  }
  assert(rows.length && rows.length <= 128)
  return rows
}

function publicUsage(item: ProviderRateLimits, blocked = false) {
  const window = (w: any) => {
    if (!w || !Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) return null
    return {usedPercent: w.usedPercent, windowMinutes: w.windowMinutes,
      resetsAt: Number.isSafeInteger(w.resetsAt) && w.resetsAt > 0 ? w.resetsAt : null}
  }
  const buckets = (item.buckets ?? []).slice(0,24).flatMap(b => {
    const w = window(b)
    const label = /^[A-Za-z0-9][A-Za-z0-9 +./()·:_ –—-]{0,95}$/
    return w && label.test(b.name)
      ? [{...w, name:b.name, ...(b.group && label.test(b.group) ? {group:b.group} : {})}] : []
  })
  const [session, weekly, monthly] = [item.session,item.weekly,item.monthly].map(window)
  assert(session || weekly || monthly || buckets.length)
  return {provider:item.provider, status:'ok', session, weekly, monthly, buckets,
    fableWeekly:window(item.fableWeekly),
    planType: item.planType && /^[a-zA-Z0-9 _-]{1,36}$/.test(item.planType) ? item.planType : null,
    updatedAt:Date.now(), blocked}
}

export async function discover(engine: string, env: Env, signal: AbortSignal) {
  assert(engine === 'claude' || engine === 'codex')
  return engine === 'claude' ? claude(env, signal) : codex(env, signal, false)
}
export async function usage(engine: string, env: Env, signal: AbortSignal, base: string) {
  if (engine === 'codex') return codex(env, signal, true)
  const options = {env, cwd:env.TMPDIR, signal, maxBuffer: 2 ** 20, timeout: 37000}
  if (engine === 'agy') {
    const {stdout} = await execute(join(base,'agy-guard'), ['usage','--json'], options)
    const data = JSON.parse(stdout)
    assert(data.status === 'SUCCESS' && data.num_turns === 0)
    const result = parseAntigravityUsageStdout(stdout)
    assert(result)
    return publicUsage(projectAntigravityUsageLimits(result, Date.now()))
  }
  assert(engine === 'claude')
  const {stdout} = await execute('/usr/bin/python3', ['-IB',join(base,'quota.py'),'claude','--windows'], options)
  const data = JSON.parse(stdout)
  checkLogin(data.reason !== 'login')
  assert(data.session && data.weekly)
  const stats=publicUsage({provider:'claude', status:'ok', updatedAt:Date.now(), error:null, planType:data.plan,
    session:mapClaudeUsageWindow(data.session,300), weekly:mapClaudeUsageWindow(data.weekly,10080),
    fableWeekly:mapClaudeUsageWindow(data.fable,10080)})
  return {...stats,sonnetWeekly:mapClaudeUsageWindow(data.sonnet,10080)}
}
