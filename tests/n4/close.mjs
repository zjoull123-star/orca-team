export default async x=>{
 const {query,delay,assert}=x
 await query("UPDATE team.runtimes SET state='retired' WHERE state<>'retired'")
 for(let i=0;i<45;i++){
  if(!(await query("SELECT 1 FROM team.cleanup_jobs WHERE completed_at IS NULL")).length)break
  await delay(250)
 }
 assert.equal((await query("SELECT 1 FROM team.cleanup_jobs WHERE completed_at IS NULL")).length,0)
 await query('DELETE FROM team.sessions')
 console.log('lab generations retired')
}
