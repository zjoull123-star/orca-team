    require(row.repo_commit===null)
    const dir=join(nativeRoot,'registry',generation)
    await requirePath(dir,'directory')
    const file=join(dir,'ready')
    await requirePath(file,'file')
    const ready=JSON.parse(await readFile(file,'utf8'))
    require(ready.generation===generation&&ready.container===row.container&&ready.runtime===row.runtime)
    const bind=JSON.parse(await readFile(join(dir,'binding'),'utf8'))
    require(['org','generation','host','space','actor'].every(k=>bind[k]===row[k])&&!bind.repo_commit)
    phase='native-observation'
    const now=await adapter.observe(row)
    require(now.generation===generation&&now.container===row.container&&uuid.test(now.runtime))
    const {execFileSync}=await import('node:child_process')
    const inspect=()=>{
      const reply=JSON.parse(execFileSync('/usr/bin/docker',['--host','unix:///var/run/docker.sock','exec','-w','/work',row.container,'orca-ide','pair','devices','--environment','local','--json'],{timeout:6000,stdio:['ignore','pipe','ignore']}))
      require(reply.ok&&reply._meta.runtimeId===now.runtime)
      const all=reply.result.devices
      require(all.every(d=>d.lastSeenAt&&uuid.test(d.deviceId)))
      require(JSON.stringify(all.map(d=>d.deviceId).sort())===JSON.stringify(now.devices))
    }
    inspect()
    if(now.runtime!==row.runtime){
      await requestTransaction(pool,true,async client=>{
        phase='pair-lock'
        const {rows:[{claimed}]}=await client.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1::text,6112027)) AS claimed',[generation])
        require(claimed===true)
        phase='device-proof'
        const devices=await client.query('SELECT device,bound FROM team.devices WHERE org=$1 AND generation=$2',[row.org,generation])
        require(devices.rows.every(d=>d.bound&&now.devices.includes(d.device)))
        phase='expired-unassigned'
        const removed=await client.query("DELETE FROM team.workbench_offers WHERE org=$1 AND generation=$2 AND device IS NULL AND expires<clock_timestamp()-interval '60 seconds'",[row.org,generation])
        require(removed.rowCount<=1)
        phase='publish'
        const {rows}=await client.query('SELECT team.workbench_idle_transition($1,$2,$3,$4,$5,$6,$7,$8,$9) AS changed',[...values,now.runtime])
        require(rows.length===1&&rows[0].changed===true)
        inspect()
      })
      phase='receipt'
      const {rename,open}=await import('node:fs/promises')
      const tmp=file+'.refresh-'+crypto.randomUUID()
      const fd=await open(tmp,'wx',0o600)
      try{await fd.writeFile(JSON.stringify({...ready,runtime:now.runtime}));await fd.sync()}finally{await fd.close()}
      await rename(tmp,file)
      const parent=await open(dir,'r')
      try{await parent.sync()}finally{await parent.close()}
    }
    phase='readback'
    inspect()
    console.log(JSON.stringify({ok:true,changed:now.runtime!==row.runtime}))
