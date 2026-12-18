// Loopback entry for the company subscription proxy. Native CLIs in this
// workbench talk plain HTTP to 127.0.0.1:6790 with a placeholder token; each
// connection is relayed byte for byte to the host's per-member socket, which
// adds the company account's credential. Nothing here ever holds a token.
import net from 'node:net'
const target='/link/team-provider.sock'
const server=net.createServer(client=>{
 const host=net.connect(target)
 const close=()=>{client.destroy();host.destroy()}
 client.on('error',close).on('close',close)
 host.on('error',close).on('close',close)
 client.pipe(host).pipe(client)
})
server.maxConnections=32
server.on('error',()=>process.exit(1))
server.listen(Number(process.env.ORCA_PROVIDER_PORT||6790),'127.0.0.1')
