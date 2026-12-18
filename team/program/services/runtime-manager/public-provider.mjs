import { createServer } from 'node:http'
import { request } from 'node:https'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, copyFile, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ChatFault } from '../../packages/orca-adapter/public-chat.mjs'

const upstream = 'https://api.openai.com/v1/chat/completions'

export async function stagePi(pi, control) {
  const binary = join(control, 'pi-approved')
  await copyFile(pi.binary, binary, constants.COPYFILE_EXCL)
  const file = await open(binary, 'r')
  try {
    const hash = createHash('sha256')
    for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk)
    if (hash.digest('hex') !== pi.sha256) throw Error('Pi binary changed')
  } finally {
    await file.close()
  }
  await chmod(binary, 0o500)
  const artifacts = { binary }
  if (pi.manifest) {
    const manifest = join(control, 'pi-package.json')
    const file = await open(pi.manifest, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let data
    try {
      const info = await file.stat()
      if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.nlink !== 1 ||
          info.size > 64 * 1024) throw Error('Invalid Pi package manifest')
      const bytes = Buffer.alloc(64 * 1024 + 1)
      const {bytesRead} = await file.read(bytes, 0, bytes.length, 0)
      data = bytes.subarray(0, bytesRead)
      if (createHash('sha256').update(data).digest('hex') !== pi.manifestSha256)
        throw Error('Pi package manifest changed')
    } finally {
      await file.close()
    }
    await writeFile(manifest, data, {flag:'wx', mode:0o400})
    artifacts.manifest = manifest
  }
  return artifacts
}

export async function prepareRealProvider(config, control) {
  const artifacts = await stagePi(config.pi, control)
  const projects = new Map()
  const keys = new Set()
  for (const [project, entry] of Object.entries(config.projects)) {
    const executionMemoryMiB = Object.hasOwn(entry, 'executionMemoryMiB') ? entry.executionMemoryMiB : 768
    if (executionMemoryMiB !== 768 && executionMemoryMiB !== 1024)
      throw Error('Invalid public Pi execution memory')
    const secret = await open(entry.credentialFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let key
    try {
      const info = await secret.stat()
      if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.nlink !== 1 ||
          info.size < 1 || info.size > 4096) throw Error('Invalid provider credential file')
      const buffer = Buffer.alloc(4097)
      const { bytesRead } = await secret.read(buffer, 0, buffer.length, 0)
      key = buffer.subarray(0, bytesRead).toString('ascii').trim()
    } finally {
      await secret.close()
    }
    if (!/^[A-Za-z0-9_\-]{12,4000}$/.test(key) || keys.has(key)) throw Error('Invalid or reused project credential')
    keys.add(key)
    projects.set(project, { model: entry.model, identity: entry.identity, generation: entry.generation, executionMemoryMiB, key })
  }

  return { ...artifacts, version: config.pi.version, control, organization: config.organization, projects }
}

export function outgoingBody(data, model, prompt) {
  if (data?.model !== model || data.stream !== true || !Array.isArray(data.messages) ||
      (data.tools !== undefined && (!Array.isArray(data.tools) || data.tools.length)) ||
      data.tool_choice !== undefined && data.tool_choice !== 'none') return
  const users = data.messages.filter(({ role }) => role === 'user')
  if (users.length !== 1 || data.messages.some(({ role }) => !['user','system','developer'].includes(role))) return
  const content = users[0].content
  const actual = Array.isArray(content) && content.length === 1 && content[0]?.type === 'text' ?
    content[0].text : content
  if (actual !== prompt) return
  return JSON.stringify({model, messages:[{role:'user', content:prompt}], stream:true, max_completion_tokens:2048})
}

// A project run receives one private local socket. Its worker can make one
// exact-provider request, after the existing PG send admission, without the
// container having network access or ever receiving the provider credential.
export async function openProjectRelay(control, entry, send = request) {
  const temp = await mkdtemp(join(control, 'provider-'))
  const socket = join(temp, 'completion.sock')
  let prompt
  let used = false
  let active
  const clients = new Set()
  const server = createServer({ requestTimeout: 8000, headersTimeout: 4000 }, async (incoming, response) => {
    const reject = (status = 403) => {
      incoming.resume()
      if (!response.headersSent) response.writeHead(status, {'content-type':'application/json'})
        .end('{"error":{"message":"Project provider request declined"}}')
      else response.destroy()
    }
    if (used || prompt === undefined || incoming.method !== 'POST' || incoming.url !== '/v1/chat/completions' ||
        incoming.headers['content-type']?.split(';')[0] !== 'application/json') return reject()
    try {
      const chunks = []
      let length = 0
      for await (const chunk of incoming.iterator({destroyOnReturn:false})) {
        length += chunk.length
        if (length > 65536) return reject(413)
        chunks.push(chunk)
      }
      if (used || prompt === undefined) return reject()
      const body = outgoingBody(JSON.parse(Buffer.concat(chunks).toString()), entry.model, prompt)
      if (!body) return reject()
      used = true
      prompt = undefined
      active = send(upstream, { method:'POST', timeout:25_000, headers:{
        authorization:'Bearer ' + entry.key, 'content-type':'application/json',
        'content-length':Buffer.byteLength(body), accept:'text/event-stream',
      }}, (reply) => {
        if (reply.statusCode !== 200 || !reply.headers['content-type']?.startsWith('text/event-stream')) {
          reply.resume()
          return reject(502)
        }
        response.writeHead(200, {'content-type':'text/event-stream'})
        let bytes = 0
        reply.on('data', (chunk) => {
          bytes += chunk.length
          if (bytes > 1024 * 1024) {
            reply.destroy()
            response.destroy()
          }
        })
        reply.on('error', () => response.destroy())
        reply.pipe(response)
      })
      response.on('close', () => active?.destroy())
      active.on('timeout', () => active.destroy())
      active.on('error', () => reject(502))
      active.end(body)
    } catch {
      reject(422)
    }
  })
  server.on('connection', (client) => {
    clients.add(client)
    client.setTimeout(28_000, () => client.destroy())
    client.once('close', () => clients.delete(client))
  })
  try {
    await new Promise((resolve,reject) => {
      server.once('error', reject)
      server.listen(socket, resolve)
    })
    await chmod(socket, 0o600)
  } catch (error) {
    if (server.listening) server.close()
    await rm(temp,{recursive:true})
    throw error
  }
  return {
    socket,
    arm(text) {
      if (used || prompt !== undefined) throw new ChatFault('receipt_unverified')
      prompt = text
    },
    disarm() { prompt = undefined },
    abort() { prompt = undefined; active?.destroy() },
    async close() {
      prompt = undefined
      active?.destroy()
      for (const client of clients) client.destroy()
      await new Promise(resolve => server.close(resolve))
      await rm(temp,{recursive:true})
    },
  }
}
