import { constants as flags } from 'node:fs'
import { lstat, open, writeFile } from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { checkArtifactMetadata, readArtifactText, SensitiveArtifactError } from './artifact-content.mjs'

export const limit = 64 * 1024
export const validArtifactFilename = (name) => /^[a-zA-Z0-9][\w-]{0,63}\.txt$/.test(name)
export const sha = (b) => createHash('sha256').update(b).digest('hex')
const reply = (status, body = {}) => ({ status, body })
const forbidden = () => reply(403)

export async function snapshot(dir, name, { imported = false } = {}) {
  if (imported ? !/^v[1-9][0-9]{0,9}-[a-zA-Z0-9][\w-]{0,63}\.txt$/.test(name) : !validArtifactFilename(name)) throw Error('name')
  checkArtifactMetadata(name)
  const path = dir + '/' + name
  const file = await open(path, flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK)
  try {
    const stat = await file.stat({ bigint: true })
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > limit) throw Error('type or size')
    const data = Buffer.alloc(Number(stat.size))
    const { bytesRead } = await file.read(data)
    const after = await file.stat({ bigint: true })
    const entry = await lstat(path, { bigint: true })
    const unchanged = (value) => value.dev === stat.dev && value.ino === stat.ino &&
      value.size === stat.size && value.ctimeNs === stat.ctimeNs && value.mtimeNs === stat.mtimeNs && value.nlink === 1n
    if (bytesRead !== data.length || !unchanged(after) || !entry.isFile() || !unchanged(entry))
      throw Error('changed')
    return { text: readArtifactText(data), digest: sha(data), size: data.length }
  } finally {
    await file.close()
  }
}

// A single synthetic project. Never accept a source path, destination user or object key from a client.
export class Exchange {
  #previews = new Map()
  #versions = []
  constructor(rows, root = '/exchange', registry = null) {
    this.rows = rows
    this.root = root
    this.registry = registry
  }
  async action(user, route, body) {
    const member = () => this.registry ? this.registry.membership(user, 'project', 'lab') :
      this.rows.find((r) => r.user === user && r.space === 'project')
    const row = member()
    if (!row || !['writer', 'reader'].includes(row.role) || (this.registry && !row.workbench)) return forbidden()
    const generation = row.version
    const version = this.#versions.length
    if (route === '/versions')
      return reply(
        200,
        this.#versions.map(({ text, ...meta }) => meta),
      )
    if (row.role !== 'writer') return forbidden()
    if (route === '/preview') {
      const name = body.get('name')
      let file, rejection
      try {
        file = await snapshot(this.root + '/' + user + '/out', name)
      } catch (error) {
        if (!(error instanceof SensitiveArtifactError)) throw error
        rejection = error.message
      }
      const current = member()
      if (current?.version !== generation || current.role !== 'writer') return forbidden()
      if (rejection) return reply(422, { message: rejection })
      const id = randomUUID()
      const members = this.rows
        .filter((r) => r.space === 'project' && ['reader', 'writer'].includes(r.role))
        .map((r) => r.user)
      this.#previews.set(id, { user, generation, name, file, version })
      return reply(200, { id, name, project: 'project', members, base: version, ...file })
    }
    if (route === '/publish') {
      const id = body.get('id')
      const item = this.#previews.get(id)
      if (
        !item ||
        item.user !== user ||
        item.generation !== generation ||
        item.file.digest !== body.get('digest')
      )
        return forbidden()
      if (item.version !== version || body.get('base') !== String(version)) return reply(409)
      this.#versions.push(
        Object.freeze({ author: user, name: item.name, ...item.file, version: version + 1 }),
      )
      this.#previews.delete(id)
      return reply(201, { version: version + 1, digest: item.file.digest })
    }
    if (route === '/import') {
      const item = this.#versions.find((v) => String(v.version) === body.get('version'))
      if (!item || sha(item.text) !== item.digest) return reply(404)
      await writeFile(this.root + '/' + user + '/in/v' + item.version + '-' + item.name, item.text, {
        flag: 'wx',
        mode: 0o400,
      })
      return reply(201, { digest: item.digest })
    }
    return reply(404)
  }
}
