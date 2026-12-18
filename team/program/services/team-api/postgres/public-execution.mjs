import { randomUUID } from 'node:crypto'
import { ProjectQwen } from '../../../packages/orca-adapter/project-qwen.mjs'
import { ChatFault, PublicChat, isPublicChatBroker, isExecutionId, safePublicText } from '../../../packages/orca-adapter/public-chat.mjs'
import { readArtifactText } from '../artifact-content.mjs'
import { portalTransaction } from './portal.mjs'
import { executionFailureReason, reportPublicExecutionFailure } from '../operational-events.mjs'

const messages = new Map([
  [403, 'Your current role cannot perform this project AI action.'],
  [404, 'Discussion, source message or execution unavailable.'],
  [409, 'This run has already received a decision or has ended.'],
  [422, 'Message or references are unavailable for project AI.'],
  [429, 'Project AI posting limit reached.'],
  [503, 'Project AI is disabled for this project.'],
])
const explain = result => messages.has(result.status) && !result.message ?
  { ...result, message: messages.get(result.status) } : result
const admissionDisabled = Object.freeze({ status: 503, message: 'Project AI is disabled in this installation.' })
const missing = Object.freeze({ status: 404, message: messages.get(404) })
const cancellable = new Set(['queued', 'starting', 'running', 'review'])

function prepareInput(input) {
  if (!safePublicText(input?.message) || !input.message.trim() || !Array.isArray(input.references)) return
  try { readArtifactText(Buffer.from(input.message)) } catch { return }
  const references = []
  let size = Buffer.byteLength(input.message)
  if (size > 8192 || input.references.length > 8) return
  for (const { id, name, version, bytes } of input.references) {
    if (typeof bytes !== 'string' || !/^(?:[a-f0-9]{2})*$/.test(bytes)) return
    const buffer = Buffer.from(bytes, 'hex')
    size += buffer.length
    if (size > 8192 || !isExecutionId(id) || !safePublicText(name) || !Number.isSafeInteger(version)) return
    let text
    try { text = readArtifactText(buffer) } catch { return }
    if (!safePublicText(text)) return
    references.push({ id, name, version, text })
  }
  return JSON.stringify({ message: input.message, references })
}

export async function postgresPublicExecution(pool, { acceptNewRuns = true, intakeReady = () => true } = {}) {
  const { rows: [{ installed, decision_table, confirmation, selection }] } = await pool.query(`
    SELECT (SELECT count(*)=2 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity
              AND c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
              AND NOT has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE')
              AND NOT has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE'))
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='team' AND c.relname IN ('public_ai_runs','public_ai_profiles'))
      AND has_function_privilege(current_user,to_regprocedure('team.ai_inspect(uuid,uuid,uuid,boolean)'),'EXECUTE')
      AND has_function_privilege(current_user,to_regprocedure('team.ai_enqueue(uuid,uuid,bigint,text)'),'EXECUTE')
      AND has_function_privilege(current_user,to_regprocedure('team.ai_cancel(uuid,uuid,uuid,uuid)'),'EXECUTE') AS installed,
      to_regclass('team.public_ai_decisions') IS NOT NULL AS decision_table,
      coalesce(has_function_privilege(current_user,to_regprocedure('team.ai_decide(uuid,uuid,uuid,text,uuid,text)'),
        'EXECUTE'),false) AS confirmation,
      coalesce(has_function_privilege(current_user,to_regprocedure('team.ai_enqueue_selected(uuid,uuid,bigint,text,uuid[])'),
        'EXECUTE'),false) AS selection
  `)
  if (!installed || decision_table !== confirmation) throw Error('Invalid PostgreSQL public AI schema or portal role')
  if (acceptNewRuns && (!selection || !confirmation)) throw Error('Project AI requires explicit version selection and private review')
  return new PostgresPublicExecution(pool, confirmation, acceptNewRuns, intakeReady)
}

class PostgresPublicExecution {
  constructor(pool, canPublish, acceptNewRuns, intakeReady) {
    this.pool = pool
    this.canPublish = canPublish
    this.canSelectVersions = true
    this.acceptNewRuns = () => acceptNewRuns && intakeReady()
  }

