import { isDeepStrictEqual } from 'node:util'

export const isExecutionId = (value) => typeof value === 'string' &&
  /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value)
export const safePublicText = (value) => typeof value === 'string' && value.isWellFormed() &&
  !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|-----BEGIN .*PRIVATE KEY|#pairing=|\b(?:token|password|api[_ -]?key)\s*[:=]|\b(?:bearer\s+\S+|sk-[a-z0-9_-]{12,})/i.test(value)

export const isPublicChatBroker = (broker) =>
  typeof broker?.open === 'function' && typeof broker.dispose === 'function'

export class ChatFault extends Error {}

const publicAgent = 'pi'
// The current public adapter accepts selected project inputs in an isolated, fresh
// workspace. There is no persistent index or configured tool integration here.
export const publicChatScope = Object.freeze({
  profile: 'isolated-project',
  worktree: 'path:/work/repo',
  input: 'message-and-selected-published-versions',
  index: 'disabled',
  tools: 'disabled',
})

function requireChat(condition, code) {
  if (!condition) throw new ChatFault(code)
}

async function readEmptyChat(call) {
  // Orca's inventory honors the installed CLI and the workspace's Agent settings.
  // A structured launch by itself can create an empty chat that still needs setup.
  const installed = await call(['installed', '--worktree', publicChatScope.worktree], undefined, 'chat_unavailable')
  requireChat(Array.isArray(installed.agents) && installed.agents.some((agent) => agent?.id === publicAgent),
    'chat_unavailable')
  const launch = await call(['launch', '--agent', publicAgent, '--surface', 'chat', '--worktree', publicChatScope.worktree],
    undefined, 'chat_unavailable')
  requireChat(launch.outcome?.kind === 'structured' && launch.receipt?.mode === 'structured' &&
    !launch.warning && !launch.setupTrustMismatch && isExecutionId(launch.outcome.sessionId), 'chat_unavailable')
  const sessionId = launch.outcome.sessionId
  const target = 'orca_session_id:' + sessionId
  const read = () => call(['read', target, '--limit', '100'])
  const validRead = (value) => value.orcaSessionId === sessionId && value.kind === 'chat' &&
    value.source === 'chat' && value.agent === publicAgent && value.limited === false && Array.isArray(value.entries)
  const before = await read()
  requireChat(validRead(before) && before.entries.length === 0, 'history_unverified')
  requireChat(before.state === undefined || before.state === 'done', 'chat_unavailable')

  return { sessionId, target, read, validRead }
}

export class PublicChat {
  constructor(broker) {
    this.broker = broker
  }

  async preflight(binding, signal) {
    signal.throwIfAborted()
    const runtime = await this.broker.open(binding, signal, { probe: true })
    requireChat(isDeepStrictEqual(runtime.binding, binding) && isExecutionId(runtime.id), 'runtime_identity')
    requireChat(isDeepStrictEqual(runtime.scope, publicChatScope), 'chat_unavailable')
    await readEmptyChat(async (args, _unused, refusal = 'cli_refused') => {
      signal.throwIfAborted()
      const envelope = await runtime.cli(['agent', ...args, '--environment', 'local', '--json'], signal)
      requireChat(envelope?._meta?.runtimeId === runtime.id, 'runtime_identity')
      requireChat(envelope.ok === true && envelope.result && typeof envelope.result === 'object', refusal)
      return envelope.result
    })
  }

  async execute(binding, prompt, { admit, signal, record, admitSend }) {
    // The broker is trusted infrastructure. It allocates a new, inaccessible runtime for this run.
    signal.throwIfAborted()
    const runtime = await this.broker.open(binding, signal)
    requireChat(isDeepStrictEqual(runtime.binding, binding) && isExecutionId(runtime.id), 'runtime_identity')
    const call = async (args, sendSession, refusal = 'cli_refused') => {
      signal.throwIfAborted()
      const command = async () => {
        try {
          return await runtime.cli(['agent', ...args, '--environment', 'local', '--json'], signal)
        } catch (error) {
          // The send may have reached the Agent even though its transport did not return a receipt.
          if (sendSession && !signal.aborted) throw new ChatFault('receipt_unverified')
          throw error
        }
      }
      if (sendSession && !admitSend) {
        const saved = record({ sessionId: sendSession, sending: true })
        if (saved) await saved
      }
      const pending = sendSession && admitSend ? admitSend(command, sendSession) : admit(command)
      const envelope = await pending
      signal.throwIfAborted()
      requireChat(envelope?._meta?.runtimeId === runtime.id, 'runtime_identity')
      requireChat(envelope.ok === true && envelope.result && typeof envelope.result === 'object', refusal)
      return envelope.result
    }

    await record({ runtimeId: runtime.id })
    // A matching runtime ID identifies the instance for cleanup. Require the
    // trusted broker's scope separately, before discovery can read its settings.
    requireChat(isDeepStrictEqual(runtime.scope, publicChatScope), 'chat_unavailable')
    const { sessionId, target, read, validRead } = await readEmptyChat(call)

    // Persist the send boundary before handing off the command. A crash across this boundary never replays a send.
    const sent = await call(['send', target, prompt], sessionId, 'receipt_unverified')
    const receipt = sent.receipt
    requireChat(sent.status === 'accepted' && receipt?.v === 1 && receipt.kind === 'chat' &&
      receipt.orcaSessionId === sessionId && receipt.chat?.sessionId === sessionId &&
      isExecutionId(receipt.requestId), 'receipt_unverified')
    const requestId = receipt.requestId
    await record({ requestId })

    // A timed-out wait can be repeated against the same request on the same runtime.
    let completion
    for (let attempt = 0; attempt < 2; attempt++) {
      completion = await call(['wait', requestId, '--timeout', '3'])
      requireChat(completion.requestId === requestId &&
        (completion.orcaSessionId === undefined || completion.orcaSessionId === sessionId), 'wrong_request')
      requireChat(completion.status !== 'fenced' ||
        !['session_replaced', 'context_replaced'].includes(completion.reason), 'wrong_request')
      if (completion.status !== 'timed_out' || completion.blockedOn) break
    }
    requireChat(completion.status === 'done' && completion.orcaSessionId === sessionId &&
      completion.turn === 'own' && completion.outcome === 'success', 'completion_unverified')
    const after = await read()
    requireChat(validRead(after) && after.state === 'done' && after.entries.length === 2 &&
      isDeepStrictEqual(after.entries[0], { kind: 'message', role: 'user', text: prompt }), 'history_unverified')
    const reply = after.entries[1]
    if (typeof reply?.text === 'string' && Buffer.byteLength(reply.text) > 2048) throw new ChatFault('reply_too_large')
    requireChat(reply?.kind === 'message' && reply.role === 'assistant' && Object.keys(reply).length === 3 &&
      Object.hasOwn(reply, 'text') && safePublicText(reply.text) && reply.text.trim() &&
      Buffer.byteLength(reply.text) <= 2048, 'reply_unverified')
    return reply.text
  }

  dispose(binding) {
    return this.broker.dispose(binding)
  }
}
