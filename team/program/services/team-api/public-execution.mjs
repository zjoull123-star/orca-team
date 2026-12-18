import { randomUUID } from 'node:crypto'
import { digest } from './accounts.mjs'
import { Artifacts } from './artifacts.mjs'
import { appendPublicMessage } from './threads.mjs'
import { executionFailureReason, reportPublicExecutionFailure } from './operational-events.mjs'
import { ChatFault, PublicChat, isPublicChatBroker, isExecutionId, safePublicText } from '../../packages/orca-adapter/public-chat.mjs'

const unavailable = () => ({ status: 404, message: 'Discussion, source message or execution unavailable.' })
const settingsKey = (org, project) => org + '/' + project
const cleanupBackoff = 5000
const persistenceBackoff = 500
const reviewSweepInterval = 1000
const conflict = (message) => ({ status: 409, message })
const inFlight = new Set(['starting', 'running'])
const cancellable = new Set(['queued', 'starting', 'running', 'review'])
const validAnswer = (body) => safePublicText(body) && body.trim() && Buffer.byteLength(body) <= 2048

export class PublicExecution {
  #active = new Map()
  #settings = new Map()
  #deferredWrites = new Map()
  #reviewCursor = ''
  #nextReviewSweep = 0
  #broker
  #persist
  #stopped = false

