import { randomUUID } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'

// Keep these requirements aligned with the mounted public-provider-pi.sh.
// A CLI that lacks any guard isn't admitted by dropping the option.
const requiredFlags = [
  '--mode', '--no-session', '--no-tools', '--no-extensions', '--no-skills',
  '--no-prompt-templates', '--no-themes', '--no-context-files',
]
const provider = 'orca-team-project'

export function checkHelp(text) {
  const tokens = new Set(text.match(/--[a-z][a-z-]*/g) ?? [])
  return requiredFlags.every(flag => tokens.has(flag))
}

export function checkModels(state, available, selected, models) {
  return state?.model?.provider === provider && state.model.id === selected &&
    state.isStreaming === false && state.pendingMessageCount === 0 &&
    Array.isArray(available?.models) &&
    models.every(id => available.models.some(model => model?.provider === provider && model.id === id))
}

export async function probePi(configuredModel, models) {
  const help = spawnSync('/provider-pi', ['--help'], { encoding: 'utf8', timeout: 4000, maxBuffer: 128 * 1024 })
  if (help.status !== 0 || !checkHelp(help.stdout)) return 'pi-required-flags-unavailable'

  // Read only RPC operations. There is deliberately no prompt or provider URL
  // here. The container executing this function has no completion socket.
  const child = spawn('/usr/bin/pi', ['--mode', 'rpc', '--no-session'], { stdio: ['pipe', 'pipe', 'ignore'] })
  const output = createInterface({ input: child.stdout })
  const expected = new Map(['get_state', 'get_available_models'].map(type => [randomUUID(), type]))
  const values = new Map()
  let bytes = 0
  try {
    const result = await new Promise(resolve => {
      const deadline = setTimeout(() => finish('pi-rpc-timeout'), 5000)
      function finish(reason) {
        clearTimeout(deadline)
        resolve(reason)
      }
      child.once('error', () => finish('pi-rpc-unavailable'))
      child.once('exit', () => finish('pi-rpc-unavailable'))
      child.stdin.once('error', () => finish('pi-rpc-unavailable'))
      child.stdout.on('data', chunk => {
        bytes += chunk.length
        if (bytes > 512 * 1024) finish('pi-rpc-output-limit')
      })
      output.on('line', line => {
        let reply
        try { reply = JSON.parse(line) } catch { return }
        const command = expected.get(reply?.id)
        if (!command || reply.type !== 'response') return
        if (reply.command !== command || reply.success !== true || !reply.data)
          return finish('pi-rpc-refused')
        expected.delete(reply.id)
        values.set(command, reply.data)
        if (!expected.size) finish(checkModels(values.get('get_state'), values.get('get_available_models'),
          configuredModel, models) ? null : 'pi-project-model-unavailable')
      })
      for (const [id, type] of expected)
        child.stdin.write(JSON.stringify({id,type}) + '\n')
    })
    return result
  } finally {
    output.close()
    child.stdin.destroy()
    child.kill('SIGKILL')
    child.stdout.destroy()
  }
}

if (process.argv[1] === '/provider-pi-rpc-probe.mjs') {
  const model = process.env.ORCA_TEAM_PROJECT_MODEL
  const models = JSON.parse(process.env.ORCA_TEAM_PI_PROBE_MODELS)
  const reason = await probePi(model, models)
  process.stdout.write(JSON.stringify({validated: reason === null, reason}) + '\n')
  process.exitCode = reason === null ? 0 : 1
}
