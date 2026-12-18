// Only the dedicated gateway can see this instance's socket. The container has no NIC.
import { createServer, connect } from 'node:net'
createServer((peer) => {
  const local = connect({ host: '127.0.0.1', port: 6768 })
  for (const [a, b] of [
    [peer, local],
    [local, peer],
  ]) {
    a.on('error', () => b.destroy())
    a.on('close', () => b.destroy())
    a.pipe(b)
  }
}).listen('/link/' + process.env.ORCA_INSTANCE_ID + '.sock')
