import { closeSync, constants, fstatSync, openSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

const capacity = 4096
const batchSize = 64

export class LogoutQueue {
  #lookup
  #nonempty

  constructor(file) {
    const path = file === null ? ':memory:' : file + '.logout.sqlite'
    if (file !== null) {
      const fd = openSync(path, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600)
      try {
        const info = fstatSync(fd)
        if (!info.isFile() || (info.mode & 0o077) || (process.getuid && info.uid !== process.getuid()))
          throw Error('logout queue must be a private regular file owned by the service user')
      } finally {
        closeSync(fd)
      }
    }
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 0;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS pending_logout (
          hash TEXT PRIMARY KEY, requested INTEGER NOT NULL
        ) STRICT;
      `)
      this.#lookup = this.db.prepare('SELECT hash,requested FROM pending_logout WHERE hash=?')
      this.#nonempty = this.db.prepare('SELECT 1 FROM pending_logout LIMIT 1')
    } catch (error) {
      this.close()
      throw error
    }
  }

  get(hash) {
    return this.#lookup.get(hash)
  }

  add(hash, requested) {
    return this.db.prepare(`
      INSERT OR IGNORE INTO pending_logout(hash,requested)
      SELECT ?,? WHERE (SELECT count(*) FROM pending_logout)<?
    `).run(hash, requested, capacity).changes > 0 || !!this.get(hash)
  }

  any() {
    return !!this.#nonempty.get()
  }

  batch() {
    return this.db.prepare('SELECT hash,requested FROM pending_logout ORDER BY rowid LIMIT ?').all(batchSize)
  }

  complete(items) {
    this.db.prepare('DELETE FROM pending_logout WHERE hash IN (SELECT value FROM json_each(?))')
      .run(JSON.stringify(items.map(({ hash }) => hash)))
  }

  close() {
    this.db.close()
  }
}
