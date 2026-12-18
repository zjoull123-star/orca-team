import { closeSync, constants, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync,
  openSync, readSync, unlinkSync, writeFileSync } from 'node:fs'
import { sha } from './exchange.mjs'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

function entry(path) {
  try {
    return lstatSync(path, { bigint: true })
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function sameFile(first, second) {
  return first?.isFile() && second?.isFile() && first.dev === second.dev && first.ino === second.ino
}

function syncDirectory(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function verify(path, expected, size, digest, sync = false) {
  if (!expected?.isFile() || expected.size !== BigInt(size)) return false
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!sameFile(expected, before) || before.size !== BigInt(size)) return false
    const data = Buffer.alloc(size)
    const count = readSync(fd, data, 0, size, 0)
    const after = fstatSync(fd, { bigint: true })
    if (count !== size || after.size !== before.size || after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs || sha(data) !== digest || !sameFile(after, entry(path))) return false
    if (sync) fsyncSync(fd)
    return true
  } finally {
    closeSync(fd)
  }
}

// The staging directory is a sibling of the member volumes. Only the gateway mounts its parent writable.
export class ArtifactImportFiles {
  constructor(root, { workbenchPattern = uuid } = {}) {
    this.root = root
    this.staging = root + '/.artifact-imports'
    this.workbenchPattern = workbenchPattern
  }

  paths(operation) {
    if (!uuid.test(operation.id) || !this.workbenchPattern.test(operation.workbench) ||
      !/^v[1-9][0-9]*-[a-zA-Z0-9][\w-]{0,63}\.txt$/.test(operation.filename)) throw Error('Invalid import target')
    if (!entry(this.root)?.isDirectory()) throw Error('Import volume unavailable')
    const directory = this.root + '/' + operation.workbench
    if (!entry(directory)?.isDirectory()) throw Error('Import workbench unavailable')
    return { directory, destination: directory + '/' + operation.filename, proof: this.staging + '/' + operation.id }
  }

  stagingReady(create = false) {
    if (!entry(this.root)?.isDirectory()) throw Error('Import volume unavailable')
    if (create) {
      try {
        mkdirSync(this.staging, { mode: 0o700 })
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
    const stat = entry(this.staging)
    if (!stat) return false
    if (!stat.isDirectory() || (stat.mode & 0o077n) !== 0n || stat.uid !== BigInt(process.getuid()))
      throw Error('Import staging has unexpected ownership or permissions')
    if (create) syncDirectory(this.root)
    return true
  }

  exists(operation) {
    return !!entry(this.paths(operation).destination)
  }

  proof(operation, { sync = false } = {}) {
    const { directory, destination, proof } = this.paths(operation)
    const current = entry(destination)
    const staged = this.stagingReady() && entry(proof)
    if (!sameFile(current, staged) || !verify(destination, current, operation.size, operation.digest, sync)) return
    if (sync) {
      syncDirectory(this.staging)
      syncDirectory(directory)
    }
    return { dev: String(current.dev), ino: String(current.ino) }
  }

  completed(operation) {
    const { destination } = this.paths(operation)
    const current = entry(destination)
    return current?.isFile() && String(current.dev) === operation.file_dev && String(current.ino) === operation.file_ino &&
      verify(destination, current, operation.size, operation.digest)
  }

  publish(operation, bytes) {
    const { destination, proof } = this.paths(operation)
    this.stagingReady(true)
    const staged = entry(proof)
    if (!verify(proof, staged, operation.size, operation.digest, true)) {
      // A crash during staging can leave a partial private file. Only a
      // one-link regular file from this operation is eligible for replacement.
      if (staged) {
        if (!staged.isFile() || staged.nlink !== 1n) throw Error('Import proof cannot be replaced')
        unlinkSync(proof)
      }
      const fd = openSync(proof, 'wx', 0o400)
      try {
        writeFileSync(fd, bytes)
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
    }
    syncDirectory(this.staging)
    linkSync(proof, destination)
  }

  clearProof(operation) {
    if (!uuid.test(operation.id)) throw Error('Invalid import proof identifier')
    if (!this.stagingReady()) return
    const proof = this.staging + '/' + operation.id
    const current = entry(proof)
    if (current && (!current.isFile() || String(current.dev) !== operation.file_dev || String(current.ino) !== operation.file_ino))
      throw Error('Import proof does not match the receipt')
    if (current) {
      try { unlinkSync(proof) } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    syncDirectory(this.staging)
  }
}