  constructor(projects, { broker, profiles = [], recoverInterrupted = false, artifacts = new Artifacts(projects),
    persist = (operation) => operation() } = {}) {
    this.projects = projects
    this.artifacts = artifacts
    this.accounts = projects.accounts
    this.db = projects.db
    this.#broker = broker
    this.#persist = persist
    this.chat = new PublicChat(broker)
    const identities = new Set()
    for (const { org, project, identity, generation } of profiles) {
      const key = settingsKey(org, project)
      if (!/^[a-z0-9_-]{1,64}$/.test(org) || !/^[a-z0-9_-]{1,64}$/.test(project) ||
          !isExecutionId(identity) || !isExecutionId(generation) || identities.has(identity) ||
          this.#settings.has(key) || !isPublicChatBroker(broker))
        throw Error('Invalid public execution profile')
      identities.add(identity)
      this.#settings.set(key, Object.freeze({ org, project, identity, generation }))
    }

    this.accounts.transaction(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS public_ai_runs (
          id TEXT PRIMARY KEY, org TEXT NOT NULL, project TEXT NOT NULL, thread TEXT NOT NULL,
          sequence INTEGER NOT NULL, actor TEXT NOT NULL REFERENCES users(id), session_hash TEXT NOT NULL,
          member_id INTEGER NOT NULL, member_version INTEGER NOT NULL, identity TEXT NOT NULL, generation TEXT NOT NULL,
          state TEXT NOT NULL, reason TEXT, answer TEXT, runtime_id TEXT, session_id TEXT, request_id TEXT,
          created INTEGER NOT NULL, updated INTEGER NOT NULL, cleanup TEXT NOT NULL DEFAULT 'none',
          cleanup_at INTEGER NOT NULL DEFAULT 0,
          UNIQUE(org, thread, sequence),
          FOREIGN KEY(org, project, thread) REFERENCES public_threads(org, project, id),
          FOREIGN KEY(org, thread, sequence) REFERENCES public_messages(org, thread, sequence)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS public_ai_queue ON public_ai_runs(state, created);
        CREATE INDEX IF NOT EXISTS public_ai_quota ON public_ai_runs(org, project, created, actor);
        CREATE INDEX IF NOT EXISTS public_ai_cleanup ON public_ai_runs(cleanup, cleanup_at);
        CREATE INDEX IF NOT EXISTS public_ai_review_scan ON public_ai_runs(state, id);
        CREATE UNIQUE INDEX IF NOT EXISTS public_ai_active_thread ON public_ai_runs(org, thread)
          WHERE state IN ('starting','running') OR cleanup IN ('pending','retry');
        CREATE TABLE IF NOT EXISTS public_ai_review_integrity (
          run TEXT PRIMARY KEY REFERENCES public_ai_runs(id), input_hash TEXT NOT NULL, answer_hash TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS public_ai_decisions (
          run TEXT PRIMARY KEY REFERENCES public_ai_runs(id), actor TEXT NOT NULL REFERENCES users(id),
          action TEXT NOT NULL CHECK(action IN ('confirm','cancel')), request_id TEXT NOT NULL,
          prior_state TEXT NOT NULL, at INTEGER NOT NULL, answer_hash TEXT, published_sequence INTEGER
        ) STRICT;
      `)
      // Recovery is opt-in and is only called after the prior gateway process has stopped.
      if (recoverInterrupted) {
        const interrupted = this.db.prepare(`
          SELECT * FROM public_ai_runs WHERE state IN ('starting','running') OR (state='cancelled' AND cleanup='pending')
        `).all()
        for (const run of interrupted) {
          if (run.state !== 'cancelled') {
            const authorized = this.#current(run)
            this.#finish(run.id, authorized ? 'unknown' : 'revoked', authorized ? 'interrupted' : 'authorization_changed')
          }
          this.db.prepare("UPDATE public_ai_runs SET cleanup='retry', cleanup_at=? WHERE id=?").run(Date.now(), run.id)
        }
      }
    })
  }

  #board(token, org, thread) {
    const target = this.db.prepare('SELECT project FROM public_threads WHERE org=? AND id=?').get(org, thread)
    return target && this.projects.authorize(token, org, target.project)
  }

  #message(org, thread, sequence) {
    return this.db.prepare(`
      SELECT m.author, m.body, m.attachment_ids FROM public_messages m
      WHERE m.org=? AND m.thread=? AND m.sequence=? AND NOT EXISTS (
        SELECT 1 FROM public_message_replies r WHERE r.org=m.org AND r.thread=m.thread AND r.sequence=m.sequence
      )
    `).get(org, thread, sequence)
  }

  #input(board, org, project, message, visibilityOnly = false) {
    if (!message || !safePublicText(message.body) || !message.body.trim()) return
    const ids = JSON.parse(message.attachment_ids)
    const references = []
    let bytes = Buffer.byteLength(message.body)
    const subject = { user: board.account.id }
    for (const id of ids) {
      const version = this.artifacts.executionReference(subject, org, project, id, 8192 - bytes, visibilityOnly)
      if (!version) return
      bytes += version.size
      if (visibilityOnly) continue
      let text
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(version.bytes)
      } catch {
        return
      }
      if (!safePublicText(text) || !safePublicText(version.name)) return
      references.push({ id, name: version.name, version: version.version, text })
    }
    return visibilityOnly ? true : JSON.stringify({ message: message.body, references })
  }

  #authorized(run, board) {
    const profile = this.#settings.get(settingsKey(run.org, run.project))
    return profile?.identity === run.identity && profile.generation === run.generation &&
      board?.account.id === run.actor && board.project.id === run.project &&
      board.member.role === 'writer' && board.member.id === run.member_id &&
      board.member.version === run.member_version
  }

  #authorizedInput(run, board, visibilityOnly) {
    if (!this.#authorized(run, board)) return
    const message = this.#message(run.org, run.thread, run.sequence)
    if (message?.author === run.actor) return this.#input(board, run.org, run.project, message, visibilityOnly)
  }

  #current(run, visibilityOnly) {
    const subject = this.projects.access.sessionByHash(run.session_hash)
    return this.#authorizedInput(run, this.projects.authorizeSubject(subject, run.org, run.project), visibilityOnly)
  }

  #visible(run, board) {
    if (run.state === 'review') {
      const input = this.#authorizedInput(run, board)
      if (!input) this.#finish(run.id, 'revoked', 'authorization_changed')
      else if (!this.#reviewDigest(run, input)) this.#finish(run.id, 'unavailable', 'candidate_changed')
      return this.#view(this.#find(run.id))
    }
    return this.#view(run)
  }

  #rememberReview(id, prompt, answer) {
    const hash = digest(answer)
    this.db.prepare('INSERT INTO public_ai_review_integrity VALUES (?,?,?)').run(id, digest(prompt), hash)
    return hash
  }

  #reviewDigest(run, prompt) {
    if (!validAnswer(run.answer)) return
    const sealed = this.db.prepare('SELECT * FROM public_ai_review_integrity WHERE run=?').get(run.id)
    // Item 13 saved the checked answer and used immutable source messages and published versions.
    if (!sealed) return this.#rememberReview(run.id, prompt, run.answer)
    if (sealed.input_hash === digest(prompt) && sealed.answer_hash === digest(run.answer)) return sealed.answer_hash
  }

  #state(run) {
    return inFlight.has(run.state) && this.#deferredWrites.has(run.id) ? 'reconciling' : run.state
  }

  #view(run) {
    const state = this.#state(run)
    const decision = this.db.prepare('SELECT action,at,published_sequence AS publishedSequence FROM public_ai_decisions WHERE run=?')
      .get(run.id)
    return {
      id: run.id, sequence: run.sequence, authorId: run.actor, state,
      reason: state === 'reconciling' ? 'persistence_pending' : run.reason,
      cleanup: run.cleanup, created: run.created, updated: run.updated,
      ...(run.state === 'review' && { candidate: run.answer, candidateDigest: digest(run.answer) }),
      ...(decision && { decision }),
    }
  }

  enqueue(token, org, thread, sequence, projectPath) {
    return this.accounts.transaction(() => {
      const board = this.#board(token, org, thread)
      if (!board || (projectPath !== undefined && board.project.id !== projectPath)) return unavailable()
      if (board.member.role !== 'writer') return { status: 403, message: 'Your current role cannot request project AI.' }
      const project = board.project.id
      const profile = this.#settings.get(settingsKey(org, project))
      if (!profile) return { status: 503, message: 'Project AI is disabled.' }
      const source = this.#message(org, thread, sequence)
      if (source?.author !== board.account.id) return unavailable()
      const prior = this.db.prepare('SELECT * FROM public_ai_runs WHERE org=? AND thread=? AND sequence=?')
        .get(org, thread, sequence)
      if (prior) return { status: 200, run: this.#visible(prior, board) }
      if (!this.#input(board, org, project, source)) return { status: 422, message: 'Message or references are unavailable for project AI.' }
      const now = Date.now()
      const counts = this.db.prepare(`
        SELECT count(*) AS project, count(*) FILTER (WHERE actor=?) AS actor
        FROM public_ai_runs WHERE org=? AND project=? AND created>?
      `).get(board.account.id, org, project, now - 60_000)
      const pending = this.db.prepare(`
        SELECT count(*) AS total FROM public_ai_runs
        WHERE state IN ('queued','starting','running') OR cleanup IN ('pending','retry')
      `).get().total
      if (counts.project >= 12 || counts.actor >= 4 || pending >= 64)
        return { status: 429, message: 'Project AI posting limit reached.' }
      const id = randomUUID()
      this.db.prepare(`
        INSERT INTO public_ai_runs (id,org,project,thread,sequence,actor,session_hash,member_id,member_version,
          identity,generation,state,created,updated) VALUES (?,?,?,?,?,?,?,?,?,?,?,'queued',?,?)
      `).run(id, org, project, thread, sequence, board.account.id, digest(token), board.member.id,
        board.member.version, profile.identity, profile.generation, now, now)
      return { status: 202, run: this.#view(this.#find(id)) }
    })
  }

  status(token, org, thread, id) {
    return this.accounts.transaction(() => {
      const board = this.#board(token, org, thread)
      if (!board) return unavailable()
      if (!id) return { status: 200, enabled: this.#settings.has(settingsKey(org, board.project.id)) }
      const run = this.#find(id)
      if (!run || run.org !== org || run.thread !== thread || run.actor !== board.account.id) return unavailable()
      return { status: 200, run: this.#visible(run, board) }
    })
  }

  dashboard(token, org, project, thread, id) {
    return this.accounts.transaction(() => {
      const board = this.#board(token, org, thread)
      if (board?.project.id !== project) return unavailable()
      const enabled = this.#settings.has(settingsKey(org, project))
      const owner = board.account.id
      const target = this.db.prepare('SELECT title FROM public_threads WHERE org=? AND id=?').get(org, thread)
      if (id) {
        const run = this.#find(id)
        if (!run || run.org !== org || run.thread !== thread || run.actor !== owner) return unavailable()
        const visible = this.#visible(run, board)
        return { status: 200, board, enabled, title: target.title, run: visible,
          canCancel: this.#authorized(run, board) && (cancellable.has(visible.state) || visible.state === 'reconciling') }
      }
      const runs = this.db.prepare(`
        SELECT id,sequence,state FROM public_ai_runs WHERE org=? AND thread=? AND actor=? ORDER BY sequence DESC LIMIT 32
      `).all(org, thread, owner)
      const messages = enabled && board.member.role === 'writer' ? this.db.prepare(`
        SELECT m.sequence, m.body FROM public_messages m WHERE m.org=? AND m.thread=? AND m.author=?
          AND NOT EXISTS (SELECT 1 FROM public_message_replies r WHERE r.org=m.org AND r.thread=m.thread AND r.sequence=m.sequence)
        ORDER BY m.sequence DESC LIMIT 32
      `).all(org, thread, owner) : []
      return { status: 200, board, enabled, title: target.title, runs: runs.map((run) => ({ ...run, state: this.#state(run) })), messages }
    })
  }

  decide(token, org, thread, id, action, requestId, candidateDigest, projectPath) {
    const result = this.accounts.transaction(() => {
      const board = this.#board(token, org, thread)
      const run = this.#find(id)
      if (!board || (projectPath !== undefined && board.project.id !== projectPath) ||
          !run || run.org !== org || run.thread !== thread || run.actor !== board.account.id) return unavailable()
      if (!this.#authorized(run, board)) return { status: 403, message: 'Your current project authorization cannot decide this run.' }
      const prior = this.db.prepare('SELECT * FROM public_ai_decisions WHERE run=?').get(id)
      if (prior) return prior.request_id === requestId && prior.action === action &&
        prior.answer_hash === (candidateDigest ?? null) ?
        { status: 200, replay: true, run: this.#view(run) } : conflict('This run already has a decision.')
      let publishedSequence
      if (action === 'confirm') {
        if (run.state !== 'review' || run.cleanup !== 'done') return conflict('This run has no publishable candidate.')
        const input = this.#authorizedInput(run, board)
        if (!input) {
          this.#finish(id, 'revoked', 'authorization_changed')
          return conflict('The source message or references are no longer approved for this run.')
        }
        const checkedDigest = this.#reviewDigest(run, input)
        if (!checkedDigest) {
          this.#finish(id, 'unavailable', 'candidate_changed')
          return conflict('The candidate could not be verified.')
        }
        if (candidateDigest !== checkedDigest) return conflict('The candidate changed. Refresh before confirming.')
        publishedSequence = appendPublicMessage(this.db, {
          org, project: run.project, thread, author: run.actor, requestId: randomUUID(),
          body: run.answer, attachmentIds: '[]', replyTo: run.sequence,
        })
      } else if (!cancellable.has(run.state)) return conflict('This run can no longer be cancelled.')
      this.db.prepare('INSERT INTO public_ai_decisions VALUES (?,?,?,?,?,?,?,?)')
        .run(id, run.actor, action, requestId, run.state, Date.now(), candidateDigest ?? null, publishedSequence ?? null)
      this.#finish(id, action === 'confirm' ? 'posted' : 'cancelled')
      return { status: action === 'confirm' ? 201 : 200, run: this.#view(this.#find(id)) }
    })
    if (result.run?.state === 'cancelled') this.#active.get(id)?.abort.abort()
    return result
  }

  #find(id) {
    return this.db.prepare('SELECT * FROM public_ai_runs WHERE id=?').get(id)
  }

  #finish(id, state, reason = null, answer = null) {
    this.db.prepare('UPDATE public_ai_runs SET state=?, reason=?, answer=?, updated=? WHERE id=?')
      .run(state, reason, answer, Date.now(), id)
    if (state !== 'review') this.db.prepare('DELETE FROM public_ai_review_integrity WHERE run=?').run(id)
  }

  #claim() {
    return this.accounts.transaction(() => {
      const run = this.db.prepare(`
        SELECT q.* FROM public_ai_runs q WHERE q.state='queued' AND NOT EXISTS (
          SELECT 1 FROM public_ai_runs a WHERE a.org=q.org AND a.thread=q.thread
          AND (a.state IN ('starting','running') OR a.cleanup IN ('pending','retry'))
        ) ORDER BY q.rowid LIMIT 1
      `).get()
      if (!run) return
      const prompt = this.#current(run)
      if (!prompt) this.#finish(run.id, 'revoked', 'authorization_changed')
      else {
        this.db.prepare("UPDATE public_ai_runs SET state='starting', cleanup='pending', updated=? WHERE id=?")
          .run(Date.now(), run.id)
      }
      return { run, prompt }
    })
  }

  #binding(run) {
    return Object.freeze({
      org: run.org, project: run.project, identity: run.identity, generation: run.generation, run: run.id,
    })
  }

  async #dispose(run) {
    let verified = false
    try {
      verified = await this.chat.dispose(this.#binding(run)) === true
    } catch {
      // Leave the cleanup record pending for the next sweep. Never return broker diagnostics to the portal.
    }
    return verified
  }

  #writeCleanup(id, cleaned, expected) {
    this.db.prepare('UPDATE public_ai_runs SET cleanup=?, cleanup_at=?, updated=? WHERE id=? AND cleanup=?')
      .run(cleaned ? 'done' : 'retry', cleaned ? 0 : Date.now() + cleanupBackoff, Date.now(), id, expected)
  }

  #complete(id, { cleaned, prompt, answer, reason, signal }) {
    this.accounts.transaction(() => {
      const run = this.#find(id)
      if (!run || run.cleanup !== 'pending' || (!inFlight.has(run.state) && run.state !== 'cancelled')) return
      this.#writeCleanup(id, cleaned, 'pending')
      if (run.state === 'cancelled') return

      const current = this.#current(run)
      if (!current || (prompt !== undefined && current !== prompt))
        this.#finish(id, 'revoked', 'authorization_changed')
      else if (reason === 'persistence_unverified')
        this.#finish(id, 'unknown', reason)
      else if (!cleaned) this.#finish(id, 'unknown', 'cleanup_unverified')
      else if (answer && !signal.aborted) {
        this.#rememberReview(id, prompt, answer)
        this.#finish(id, 'review', null, answer)
      } else {
        this.#finish(id, run.state === 'running' ? 'unknown' : 'unavailable', reason ?? 'execution_interrupted')
      }
    })
  }

  #deferWrite(id, write) {
    this.#deferredWrites.set(id, { write, due: Date.now() + persistenceBackoff, delay: persistenceBackoff })
    console.warn('public_ai_persistence_deferred run=' + id)
  }

  async #save(id, write, onBudgetExhausted) {
    try {
      await this.#persist(write)
    } catch {
      this.#deferWrite(id, onBudgetExhausted)
    }
  }

  #reconcileWrites(now) {
    for (const [id, deferred] of this.#deferredWrites) {
      if (deferred.due > now) continue
      try {
        deferred.write()
        this.#deferredWrites.delete(id)
      } catch {
        deferred.delay = Math.min(deferred.delay * 2, cleanupBackoff)
        deferred.due = now + deferred.delay
      }
      break
    }
  }

  async #retryCleanup(run) {
    const { id } = run
    const cleaned = await this.#dispose(run)
    const write = () => this.#writeCleanup(id, cleaned, 'retry')
    await this.#save(id, write, write)
  }

  #sweepReviews(now) {
    if (now < this.#nextReviewSweep) return
    this.#nextReviewSweep = now + reviewSweepInterval
    const batch = this.db.prepare("SELECT id FROM public_ai_runs WHERE state='review' AND id>? ORDER BY id LIMIT 32")
      .all(this.#reviewCursor)
    if (batch.length) this.accounts.transaction(() => {
      for (const { id } of batch) {
        const run = this.#find(id)
        if (run?.state !== 'review') continue
        // Completed candidates follow the author and membership independently of the original login.
        const board = this.projects.authorizeSubject({ user: run.actor }, run.org, run.project)
        if (!this.#authorizedInput(run, board)) this.#finish(run.id, 'revoked', 'authorization_changed')
      }
    })
    this.#reviewCursor = batch.length === 32 ? batch.at(-1).id : ''
  }

  #reconcileCompletion(id, cleaned) {
    return () => this.#complete(id, { cleaned, reason: 'persistence_unverified' })
  }

  async #execute(run, prompt, abort) {
    const { id } = run
    const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(60_000)])
    const admit = (command) => {
      const outcome = this.accounts.transaction(() => {
        // Keep the lock through authorization and spawn; publish any denial receipt before throwing.
        if (this.#current(run) !== prompt) return new ChatFault('authorization_changed')
        const state = this.#find(id).state
        if (state !== 'starting' && state !== 'running') return new ChatFault('execution_interrupted')
        return command()
      })
      if (outcome instanceof ChatFault) throw outcome
      return outcome
    }
    const record = ({ runtimeId, sessionId, requestId, sending }) => {
      if (sending) this.db.prepare("UPDATE public_ai_runs SET state='running', session_id=?, updated=? WHERE id=? AND state='starting'")
        .run(sessionId, Date.now(), id)
      else if (runtimeId) this.db.prepare('UPDATE public_ai_runs SET runtime_id=? WHERE id=?').run(runtimeId, id)
      else this.db.prepare('UPDATE public_ai_runs SET request_id=? WHERE id=?').run(requestId, id)
    }
    let answer, reason
    try {
      answer = await this.chat.execute(this.#binding(run), prompt, { admit, signal, record })
    } catch (error) {
      reason = executionFailureReason(error)
    }
    const cleaned = await this.#dispose(run)
    if (!abort.signal.aborted) reportPublicExecutionFailure(id, reason, cleaned)
    await this.#save(id, () => this.#complete(id, { cleaned, prompt, answer, reason, signal }),
      this.#reconcileCompletion(id, cleaned))
  }

  #start(run, operation, fallback) {
    const abort = new AbortController()
    const entry = { run, abort }
    this.#active.set(run.id, entry)
    entry.done = operation(abort).catch(() => this.#deferWrite(run.id, fallback))
      .finally(() => this.#active.delete(run.id))
  }

  sweep() {
    if (this.#stopped || !this.#broker) return
    const now = Date.now()
    this.#reconcileWrites(now)
    for (const { run, abort } of this.#active.values()) {
      try {
        if (this.#find(run.id).state === 'cancelled' || !this.#current(run, true)) abort.abort()
      } catch {
        abort.abort()
      }
    }
    this.#sweepReviews(now)
    if (this.#active.size >= 4) return
    const occupied = JSON.stringify([...this.#active.keys(), ...this.#deferredWrites.keys()])
    const cleanup = this.db.prepare(`
      SELECT * FROM public_ai_runs WHERE cleanup='retry' AND cleanup_at<=?
      AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY cleanup_at LIMIT 1
    `).get(now, occupied)
    if (cleanup) this.#start(cleanup, () => this.#retryCleanup(cleanup), () => this.#writeCleanup(cleanup.id, false, 'retry'))
    if (!this.#settings.size || this.#active.size >= 4) return
    const next = this.#claim()
    if (next?.prompt) this.#start(next.run, (abort) => this.#execute(next.run, next.prompt, abort),
      this.#reconcileCompletion(next.run.id, false))
  }

  async stop() {
    this.#stopped = true
    for (const { abort } of this.#active.values()) abort.abort()
    await Promise.all([...this.#active.values()].map(({ done }) => done))
  }
}
