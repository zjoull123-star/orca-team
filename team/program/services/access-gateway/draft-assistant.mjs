import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { localModel, revise } from '../../packages/orca-adapter/member-qwen.mjs'
import { sha } from '../team-api/exchange.mjs'
import { readArtifactText } from '../team-api/artifact-content.mjs'
import { escape, field } from './portal.mjs'

const ttl = 15 * 60_000
const changed = { status: 409, message: 'The draft, permission or suggestion changed. Reopen the saved draft.' }
const busy = { status: 429, message: 'The private assistant is busy. Try again later.' }
const invalid = { status: 422, message: 'Use a short instruction and a saved text draft up to 8 KiB. Remove sensitive information.' }
const denied = { status: 403 }
const redirect = { status: 303 }

function valid(text, max) {
  if (typeof text !== 'string' || !text.trim() || !text.isWellFormed() || Buffer.byteLength(text) > max) return false
  try { return readArtifactText(Buffer.from(text)) === text } catch { return false }
}

function scope({ account, ctx, project, session }, draft) {
  return sha(JSON.stringify([account.org, account.actor, project, ctx.generation, ctx.member_version,
    localModel, draft.id, session]))
}

function panel(path, draft, file, slot) {
  const submit = (action, title, body = '', secondary = false) => `
    <form class="stack" method="post" action="${path}/assist">
      ${field('id', draft.id)}${field('action', action)}${field('expected', file.digest)}
      ${field('ticket', action === 'revoke' ? slot.grant : slot.ticket)}
      ${body}<button${secondary ? ' class="secondary"' : ''}>${title}</button>
    </form>`
  let body
  if (!slot.grant) {
    body = `<p>Allow local Qwen to edit this draft for 15 minutes in this session. Each request sends only the saved text and your instruction.</p>
      ${submit('allow', 'Allow for this draft')}`
  } else if (slot.phase === 'working') {
    body = `<p role="status">Preparing a suggestion. Your draft is unchanged.</p>
      <a href="${path}/draft/${draft.id}">Refresh suggestion</a>`
  } else if (slot.phase === 'review' && slot.base === file.digest) {
    body = `<h3>Proposed replacement</h3><pre dir="auto">${escape(slot.suggestion)}</pre>
      <p>Approval replaces the saved text above. Unsaved edits will be lost. Staged files and project versions stay unchanged.</p>
      <div class="actions">${submit('approve', 'Approve and save')}${submit('discard', 'Discard', '', true)}</div>`
  } else {
    const message = {
      review: 'The saved draft changed. Request a fresh suggestion.',
      failed: 'No complete suggestion is available. Review the saved draft before trying again.',
      applied: 'Saved to your private draft. Staged files and project versions are unchanged.',
      uncertain: file.digest === slot.output ? 'The saved draft matches the approved text.' :
        'Save could not be confirmed. Check the saved draft above. No automatic retry was made.',
    }[slot.phase]
    body = `${message ? '<p role="status">' + message + '</p>' : ''}
      ${submit('suggest', 'Suggest changes', `<label>Instruction for local Qwen
        <textarea name="instruction" rows="2" required maxlength="512" placeholder="Make the handoff shorter and keep all dates."></textarea></label>
        <p>Uses only the saved text (up to 8 KiB). Save your edits first.</p>`)}`
  }
  return `<section class="panel stack project-section" aria-label="Private draft assistant">
    <h2>Private draft assistant · Local Qwen</h2>
    <p>Only you can review suggestions. Nothing is staged or published automatically.</p>
    ${body}
    ${slot.grant ? `<div class="actions">${submit('revoke', 'Revoke access', '', true)}
      <p>Access and suggestions expire in ${Math.ceil((slot.until - performance.now()) / 60000)} min.</p></div>` : ''}
  </section>`
}

