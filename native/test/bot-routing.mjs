// Offline. Check the argument vectors without starting a provider process.
import assert from 'node:assert/strict'
import catalog from '../../src/bot-models.json' with {type:'json'}
import {cliArguments,targets} from '../../src/cli.mjs'
import {modelSelection} from '../../src/model-selection.mjs'
import {agentFor,localModels} from '../bridge/drivers.mjs'
import {readFileSync} from 'node:fs'
import {publicAgyModels,createModelCatalog,agyLevel} from '../../src/agy-discovery.mjs'

let count=0
const cloud=JSON.parse(readFileSync(new URL('./cloud-models.json',import.meta.url)))
assert.deepEqual(localModels.map(r=>r.slug),[catalog.qwen[0].id])
for(const [engine,rows] of Object.entries(cloud)){
  assert.equal(modelSelection(engine).model,targets[engine])
  for(const listed of rows){
    const {modelId:model,efforts}=listed
    assert.equal(agentFor(model,cloud.codex),engine==='codex'?'codex':undefined)
    for(const effort of efforts.length?efforts:[null]){
      const pick={model,effort,listed}
      assert.deepEqual(modelSelection(engine,model,effort,listed),{model,effort})
      const args=cliArguments(engine,pick)
      const flag=engine==='codex'?'-m':'--model'
      assert.equal(args.filter(v=>v===flag).length,1)
      assert.equal(args[args.indexOf(flag)+1],model)
      if(engine==='codex')assert(args.includes('model_reasoning_effort='+JSON.stringify(effort)))
      if(engine==='claude'&&effort!==null)assert.equal(args[args.indexOf('--effort')+1],effort)
      else assert(!args.includes('--effort'))
      assert.throws(()=>cliArguments(engine,{...pick,model:'unlisted'}))
      assert.throws(()=>cliArguments(engine,{...pick,effort:'unknown'}))
      count++
    }
  }
  let profile='old',calls=0
  const fresh={modelId:engine==='codex'?'gpt-new-test':'claude-new-test',efforts:['high'],name:'New'}
  const picker=createModelCatalog(engine,{owner:'a',route:async()=>({profile,signed:true})},
    async account=>{calls++;return account.profile==='old'?rows:[fresh]})
  await Promise.all([picker.get(),picker.get()])
  assert.equal(calls,1)
  assert(await picker.lookup('old',rows[0].modelId))
  profile='new'
  assert(!await picker.lookup('new',rows[0].modelId))
  assert(!await picker.lookup('old',fresh.modelId))
  assert.deepEqual(await picker.lookup('new',fresh.modelId),fresh)
  assert.equal(calls,2)
}
const fixture=readFileSync(new URL('./agy-models.tsv',import.meta.url),'utf8')
const variants=publicAgyModels(fixture)
assert.equal(variants.length,23)
for(const {modelId:model} of variants){
  const effort=agyLevel(model)
  assert.equal(agentFor(model),undefined)
  const args=cliArguments('agy',{model,effort,listed:{modelId:model}})
  assert.equal(args[args.indexOf('--model')+1],model)
  assert.equal(args[args.indexOf('--settings')+1],'{"useG1Credits":false}')
  assert(!args.includes('--effort'))
  assert.equal(modelSelection('agy',model,effort,'other'),null)
  assert.equal(modelSelection('agy',model,effort==='high'?'low':'high',{modelId:model}),null)
  count++
}
assert.throws(()=>publicAgyModels('invalid\tNot a model\n'))
assert.throws(()=>publicAgyModels(fixture+fixture))
let profile='first',signed=true,calls=0,now=1000
const accounts={owner:'test',route:async()=>({signed,profile})}
const listing=createModelCatalog('agy',accounts,async sub=>{
  calls++
  if(sub.profile==='first')return variants
  if(sub.profile==='second')return publicAgyModels('gemini-example-low\tExample (Low)\n')
  if(sub.profile==='changing')profile='second'
  if(sub.profile==='broken')throw Error('unavailable')
  return variants
},()=>now)
await Promise.all([listing.get(),listing.get(),listing.get()])
assert.equal(calls,1)
assert(await listing.lookup(profile,'claude-opus-5-5-high'))
assert(!await listing.lookup(profile,'gemini-example-low'))
profile='second'
assert(!await listing.lookup(profile,'claude-opus-5-5-high'))
assert(!await listing.lookup('first','gemini-example-low'))
assert(await listing.lookup('second','gemini-example-low'))
assert.equal(calls,2)
now+=121000
await listing.get()
assert.equal(calls,3)
profile='changing'
assert.deepEqual(await listing.get(),[])
profile='broken'
assert.deepEqual(await listing.get(),[])
signed=false
assert.deepEqual(await listing.get(),[])
console.log('PASS agy listing, refresh, changed account, unavailable subscription, concurrent reads and no stale membership')
assert.equal(modelSelection('agy','gemini-4-neon-medium','high'),null)
assert.equal(modelSelection('claude',targets.codex,'low'),null)
assert.equal(modelSelection('codex',targets.codex,'persistent'),null)
assert.equal(modelSelection('codex',targets.codex),null)
console.log('PASS',count,'cloud arguments, provider ownership, defaults, invalid pairs and billing flags')
