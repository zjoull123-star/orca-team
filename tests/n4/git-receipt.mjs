// Synthetic transport for the single receipt test. Forward the exact operation
// to the real broker and lose only its successful response. Nothing is replayed.
import { createServer, connect } from 'node:net'
import { chmodSync, mkdirSync } from 'node:fs'
import { once } from 'node:events'
export default async function fault(root) {
  const control={socket:root+'/test-transport/git.sock',drop:false,writes:0,lost:0,receipts:0}
  mkdirSync(root+'/test-transport',{mode:0o700})
  const proxy=createServer(client=>{
    client.setTimeout(9000,()=>client.destroy())
    client.on('error',()=>client.destroy())
    let line=''
    client.on('data',data=>{
      line+=data
      if(!line.endsWith('\n')) return
      client.pause()
      const {action}=JSON.parse(line)
      if(action==='write')control.writes++
      if(action==='receipt')control.receipts++
      const upstream=connect(root+'/project-git/git.sock')
      upstream.on('error',()=>client.destroy())
      const chunks=[]
      upstream.on('connect',()=>upstream.write(line))
      upstream.on('data',c=>chunks.push(c))
      upstream.on('end',()=>{
        const body=Buffer.concat(chunks)
        if(control.drop && action==='write' && JSON.parse(body).status===200){
          control.lost++
          control.drop=false
          return client.destroy()
        }
        client.end(body)
      })
    })
  })
  proxy.listen(control.socket)
  await once(proxy,'listening')
  chmodSync(control.socket,0o600)
  control.close=()=>proxy.close()
  return control
}
