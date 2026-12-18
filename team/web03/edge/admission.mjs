import {isIP} from 'node:net'

// The frozen Team gateway allows 60/address and 10/address+login per minute.
// The proxy is one upstream address, even when the edge sees several clients.
const WINDOW_MS = 60_000
const PER_SOURCE = 3
const SHARED = 8
const AUTH = new Set(['/account/password', '/members/rejoin', '/sessions', '/invites', '/accept-invite'])

export function countsAgainstAuthBudget(method, path) {
  return method === 'POST' && AUTH.has(path)
}

export function cloudflareAddress(values) {
  if (values?.length !== 1 || !/^[0-9a-f:.]+$/i.test(values[0])) return null
  const address = values[0]
  const family = isIP(address)
  if (family === 4) return address
  if (family !== 6) return null

  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1)
  if (!canonical.startsWith('::ffff:')) return canonical
  const words = canonical.slice(7).split(':').map(word => parseInt(word, 16))
  return words.flatMap(word => [word >> 8, word & 255]).join('.')
}

export function authBudget(now = () => performance.now()) {
  // On a restart the upstream counters may still contain accepted requests.
  const firstAllowed = now() + WINDOW_MS
  let admissions = []

  return source => {
    const current = now()
    if (current < firstAllowed) {
      return {retryAfter: Math.ceil((firstAllowed - current) / 1000)}
    }

    admissions = admissions.filter(entry => entry.until > current)
    const own = admissions.filter(entry => entry.source === source)
    const blockedUntil = []
    if (own.length >= PER_SOURCE) blockedUntil.push(Math.min(...own.map(entry => entry.until)))
    if (admissions.length >= SHARED) blockedUntil.push(Math.min(...admissions.map(entry => entry.until)))
    if (blockedUntil.length) {
      const wait = Math.max(...blockedUntil) - current
      return {retryAfter: Number.isFinite(wait) ? Math.ceil(wait / 1000) : WINDOW_MS / 1000}
    }

    // A slow request occupies capacity while it is in flight. Reserve another
    // full window once the upstream connection is closed.
    const entry = {source, until: Infinity}
    admissions.push(entry)
    return {complete: () => { entry.until = now() + WINDOW_MS }}
  }
}
