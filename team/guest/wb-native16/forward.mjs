import net from 'node:net'
const proxy=net.createServer(s=>{
 const upstream=net.connect('/egress/egress')
 const close=()=>{s.destroy();upstream.destroy()}
 s.on('error',close);upstream.on('error',close)
 s.on('close',close);upstream.on('close',close)
 s.pipe(upstream).pipe(s)
})
proxy.maxConnections=12
proxy.listen(31516,'127.0.0.1')