// One gateway owns a local deployment. Nothing here is persisted, shared with
// project code, or replayed on restart. Even an unconsumed consent form expires.
export function draftAssistant(socket) {
  const slots = new Map()
  let stopped = false
  let tail = Promise.resolve()
  let queued = 0

  function clear(key) {
    const slot = slots.get(key)
    slots.delete(key)
    slot?.abort?.abort()
    if (slot) delete slot.suggestion
  }
  function current(key) {
    const slot = slots.get(key)
    if (slot && performance.now() >= slot.until) clear(key)
    return slots.get(key)
  }
  const sweep = setInterval(() => { for (const key of slots.keys()) current(key) }, 30_000).unref()

  function view(work, path, draft, file) {
    const key = scope(work, draft)
    if (draft.origin && !draft.version) { clear(key); return '' }
    let slot = current(key)
    if (!slot) {
      if (stopped || slots.size >= 512) return '<p>Private draft assistant unavailable.</p>'
      slot = { ticket: randomUUID(), until: performance.now() + ttl }
      slots.set(key, slot)
    }
    return panel(path, draft, file, slot)
  }

  // Re-enter the ordinary session, membership and generation locks for each
  // transition. Start the request while authorized, wait for it outside PG.
  async function execute(access, job) {
    const { key, slot, id, controller } = job
    const active = () => !stopped && current(key) === slot && slot.abort === controller && slot.phase === 'working'
    const check = next => access(async work => {
      const draft = work.rows.find(d => d.id === id)
      if (!draft || !active() || scope(work, draft) !== key || (draft.origin && !draft.version)) return denied
      const file = await work.request({ op: 'read', id, name: draft.name })
      if (!active() || file.status !== 200 || file.digest !== slot.base || sha(file.text) !== slot.base) return changed
      return next(file)
    })
    try {
      if (!active()) return
      const start = await check(file => {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(35000)])
        const reply = revise(socket, file.text, job.instruction, signal).catch(() => null)
        return { reply }
      })
      if (!start?.reply) return
      const suggestion = await start.reply
      if (!active() || !valid(suggestion, 8192)) return
      await check(() => {
        slot.suggestion = suggestion
        slot.output = sha(suggestion)
        slot.ticket = randomUUID()
        slot.phase = 'review'
        return redirect
      })
    } finally {
      if (active()) { slot.phase = 'failed'; slot.ticket = randomUUID() }
      controller.abort()
      if (slot.abort === controller) delete slot.abort
    }
  }

  async function action(work, draft, data) {
    const key = scope(work, draft)
    const slot = current(key)
    const action = data.get('action')
    const ticket = data.get('ticket')
    const expected = data.get('expected')
    if (!['allow', 'suggest', 'approve', 'discard', 'revoke'].includes(action) ||
        !/^[a-f0-9]{64}$/.test(expected) || !ticket ||
        data.has('instruction') !== (action === 'suggest')) return invalid
    if (stopped || !slot) return denied
    if (action === 'revoke') {
      if (ticket !== slot.grant) return changed
      clear(key)
      return redirect
    }
    if (draft.origin && !draft.version) { clear(key); return changed }
    if (ticket !== slot.ticket || slot.phase === 'working') return changed
    if (action === 'discard') {
      if (slot.phase !== 'review') return changed
      delete slot.suggestion
      slot.ticket = randomUUID()
      slot.phase = 'ready'
      return redirect
    }
    const ref = { id: draft.id, name: draft.name }
    const file = await work.request({ op: 'read', ...ref })
    if (current(key) !== slot || ticket !== slot.ticket || file.status !== 200 || file.digest !== expected || sha(file.text) !== expected)
      return changed
    if (action === 'allow') {
      if (slot.grant) return changed
      Object.assign(slot, { grant: randomUUID(), ticket: randomUUID(), phase: 'ready', until: performance.now() + ttl })
      return redirect
    }
    if (!slot.grant) return denied
    if (action === 'suggest') {
      if (slot.phase === 'review' && slot.base === expected) return changed
      const instruction = data.get('instruction')
      if (!valid(instruction, 1536) || !valid(file.text, 8192)) return invalid
      if (queued >= 4) return busy
      delete slot.suggestion
      Object.assign(slot, { phase: 'working', base: expected, ticket: randomUUID(), abort: new AbortController() })
      return { status: 303, job: { id: draft.id, key, slot, controller: slot.abort, instruction } }
    }
    if (slot.phase !== 'review' || slot.base !== expected || sha(slot.suggestion) !== slot.output) return changed
    // Consume approval before the conditional write. A lost controller reply
    // can be checked by reading this draft, never by dispatching or saving twice.
    const text = slot.suggestion
    delete slot.suggestion
    slot.ticket = randomUUID()
    slot.phase = 'uncertain'
    const result = await work.request({ op: 'save', ...ref, expected, text }).catch(() => null)
    if (result?.status !== 200 || result.digest !== slot.output)
      return { status: result?.status === 409 ? 409 : 503, message: 'Save unconfirmed. Check the saved draft before making another edit.' }
    slot.phase = 'applied'
    return redirect
  }

  return {
    view, action,
    async submit(access, job) {
      if (queued >= 4 || stopped) { clear(job.key); return busy }
      queued++
      tail = tail.then(() => execute(access, job)).catch(() => {}).finally(() => { queued-- })
      // Long requests can be reopened from the workbench without redispatch.
      await Promise.race([tail, delay(20000, undefined, { ref: false })])
      return redirect
    },
    stop() {
      stopped = true
      clearInterval(sweep)
      for (const key of slots.keys()) clear(key)
      return tail
    },
  }
}
