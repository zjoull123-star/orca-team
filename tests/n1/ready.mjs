export default async function ready(x){
  const {query,pin,board,go,a,b,c,admin,click,current,get,assert,result}=x
  let rs
  for(let i=0;i<120;i++) {
    rs=await query("SELECT r.state,r.space_kind,r.generation,r.container,p.attempts,p.blocked FROM team.runtimes r JOIN team.personal_starts p USING(org,generation) WHERE r.state!='retired'")
    assert(!rs.some(r=>r.attempts>0 || r.blocked), 'Instance provisioning blocked')
    if(rs.filter(r=>r.state==='ready').length===3)break
    await x.delay(250)
  }
  console.log(rs.map(({state,space_kind,attempts,blocked})=>[space_kind,state,attempts,blocked]))
  assert.equal(rs.filter(r=>r.state==='ready').length,3)
  assert.equal(new Set(rs.map(r=>r.container)).size,3)
  assert.equal((await query("SELECT * FROM team.project_checkout_bindings WHERE seed_commit=$1",[pin])).length,2)
  for (const p of [a,b]){
    await go(p,board)
    await click(p,'Open my project workbench')
    await p.getByText('New draft',{exact:true}).first().waitFor()
  }
  x.wa=current(a)
  x.wb=current(b)
  assert.notEqual(x.wa,x.wb)
  assert.equal(await get(a,x.wb),403)
  assert.equal(await get(b,x.wa),403)
  assert.equal(await get(c,x.wa),403)
  assert.equal(await get(admin,x.wa),404)
  result('N1a',{separateRoutes:true,checkouts:2,personal:1,crossOpen:'403/404'})
}
