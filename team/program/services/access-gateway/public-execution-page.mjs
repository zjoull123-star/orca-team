import { randomUUID } from 'node:crypto'
import { escape, layout } from './portal.mjs'

const states = {
  queued: 'Queued', starting: 'Starting', running: 'Running', review: 'Ready for confirmation',
  reconciling: 'Awaiting reconciliation', unknown: 'Result unknown', unavailable: 'Execution unavailable', revoked: 'Authorization changed',
  posted: 'Published', cancelled: 'Cancelled',
}

const reasons = {
  reply_too_large: 'The reply exceeded 2,048 UTF-8 bytes. It was not published. No automatic retry will run.',
  input_unavailable: 'The selected message or versions are no longer available for this request.',
  authorization_changed: 'Access for this run or its inputs could no longer be verified. This run did not publish a reply.',
  chat_unavailable: 'The configured project Agent is unavailable for this project.',
  receipt_unverified: 'A verified send receipt was not recorded. The Agent may already have received the message.',
  completion_unverified: 'Completion could not be verified for the original Agent request. A timeout or a request for attention can leave the result unknown.',
  wrong_request: 'The reported status could not be matched to the original Agent request or session.',
  history_unverified: 'The chat history could not be verified against this run.',
  persistence_pending: 'The service is checking the saved state of this run.',
}

const revokedCleanup = {
  none: 'This run stopped while queued. No runtime cleanup was needed.',
  retry: 'Runtime cleanup is pending and will be retried.',
  done: 'Runtime cleanup completed.',
}

function decision(path, action, label, digest) {
  return `<form method="post" action="${path}/${action}">
    <input type="hidden" name="requestId" value="${randomUUID()}">
    ${digest ? `<input type="hidden" name="candidateDigest" value="${digest}">` : ''}
    <button${action === 'cancel' ? ' class="secondary"' : ''}>${label}</button>
  </form>`
}

function selection(path, messages) {
  return `<p>Choose one of your messages and any attached versions. Unchecked files stay out of the request.
      The combined limit is 8,192 UTF-8 bytes. Replies must fit within 2,048 bytes. Only you can publish the result.</p>
    ${messages.map(({ sequence, body, versions = [] }) => `<details class="ai-choice">
      <summary>Message #${sequence} · ${Buffer.byteLength(body)} bytes · ${escape(Array.from(body).slice(0, 64).join(''))}</summary>
      <pre dir="auto">${escape(body)}</pre>
      <form method="post" action="${path}" class="stack">
        <input type="hidden" name="sequence" value="${sequence}">
        ${versions.map(v => `<label class="version-choice"><input type="checkbox" name="version" value="${v.id}">
          ${escape(v.name)} · v${v.version} · ${v.bytes} bytes</label>`).join('')}
        <div><button>Request project AI</button></div>
      </form>
    </details>`).join('')}`
}

export function publicExecutionPage({ board, title, enabled, run, canCancel, runs, messages, explicitVersions }, path, problem,
  { canPublish = true, acceptNewRuns = true, offlineSubstitute = false, realProvider = false, localQwen = false } = {}) {
  const root = path.slice(0, path.lastIndexOf('/'))
  const header = `<header class="intro"><a href="${root}">Back to discussion</a>
    <h1>Project AI runs</h1><p>${escape(title)}</p></header>`
  const notice = problem ? `<p class="notice" role="alert">${escape(problem)}</p>` :
    !acceptNewRuns ? '<p class="notice">New project AI runs are disabled. Existing runs can still be reviewed.</p>' : ''
  let content
  if (run) {
    const detail = path + '/' + run.id
    const published = run.state === 'posted' ? run.decision?.publishedSequence : undefined
    const cleanupStatus = (run.state === 'revoked' && revokedCleanup[run.cleanup]) ||
      (['pending', 'retry'].includes(run.cleanup) && 'Runtime cleanup pending')
    content = `<section class="panel stack">
      <a href="${path}">All my runs</a>
      <h2>Message #${run.sequence}</h2>
      <p>Run reference <code>${escape(run.id)}</code></p>
      <p id="ai-state" aria-live="polite">${states[run.state]}</p>
      ${run.reason ? `<p>Reason ${escape(reasons[run.reason] ?? run.reason.replaceAll('_', ' '))}</p>` : ''}
      ${cleanupStatus ? `<p>${cleanupStatus}</p>` : ''}
      <p>Refreshing this page only reads this run's recorded status. It does not query the Agent provider or send another message.</p>
      ${['reconciling', 'unknown'].includes(run.state) ? `<p class="notice">Share the run reference with authorized maintenance staff.
        They can check the original operation if its original receipt is available to them.
        If the receipt is missing or the original result cannot be verified, leave the run pending verification.
        There is no candidate available for review.
        Do not dispatch it again or publish a reply.</p>` : ''}
      ${Number.isSafeInteger(published) && published > 0 ?
        `<p>Confirmation recorded. <a href="${root}?message=${published}#message-${published}">Public reply #${published}</a></p>` : ''}
      ${run.state === 'cancelled' ? '<p>Cancellation recorded. No reply was published.</p>' : ''}
      ${run.state === 'review' ? `<h3>Private preview</h3>
        <p>${canPublish ? 'Only you can see this candidate. Confirm to publish it to this discussion.' : 'This candidate is awaiting a separate publication review.'}</p>
        <p class="message-body" id="ai-candidate">${escape(run.candidate)}</p>
        ${canPublish && run.candidateDigest ? decision(detail, 'confirm', 'Confirm and publish', run.candidateDigest) : ''}` : ''}
      ${canCancel ? decision(detail, 'cancel', 'Cancel run') : ''}
      <a href="${detail}">Check original request status</a>
    </section>`
  } else {
    const requested = new Set(runs.map(({ sequence }) => sequence))
    const unrequested = messages.filter(({ sequence }) => !requested.has(sequence))
    content = `<section class="panel stack">
      ${acceptNewRuns && !enabled ? '<p>Project AI is disabled.</p>' : ''}
      ${acceptNewRuns && enabled && unrequested.length && explicitVersions ? selection(path, unrequested) : ''}
      ${acceptNewRuns && enabled && unrequested.length && !explicitVersions ? `<form method="post" action="${path}" class="stack">
        <label>My public message <select name="sequence" required>${unrequested.map(({ sequence, body }) =>
          `<option value="${sequence}">#${sequence} ${escape(Array.from(body).slice(0, 100).join(''))}</option>`).join('')}</select></label>
        <p>Submitting queues your message. Replies require confirmation.</p>
        <div><button>Request project AI</button></div>
      </form>` : ''}
      <h2>My recent runs</h2>
      ${runs.length ? `<p>Open the run for your message to check the original request.</p>
        <ul class="project-list">${runs.map(({ id, sequence, state }) =>
        `<li><a href="${path}/${id}">Message #${sequence} · ${states[state]}</a></li>`).join('')}</ul>` : '<p>No runs in this discussion.</p>'}
    </section>`
  }
  const mode = offlineSubstitute ? '<p class="notice">Offline validation mode. Replies are synthetic.</p>' :
    localQwen ? '<p class="notice">Local Qwen · Project identity · No private workspace, tools or previous chats. Review before publishing.</p>' :
    realProvider ? '<p class="notice">Project Pi can send your selected message and approved attachments to OpenAI. ' +
      'Tools and private files are unavailable. Review the reply before publishing.</p>' : ''
  return layout('Project AI runs', header + notice + mode + content, board.account, 'projects')
}
