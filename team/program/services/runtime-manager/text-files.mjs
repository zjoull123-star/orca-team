// Runs inside the authenticated generation. No arbitrary path, shell, model or repo execution.
import { readFileSync } from 'node:fs'
import { lstat, mkdir, open, rename, link, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { snapshot, sha, validArtifactFilename, limit } from '../team-api/exchange.mjs'
import { readArtifactText } from '../team-api/artifact-content.mjs'

async function write(dir, name, data, expected) {
  if (data.length > limit) throw Error()
  readArtifactText(data)
  const temp = dir + '/.' + randomUUID()
  const dest = dir + '/' + name
  const fd = await open(temp, 'wx', 0o600)
  try {
    await fd.writeFile(data)
    await fd.sync()
    // The controller holds the generation lock. Never adopt an unrelated destination.
    if (expected) {
      if ((await snapshot(dir, name)).digest !== expected) return { status: 409 }
      await rename(temp, dest)
    } else await link(temp, dest)
    const parent = await open(dir, 'r')
    try { await parent.sync() } finally { await parent.close() }
    return { status: 200, digest: sha(data) }
  } finally {
    await fd.close()
    await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e })
  }
}

async function run({ op, id, name, text, expected, imports, prior, verify }) {
  if (op === 'inbox') {
    const entries = []
    for (const item of imports) {
      const file = await snapshot('/exchange/in', item.filename, { imported: true })
      if (file.digest !== item.digest) throw Error()
      entries.push({ id: item.artifact, filename: item.filename, digest: file.digest, size: file.size })
    }
    return { status: 200, entries }
  }
  if (!validArtifactFilename(name) || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw Error()
  const dir = '/work/' + id
  if (op === 'new' || op === 'copy') {
    let data = Buffer.from(text ?? '')
    if (op === 'copy') {
      const file = await snapshot('/exchange/in', imports.filename, { imported: true })
      if (file.digest !== imports.digest) throw Error()
      data = Buffer.from(file.text)
    }
    await mkdir(dir, { mode: 0o700 })
    return write(dir, name, data, null)
  }
  if (!(await lstat(dir)).isDirectory()) throw Error()
  if (op === 'read') return { status: 200, ...await snapshot(dir, name) }
  if (!/^[a-f0-9]{64}$/.test(expected)) throw Error()
  if (op === 'save') return write(dir, name, Buffer.from(text), expected)
  if (op !== 'stage') throw Error()
  const file = await snapshot(dir, name)
  if (file.digest !== expected) return { status: 409 }

  // The generation lock covers both snapshots and the conditional write.
  // A lost acknowledgement can leave the requested bytes ahead of the PG marker.
  const out = '/exchange/out'
  const root = await lstat(out)
  if (!root.isDirectory() || root.uid !== process.getuid() || (root.mode & 0o077)) throw Error()
  let current
  const entry = await lstat(out + '/' + name).catch(err => {
    if (err.code !== 'ENOENT') throw err
  })
  if (entry) {
    if (!entry.isFile() || entry.uid !== process.getuid()) throw Error()
    current = (await snapshot(out, name)).digest
    if (current === file.digest) return { status: 200, digest: current }
  }
  // Verification never writes, including when another tab staged a newer draft.
  if (verify || current !== prior) return { status: 409 }
  return write(out, name, Buffer.from(file.text), prior)
}

try {
  process.stdout.write(JSON.stringify(await run(JSON.parse(readFileSync(0, 'utf8')))))
} catch (err) {
  process.stdout.write(JSON.stringify({ status: err.code === 'EEXIST' ? 409 : 422 }))
}
