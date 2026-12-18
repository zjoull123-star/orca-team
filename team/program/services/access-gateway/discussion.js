const messages = document.querySelector('#discussion-messages')
const status = document.querySelector('#discussion-status')
const eventUrl = new URL(messages.dataset.events, location.origin)
const historyUrl = new URL(eventUrl.href)
historyUrl.pathname = historyUrl.pathname.replace(/\/events$/, '/messages')
let cursor = Number(messages.dataset.cursor)
let events
let retry
let retryMs = 3000
let stopped = false

function append(event) {
  const message = JSON.parse(event.data)
  if (message.sequence <= cursor) return
  const row = document.createElement('li')
  row.className = 'task'
  row.id = 'message-' + message.sequence
  row.dataset.sequence = message.sequence
  const author = document.createElement('strong')
  author.textContent = message.replyTo === undefined ? message.author :
    'Project AI · confirmed by ' + message.author + ' · reply to #' + message.replyTo
  const body = document.createElement('p')
  body.className = 'message-body'
  body.textContent = message.body
  row.append(author, body)
  for (const attachment of message.attachments) {
    const link = document.createElement('a')
    link.className = 'message-attachment'
    link.href = messages.dataset.files + '/' + attachment.id + '/view'
    link.textContent = attachment.name + ' · v' + attachment.version
    row.append(link)
  }
  messages.append(row)
  cursor = message.sequence
}

async function checkAccess() {
  historyUrl.searchParams.set('after', cursor)
  let response
  try {
    response = await fetch(historyUrl, { signal: AbortSignal.timeout(5000) })
  } catch {
    // A failed probe cannot establish that access has been revoked.
  }
  if (stopped) return
  if (response?.status === 404) {
    messages.replaceChildren()
    document.querySelector('#discussion-compose')?.remove()
    document.querySelector('#discussion-title').textContent = 'Discussion unavailable'
    document.title = 'Discussion unavailable · Orca Team'
    status.textContent = 'Discussion unavailable. Reload to check access.'
    return
  }
  if (response?.status === 422) {
    status.textContent = 'The discussion cursor is invalid. Reload to resume live updates.'
    return
  }
  status.textContent = 'Live updates are temporarily unavailable. Retrying…'
  retry = setTimeout(connect, retryMs + Math.floor(Math.random() * 1000))
  retryMs = Math.min(15000, retryMs * 2)
}

function connect() {
  eventUrl.searchParams.set('after', cursor)
  events = new EventSource(eventUrl)
  events.addEventListener('message', append)
  events.addEventListener('open', () => {
    status.textContent = ''
    retryMs = 3000
  })
  events.addEventListener('error', () => {
    if (events.readyState === EventSource.CLOSED) void checkAccess()
    else status.textContent = 'Reconnecting to the discussion…'
  })
}

connect()
window.addEventListener('pagehide', () => {
  stopped = true
  clearTimeout(retry)
  events.close()
})
window.addEventListener('pageshow', (event) => { if (event.persisted) window.location.reload() })

const attachmentSearch = document.querySelector('[data-attachment-search]')
if (attachmentSearch) {
  const picker = document.querySelector('select[name=attachmentId]')
  const input = attachmentSearch.querySelector('[data-attachment-query]')
  const find = attachmentSearch.querySelector('[data-attachment-find]')
  const more = attachmentSearch.querySelector('[data-attachment-next]')
  const notice = document.querySelector('[data-attachment-status]')
  let query = ''
  let next = null

  async function fetchChoices(q, cursor) {
    if (find.disabled) return
    if (picker.selectedOptions.length > 8) {
      notice.textContent = 'Select up to eight published versions.'
      return
    }
    find.disabled = more.disabled = picker.disabled = true
    const compose = picker.form
    const post = compose.querySelector('button[type=submit], button:not([type])')
    post.disabled = true
    const params = new URLSearchParams({ q })
    if (cursor) params.set('cursor', cursor)
    try {
      const response = await fetch(attachmentSearch.dataset.attachmentSearch, { method: 'POST', body: params,
        signal: AbortSignal.timeout(5000) })
      if (!attachmentSearch.isConnected) return
      if (!response.ok) {
        more.hidden = true
        next = null
        if (response.status === 403 || response.status === 404) {
          picker.replaceChildren()
          notice.textContent = 'Attachments are unavailable for your current access.'
          return
        }
        notice.textContent = response.status === 422 ? 'This attachment search is unavailable. Start a new search.' :
          'Attachment search is temporarily unavailable. Try again.'
        return
      }
      const { versions, nextCursor, cursorLimited } = await response.json()
      const selected = [...picker.selectedOptions]
      const selectedIds = new Set(selected.map((option) => option.value))
      picker.replaceChildren(...selected, ...versions.filter(({ id }) => !selectedIds.has(id))
        .map(({ name, id, version }) => new Option(name + ' · v' + version, id)))
      query = q
      next = nextCursor
      more.hidden = !next
      notice.textContent = cursorLimited ? 'More results are available. Start a new search to try again.' :
        versions.length ? '' : next ? 'No matches on this page. More results may be available.' : 'No matching attachments.'
    } catch {
      notice.textContent = 'Attachment search is temporarily unavailable. Try again.'
    } finally {
      find.disabled = more.disabled = picker.disabled = post.disabled = false
    }
  }

  find.addEventListener('click', () => void fetchChoices(input.value, null))
  more.addEventListener('click', () => { if (next) void fetchChoices(query, next) })
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      void fetchChoices(input.value, null)
    }
  })
}
