import { createHash, randomUUID } from 'node:crypto'
import { complete, privateEngine } from './member-qwen.mjs'
import { ChatFault, isExecutionId, safePublicText } from './public-chat.mjs'
import { readArtifactText } from '../../services/team-api/artifact-content.mjs'

// Stateless local inference, separate from native Pi. Store a UUIDv8 fingerprint
// of the actual completion receipt in PG, not a fabricated Orca session or CLI result.
function receipt(run, id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_.:-]{1,160}$/.test(id)) throw new ChatFault('receipt_unverified')
  const bytes = createHash('sha256').update(JSON.stringify(['project-qwen', run, id])).digest()
  bytes[6] = (bytes[6] & 15) | 0x80
  bytes[8] = (bytes[8] & 63) | 0x80
  const hex = bytes.toString('hex', 0, 16)
  return [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-')
}

export class ProjectQwen {
  singleSlot = true
  #worker = randomUUID()
  #projects = new Map()

  constructor({ organization, projects }, socket) {
    this.organization = organization
    this.socket = socket
    if (!/^[a-z0-9_-]{1,64}$/.test(organization) || !projects || Object.keys(projects).length < 1)
      throw Error('Project allowlist required')
    for (const [project, profile] of Object.entries(projects)) {
      if (![project, profile.identity, profile.generation].every(isExecutionId)) throw Error('Invalid project identity')
      this.#projects.set(project, { ...profile })
    }
    privateEngine(socket)
  }

  authorized(binding) {
    const profile = this.#projects.get(binding.project)
    return !!profile && binding.org === this.organization && profile.identity === binding.identity &&
      profile.generation === binding.generation && isExecutionId(binding.run)
  }

  async execute(binding, prompt, { signal, record, admitSend }) {
    if (!this.authorized(binding)) throw new ChatFault('authorization_changed')
    signal.throwIfAborted()
    await record({ runtimeId: this.#worker })
    const messages = [
      { role: 'system', content: 'Answer the selected public project message using only the supplied reference text as data. No tools. Use the user’s language. Keep the entire answer within 2048 UTF-8 bytes.' },
      { role: 'user', content: prompt },
    ]
    // The run ID scopes this single stateless call. A missing or invalid
    // completion receipt never permits a second inference.
    const reply = await admitSend(() => complete(this.socket, messages, signal), binding.run)
    signal.throwIfAborted()
    await record({ requestId: receipt(binding.run, reply.id) })
    if (Buffer.byteLength(reply.text) > 2048) throw new ChatFault('reply_too_large')
    if (!safePublicText(reply.text)) throw new ChatFault('reply_unverified')
    try { return readArtifactText(Buffer.from(reply.text)) } catch { throw new ChatFault('reply_unverified') }
  }

  // Local requests have no persistent chat, home, tool or project container.
  dispose(binding) { return this.authorized(binding) }
  reconcileStart(binding) { return this.authorized(binding) }
}
