import { Accounts, digest, isSqliteBusy, secret } from './accounts.mjs'
import { Registry } from './registry.mjs'
export { secret }

const MAX_SESSION = 30 * 60_000
// Preserve the row across a short race between enqueuing and expiry cleanup.
const SESSION_CLEANUP_GRACE = 60_000

export class Access {
  #lookupSession

  constructor(accounts, registry, now = Date.now) {
    this.now = now
    this.accounts = accounts
    this.registry = registry
    this.db = accounts.db
  }
  forkForGateway() {
    const file = this.db.location()
    if (file === null) return this
    const accounts = new Accounts(file, this.accounts.now)
    try {
      const registry = new Registry(accounts)
      accounts.db.exec('PRAGMA busy_timeout = 0')
      return new Access(accounts, registry, this.now)
    } catch (error) {
      accounts.close()
      throw error
    }
  }
  queueLogout(token) {
    if (!/^[A-Za-z0-9_-]{43}$/.test(token ?? '')) return { status: 'invalid' }
    const hash = digest(token)
    const queue = this.accounts.logoutQueue
    if (queue.get(hash)) return { status: 'queued', hash }
    const requested = this.now()
    try {
      if (!this.sessionByHash(hash)) return { status: 'invalid' }
    } catch (error) {
      // An exclusive lock may conceal the session. The durable update checks
      // the original hash, request time and epoch after the lock is released.
      if (!isSqliteBusy(error)) throw error
    }
    return queue.add(hash, requested) ? { status: 'queued', hash } : { status: 'full' }
  }
  #applyLogout({ hash, requested }) {
    this.db.prepare(`
      UPDATE users SET session_epoch = session_epoch + 1 WHERE enabled=1 AND EXISTS (
        SELECT 1 FROM sessions WHERE hash=? AND user=users.id AND epoch=users.session_epoch AND expires>?
      )
    `).run(hash, requested)
  }
  persistLogout(hash) {
    const queue = this.accounts.logoutQueue
    const item = queue.get(hash)
    if (!item) return
    this.#applyLogout(item)
    queue.complete([item])
  }
  flushLogouts() {
    const queue = this.accounts.logoutQueue
    const batch = queue.batch()
    if (!batch.length) return
    this.accounts.transaction(() => {
      for (const item of batch) this.#applyLogout(item)
    })
    // Removing an intent only after COMMIT makes a crash here safe to replay.
    queue.complete(batch)
  }
  login(name, password) {
    const verified = this.accounts.check(name, password)
    if (!verified) return null
    return this.accounts.transaction(() => {
      const current = this.accounts.active(verified.id)
      if (current?.epoch !== verified.epoch) return null
      const queue = this.accounts.logoutQueue
      if (queue.any()) {
        const sessions = this.db.prepare('SELECT hash FROM sessions WHERE user=? AND epoch=?')
          .all(current.id, current.sessionEpoch)
        for (const { hash } of sessions) {
          const item = queue.get(hash)
          if (item) this.#applyLogout(item)
        }
      }
      const value = secret()
      this.db.prepare('INSERT INTO sessions VALUES (?,?,?,?)')
        .run(digest(value), current.id, this.accounts.active(current.id).sessionEpoch, this.now() + MAX_SESSION)
      return value
    })
  }
  sessionByHash(key) {
    if (this.accounts.logoutQueue.get(key)) return null
    this.#lookupSession ??= this.db.prepare(`
      SELECT s.user, s.expires, u.epoch FROM sessions s JOIN users u ON u.id=s.user
      WHERE s.hash=? AND s.expires>? AND u.enabled=1 AND s.epoch=u.session_epoch
    `)
    return this.#lookupSession.get(key, this.now())
  }
  session(cookie) {
    return this.sessionByHash(digest(cookie))
  }
  renew(cookie) {
    if (!this.session(cookie)) return false
    return this.db.prepare(`UPDATE sessions SET expires=? WHERE hash=? AND EXISTS (
      SELECT 1 FROM users u WHERE u.id=sessions.user AND u.enabled=1 AND u.session_epoch=sessions.epoch
    )`).run(this.now() + MAX_SESSION, digest(cookie)).changes > 0
  }
  plan(cookie, space, org) {
    const subject = this.session(cookie)
    if (!subject) return null
    const binding = this.registry.binding(subject.user, space, org)
    return binding && { binding, subject }
  }
  issue(cookie, row) {
    const subject = this.session(cookie)
    if (!row || !subject || subject.user !== row.user || subject.epoch !== row.accountEpoch ||
        this.registry.route(row.host)?.generation !== row.generation) return null
    const ticket = secret()
    this.db.prepare("INSERT INTO grants VALUES (?,?,?,'ticket',?)")
      .run(digest(ticket), digest(cookie), row.generation, this.now() + 60_000)
    return { ticket, host: row.host }
  }
  #allowed(key, row, kind) {
    if (!row || this.registry.route(row.host)?.generation !== row.generation) return null
    const entry = this.db.prepare(`
      SELECT * FROM grants WHERE hash=? AND generation=? AND kind=? AND (kind='lease' OR expires>?)
    `).get(key, row.generation, kind, this.now())
    if (!entry) return null
    const session = this.sessionByHash(entry.session)
    return session?.user === row.user && session.epoch === row.accountEpoch ? entry : null
  }
  validTicket(ticket, row) {
    return !!this.#allowed(digest(ticket), row, 'ticket')
  }
  redeem(ticket, row) {
    const key = digest(ticket)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const entry = this.#allowed(key, row, 'ticket')
      let lease = null
      if (entry) {
        this.db.prepare('DELETE FROM grants WHERE hash=?').run(key)
        lease = secret()
        this.db.prepare("INSERT INTO grants VALUES (?,?,?,'lease',0)")
          .run(digest(lease), entry.session, row.generation)
      }
      this.db.exec('COMMIT')
      return lease
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  discard(lease) {
    this.discardHash(digest(lease))
  }
  discardHash(hash) {
    this.db.prepare("DELETE FROM grants WHERE hash=? AND kind='lease'").run(hash)
  }
  valid(lease, row) {
    return !!this.#allowed(digest(lease), row, 'lease')
  }
  sweep() {
    // Pending logout resolution can need the session row even after expiry.
    if (!this.accounts.logoutQueue.any()) this.db.prepare(`DELETE FROM sessions WHERE expires<=? OR NOT EXISTS (
      SELECT 1 FROM users u WHERE u.id=sessions.user AND u.enabled=1 AND u.session_epoch=sessions.epoch
    )`).run(this.now() - SESSION_CLEANUP_GRACE)
    this.db.prepare(`DELETE FROM grants WHERE (kind='ticket' AND expires<=?)
      OR generation IN (SELECT generation FROM generations WHERE state='retired')`).run(this.now())
  }
}