  async #authorized(token, slug, thread, project, operation) {
    if (!isExecutionId(thread) || project !== undefined && !isExecutionId(project)) return missing
    return await portalTransaction(this.pool, token, true, (client, account) =>
      slug !== undefined && slug !== account.slug ? missing : operation(client, account)) ?? missing
  }

  async #enqueue(client, thread, project, sequence, hash, versions) {
    const { rows: [{ result }] } = await client.query('SELECT team.ai_enqueue_selected($1,$2,$3,$4,$5) AS result',
      [thread, project, sequence, hash, versions])
    return result
  }

  async enqueue(token, slug, thread, sequence, project, versions = []) {
    if (!Array.isArray(versions) || versions.length > 8 || !versions.every(isExecutionId) ||
        new Set(versions).size !== versions.length) return explain({ status: 422 })
    if (!this.acceptNewRuns()) {
      const access = await this.#inspect(token, slug, thread, project, undefined, false)
      return access.status === 200 ? admissionDisabled : access
    }
    const draft = await this.#authorized(token, slug, thread, project,
      client => this.#enqueue(client, thread, project, sequence, null, versions))
    if (draft.status !== 0) return explain(draft)
    if (!prepareInput(draft.input)) return { status: 422, message: 'Check the selected text for sensitive information and the 8,192 byte limit.' }
    if (!this.acceptNewRuns()) return admissionDisabled
    // Admission takes the global intake lock before the organization lock.
    // The preliminary read is already committed when we enter that transaction.
    return explain(await this.#authorized(token, slug, thread, project,
      client => this.#enqueue(client, thread, project, sequence, draft.hash, versions)))
  }

  status(token, slug, thread, id) {
    return this.#inspect(token, slug, thread, undefined, id, false)
  }

  dashboard(token, slug, project, thread, id) {
    return this.#inspect(token, slug, thread, project, id, true)
  }

  #inspect(token, slug, thread, project, id, dashboard) {
    if (id !== undefined && !isExecutionId(id)) return missing
    return this.#authorized(token, slug, thread, project, async (client, account) => {
      const { rows: [{ result }] } = await client.query('SELECT team.ai_inspect($1,$2,$3,$4) AS result',
        [thread, project, id, dashboard])
      if (result.status === 200 && id === undefined && !this.acceptNewRuns()) result.enabled = false
      if (result.status !== 200 || !dashboard) return explain(result)
      if (result.enabled && result.messages?.length) {
        const { rows } = await client.query(`SELECT a.sequence,v.id,v.name,v.version,octet_length(v.bytes) AS bytes
          FROM team.public_message_attachments a JOIN team.artifact_versions v
            ON v.id=a.version_id AND v.org=a.org AND v.project=a.project AND v.revoked IS NULL
          WHERE a.org=$1 AND a.project=$2 AND a.thread=$3 AND a.sequence=ANY($4::bigint[])
          ORDER BY a.sequence,a.position`, [account.org, result.project, thread, result.messages.map(m => m.sequence)])
        for (const message of result.messages)
          message.versions = rows.filter(row => String(row.sequence) === String(message.sequence))
      }
      return { ...result, explicitVersions: true, board: { account, member: { role: result.role } } }
    })
  }

  decide(token, slug, thread, id, action, requestId, candidateDigest, project) {
    if (!isExecutionId(id) || (action !== 'cancel' && !(action === 'confirm' && this.canPublish))) return missing
    return this.#authorized(token, slug, thread, project, async client => {
      const reply = this.canPublish ?
        await client.query('SELECT team.ai_decide($1,$2,$3,$4,$5,$6) AS result',
          [thread, project, id, action, requestId, candidateDigest]) :
        await client.query('SELECT team.ai_cancel($1,$2,$3,$4) AS result', [thread, project, id, requestId])
      return explain(reply.rows[0].result)
    })
  }
}

export async function startPostgresPublicAIConsumer(pool, broker, onDisconnect = () => {}) {
  if (!(broker instanceof ProjectQwen) && !isPublicChatBroker(broker))
    throw Error('A trusted PostgreSQL public AI broker is required')
  const client = await pool.connect()
  let disconnected = false
  let consumer
  const lost = () => {
    disconnected = true
    consumer?.lost()
    onDisconnect()
  }
  client.on('error', lost)
  try {
    const { rows: [{ acquired }] } = await client.query('SELECT pg_try_advisory_lock(6112028,1) AS acquired')
    if (!acquired) throw Error('Another PostgreSQL public AI consumer already owns the database')
    const singleSlot = broker.singleSlot === true
    if (singleSlot) {
      const { rows: [{ supported }] } = await client.query(
        "SELECT coalesce(has_function_privilege(current_user,to_regprocedure('team.ai_worker_next(uuid,boolean)'),'EXECUTE'),false) AS supported")
      if (!supported) throw Error('1024 MiB requires a single-slot capable database')
    }
    await client.query('SELECT team.ai_worker_recover()')
    if (disconnected) throw Error('PostgreSQL public AI consumer disconnected during recovery')
    consumer = new Consumer(client, broker, lost, singleSlot)
    consumer.start()
    return consumer
  } catch (error) {
    client.removeListener('error', lost)
    client.release(true)
    throw error
  }
}

class Consumer {
  #claim = randomUUID()
  #active = new Map()
  #pending = new Map()
  #pulse
  #timer
  #closed = false
  #disconnected = false
  #reviewAt = 0

  constructor(client, broker, onLost, singleSlot) {
    this.client = client
    this.chat = broker instanceof ProjectQwen ? broker : new PublicChat(broker)
    this.broker = broker
    this.onLost = onLost
    this.slotLimit = singleSlot ? 1 : 4
    this.nextClaim = singleSlot ? 'SELECT team.ai_worker_next($1,true) AS run' :
      'SELECT team.ai_worker_next($1) AS run'
  }

  start() {
    this.#timer = setInterval(() => this.#tick(), 100).unref()
  }

  lost() {
    this.#disconnected = true
    this.#pause()
  }

