import { randomUUID } from 'node:crypto'

export const artifactScanLimit = 256
const pageSize = 50
const cursorLifetime = 5 * 60_000
const cursorCapacity = 1024
const sessionCursorCapacity = 16
const accountCursorCapacity = 64

export function scanArtifactPage(candidates, query) {
  const versions = []
  let scanned = 0
  const folded = query.toLowerCase()
  while (scanned < Math.min(candidates.length, artifactScanLimit) && versions.length < pageSize) {
    const { position, ...version } = candidates[scanned++]
    if (version.name.toLowerCase().includes(folded)) versions.push(version)
  }
  return { versions, scanned, before: scanned < candidates.length ? candidates[scanned - 1].position : null }
}

export class ArtifactCursors {
  #cursors = new Map()
  #sessions = new Map()
  #accountCursorCounts = new Map()

  constructor(now = Date.now) {
    this.now = now
  }

  get(value, key) {
    const row = this.#cursors.get(value)
    return row?.key === key && row.expires > this.now() ? row.before : undefined
  }

  #dropCursor(value, { session, account }) {
    this.#cursors.delete(value)
    const owned = this.#sessions.get(session)
    owned.delete(value)
    if (!owned.size) this.#sessions.delete(session)
    const remaining = this.#accountCursorCounts.get(account) - 1
    if (remaining) this.#accountCursorCounts.set(account, remaining)
    else this.#accountCursorCounts.delete(account)
  }

  page(account, session, key, { before, scanned }) {
    if (!before) return { scanned, nextCursor: null }
    const now = this.now()
    for (const [value, row] of this.#cursors) {
      if (row.expires > now) break
      this.#dropCursor(value, row)
    }
    const owned = this.#sessions.get(session)
    const full = this.#cursors.size >= cursorCapacity ||
      (this.#accountCursorCounts.get(account) ?? 0) >= accountCursorCapacity
    if (full && !owned) return { scanned, nextCursor: null, cursorLimited: true }
    if (owned && (full || owned.size >= sessionCursorCapacity)) {
      const oldest = owned.values().next().value
      this.#dropCursor(oldest, this.#cursors.get(oldest))
    }
    const value = randomUUID()
    const cursors = this.#sessions.get(session) ?? new Set()
    cursors.add(value)
    this.#sessions.set(session, cursors)
    this.#cursors.set(value, { account, session, key, before, expires: now + cursorLifetime })
    this.#accountCursorCounts.set(account, (this.#accountCursorCounts.get(account) ?? 0) + 1)
    return { scanned, nextCursor: value }
  }
}
