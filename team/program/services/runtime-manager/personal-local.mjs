import { connect } from 'node:net'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export function localPersonalRuntime({ controlSocket, links }) {
  const invoke = (action, row, { device, link, signal, text } = {}) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const client = connect({ path: controlSocket, signal })
    const unavailable = () => Object.assign(Error('Personal controller unavailable'), {
      pairingPending: action === 'pair',
    })
    const parts = []
    let bytes = 0
    client.setTimeout(action === 'pair' ? 8000 : 24000, () => client.destroy(Error('Personal controller timed out')))
    client.once('error', () => reject(unavailable()))
    client.once('close', () => reject(unavailable()))
    client.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > (action === 'text' ? 425984 : 65536)) client.destroy(Error('Invalid personal controller response'))
      else parts.push(chunk)
    })
    client.once('end', () => {
      try {
        const reply = JSON.parse(Buffer.concat(parts))
        if (reply.ok === true) return resolve(reply.result)
        if (reply.ok !== false) throw Error()
        // A complete controller response proves dispatch has settled.
        const blocked = reply.category === 'source-unavailable' ? 'source' : reply.category?.includes('storage') ? 'volume' :
          reply.category === 'address-unavailable' ? 'address' : null
        reject(Object.assign(Error('Personal controller did not complete the operation'), { blocked }))
      } catch {
        reject(unavailable())
      }
    })
    client.end(JSON.stringify({ action, row, device, link, text }) + '\n')
  })
  return {
    ensure: (row) => invoke('ensure', row),
    observe: (row, link) => invoke('observe', row, { link }),
    isolateLink: (row, link) => invoke('isolate-link', row, { link }),
    revokeLink: (row, link, device) => invoke('revoke-link', row, { link, device }),
    manager: invoke,
    versionFor(row) {
      if (!uuid.test(row.generation) || !uuid.test(row.runtime)) throw Error('Invalid personal identity')
      const file = join(dirname(controlSocket), 'release-' + row.generation + '-' + row.runtime + '.json')
      const r = JSON.parse(readFileSync(file, 'utf8'))
      if (r.generation !== row.generation || r.runtime !== row.runtime || r.container !== row.container ||
          !/^0[.]1[.]0[+][a-f0-9]{12}$/.test(r.artifact)) throw Error('Instance release mismatch')
      return r.artifact
    },
    socketFor(row) {
      if (!uuid.test(row.generation)) throw Error('Invalid personal generation')
      return join(links, row.generation, row.generation + '.sock')
    },
  }
}