  #pause() {
    this.#closed = true
    clearInterval(this.#timer)
    for (const { controller } of this.#active.values()) controller.abort()
  }

  async stop() {
    this.#pause()
    await this.#pulse
    await Promise.all([...this.#active.values()].map(({ done }) => done))
    this.client.removeListener('error', this.onLost)
    // Destroy the physical connection. The session fence must never go back to the idle pool.
    this.client.release(true)
  }

  #binding(run) {
    return Object.freeze({ org: run.slug, project: run.project, identity: run.identity,
      generation: run.generation, run: run.id })
  }

  async #gate(run, action, value) {
    if (this.#disconnected) return null
    const { rows: [{ result }] } = await this.client.query(
      'SELECT team.ai_worker_gate($1,$2,$3,$4,$5) AS result', [run.org, run.id, this.#claim, action, value])
    return result
  }

  async #complete(run, cleaned, answer, reason) {
    const finalize = async (candidate, result) => this.client.query(
      'SELECT team.ai_worker_finish($1,$2,$3,$4,$5,$6,$7)',
      [run.org, run.id, this.#claim, cleaned, run.cleanupOnly, candidate, result])
    if (this.#disconnected) return
    try {
      await finalize(answer, reason)
    } catch {
      // A lost commit can have persisted the candidate. The next attempt is a
      // claim-checked reconciliation with no candidate and can only close an unsettled run.
      if (!this.#disconnected) this.#pending.set(run.id, {
        retryAt: Date.now() + 500, reconcile: () => finalize(null, 'persistence_unverified'),
      })
    }
  }

  async #perform(run, controller) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60_000)])
    const binding = this.#binding(run)
    let answer = null
    let reason = null
    let attemptedStart = false
    let verifiedStart = false
    if (!run.cleanupOnly) {
      const requireGate = async (action, value) => {
        signal.throwIfAborted()
        const current = await this.#gate(run, action, value)
        signal.throwIfAborted()
        if (!current) throw new ChatFault('authorization_changed')
        return current
      }
      const invoke = async (command, action, value) => {
        await requireGate(action, value)
        signal.throwIfAborted()
        return command()
      }
      const record = ({ runtimeId, requestId }) => {
        if (!runtimeId) return requireGate('receipt', requestId)
        verifiedStart = true
        return requireGate('runtime', runtimeId)
      }
      try {
        const prompt = prepareInput(await requireGate('input'))
        if (!prompt) throw new ChatFault('input_unavailable')
        signal.throwIfAborted()
        if (this.broker.authorized && !this.broker.authorized(binding)) throw new ChatFault('chat_unavailable')
        attemptedStart = true
        answer = await this.chat.execute(binding, prompt, {
          admit: command => invoke(command, 'verify'),
          admitSend: (command, sessionId) => invoke(command, 'send', sessionId), signal, record,
        })
      } catch (error) {
        reason = executionFailureReason(error)
      }
    }
    let cleaned = !run.cleanupOnly && !attemptedStart
    // A successor owns recovery after loss of the dedicated PostgreSQL connection.
    if (this.#disconnected) return
    try {
      if (run.uncertainStart || attemptedStart && !verifiedStart) {
        // No runtime receipt survived. Absence alone cannot rule out a
        // creation request that was admitted before the previous process died.
        cleaned = await this.broker.reconcileStart?.(binding) === true
      } else if (!cleaned) {
        cleaned = await this.chat.dispose(binding) === true
      }
    } catch {
      // Keep a durable cleanup fence on this thread until the broker can verify disposal.
    }
    if (!run.cleanupOnly && !controller.signal.aborted) reportPublicExecutionFailure(run.id, reason, cleaned)
    await this.#complete(run, cleaned, signal.aborted ? null : answer, reason)
  }

  #begin(run) {
    const controller = new AbortController()
    const entry = { run, controller }
    this.#active.set(run.id, entry)
    entry.done = this.#perform(run, controller).catch(() => {})
      .finally(() => this.#active.delete(run.id))
  }

  #tick() {
    if (this.#closed || this.#pulse) return
    this.#pulse = this.#sweep().catch(() => {
      for (const { controller } of this.#active.values()) controller.abort()
    }).finally(() => { this.#pulse = undefined })
  }

  async #sweep() {
    for (const { run, controller } of this.#active.values()) {
      if (!run.cleanupOnly && !controller.signal.aborted && !await this.#gate(run, 'verify')) controller.abort()
    }
    if (this.#closed) return
    for (const [id, entry] of this.#pending) {
      if (entry.retryAt > Date.now()) continue
      try {
        await entry.reconcile()
        this.#pending.delete(id)
      } catch {
        entry.retryAt = Date.now() + 5000
      }
      break
    }
    if (this.#closed) return
    if (Date.now() >= this.#reviewAt) {
      this.#reviewAt = Date.now() + 200
      await this.client.query('SELECT team.ai_worker_review()')
    }
    if (this.#closed || this.#active.size >= this.slotLimit) return
    const { rows: [{ run }] } = await this.client.query(this.nextClaim, [this.#claim])
    if (run) {
      this.#begin(run)
      if (this.#closed) this.#active.get(run.id)?.controller.abort()
    }
  }
}
