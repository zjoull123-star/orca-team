// Offline only. The same request builders and admission rules used by the Expo workbench.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { teamAdmits } from '../upstream/src/main/runtime/rpc/server/team-admission'
import { teamBotModels, teamCloudRows, teamLaunch, teamEffort } from '../upstream/src/shared/team-models'
import { proposalCreateParams } from '../upstream/src/shared/bots/bot-proposal'
import { BotCreate, BotUpdate } from '../upstream/src/shared/rpc-contract/bots-lifecycle-params'
import { teamCall } from '../upstream/src/renderer/src/web/team-call'
import { teamAgyListing } from '../upstream/src/main/antigravity/antigravity-model-listing'

async function main() {
  const routes = JSON.parse(readFileSync('bridge/routes.json', 'utf8'))
  const catalog = JSON.parse(readFileSync('bridge/team-models.json', 'utf8')).models
  const text = readFileSync('test/agy-models.tsv','utf8')
  const agy = teamAgyListing(text)
  assert.equal(agy.rows.length,8)
  const {claude, codex} = JSON.parse(readFileSync('test/cloud-models.json','utf8'))
  const combined = [...teamBotModels, ...teamCloudRows('codex',codex), ...teamCloudRows('claude',claude), ...agy.rows]
  assert.equal(combined.length, 22)
  assert.equal(teamCloudRows('codex',claude).length,0)
  assert.equal(teamCloudRows('claude',codex).length,0)
  assert.deepEqual(agy.rows.flatMap(row => row.efforts.length ? Object.values(row.variants) : [row.id]).sort(),
    text.trim().split('\n').map(line => line.split('\t')[0]).sort())
  for (const [engine, route] of Object.entries(routes) as [string, { id: string }][])
    assert(combined.some(m => m.engine === engine && m.id === route.id))
  const fixtures = teamBotModels.flatMap(m => Object.keys(m.variants).length ? Object.values(m.variants) : [m.id])
  assert.deepEqual(fixtures.sort(), catalog.map((m: any) => m.slug).sort())
  assert.equal(new Set(fixtures).size, fixtures.length)
  const bot = { id: 'local', name: 'Demo', updatedAt: 17, agent: 'codex', permissionMode: 'ask' }
  const allow = (method: string, params: any, current = bot) =>
    teamAdmits({ id: 'test', method, params } as any, [], [current as any], combined)
  const change = (updates: object, expectedUpdatedAt = bot.updatedAt) =>
    ({ botId: bot.id, expectedUpdatedAt, updates })
  let pairs = 0
  for (const row of combined) {
    const { agent, id } = row
    const params = {
      ...proposalCreateParams({ name: '四十', purpose: '安排' }, agent, { templatePackages: false }),
      avatar: 'mascot:A1', permissionMode: 'ask', launch: { model: id }
    }
    assert.equal(BotCreate.parse(params).seed?.purpose, '安排')
    assert(allow('bots.create', params))
    assert(!allow('bots.create', { ...params, permissionMode: 'full-access' }))
    assert(allow('bots.create', { name: '四十', agent, permissionMode: 'ask' }))
    const update = change({ launch: params.launch })
    assert(BotUpdate.safeParse(update).success)
    assert(allow('bots.update', update, { ...bot, agent }))
    assert(!allow('bots.update', change(update.updates, 16), { ...bot, agent }))
    for (const level of row.efforts.length ? row.efforts : [null]) {
      const launch = teamLaunch(row, level)
      assert.equal(teamEffort(row, launch.model, launch.options?.effort), level)
      assert(allow('bots.create', BotCreate.parse({ ...params, launch })))
      assert(allow('bots.update', BotUpdate.parse(change({ launch })), { ...bot, agent }))
      if (row.family && level) {
        const desktop = { model: row.family, options: { effort: level } }
        assert(allow('bots.create', BotCreate.parse({ ...params, launch: desktop })))
        assert(!allow('bots.update', change({ launch }), { ...bot, agent: 'claude' }))
      }
      pairs++
    }
    for (const effort of ['unknown', 'high;--flag', true, 'none', 'persistent', 'xhigh']) {
      if (typeof effort === 'string' && row.efforts.includes(effort)) continue
      const launch = { model: id, options: { effort } }
      assert(!allow('bots.create', { ...params, launch }))
      assert(!allow('bots.update', change({ launch }), { ...bot, agent }))
    }
    for (const extra of [
      { seed: { purpose: '安排', automations: ['extra'] } }, { seed: { purpose: '  ' } },
      { fromTemplate: {} }, { takingOver: true }, { launch: { model: 'unknown' } },
      { launch: { model: id, options: { permissionMode: 'full-access' } } }
    ]) assert(!allow('bots.create', { ...params, ...extra }))
    if (agent === 'claude') {
      for (const permissionMode of ['full-access', undefined])
        assert(!allow('bots.create', { ...params, permissionMode }))
    }
  }
  assert(!allow('bots.update', change({ launch: { model: routes.claude.id } })))
  assert(!allow('bots.update', change({ launch: { model:'claude-fable-5-1' } }), {...bot,agent:'claude'}))
  const alternative = teamCloudRows('codex',[{modelId:'gpt-new-test',name:'New',efforts:['medium'],defaultEffort:'medium',isDefault:true}])
  const update = {id:'test', method:'bots.update', params:change({launch:{model:'gpt-new-test',options:{effort:'medium'}}})}
  assert(!allow('bots.update',update.params))
  assert(teamAdmits(update as any,[],[bot as any],alternative))
  assert(!allow('bots.update', change({ launch: null, agent: 'claude' }), { ...bot, permissionMode: 'full-access' }))
  assert(!allow('bots.update', change({ launch: null, agent: 'codex', permissionMode: 'full-access' })))
  const previous = { ...bot, permissionMode: 'full-access' }
  const saved: any[] = []
  const raw = async (method: string, params?: any) => {
    if (method === 'bots.list') return { ok: true, result: { bots: [previous] } }
    assert(allow(method, params, previous))
    saved.push(params)
    return { ok: true, result: { bot: { ...previous, ...params.updates } } }
  }
  await teamCall(raw, 'bots.list', {})
  const swap = change({ agent: 'claude', launch: null })
  globalThis.confirm = () => false
  assert(!(await teamCall(raw, 'bots.update', swap)).ok)
  assert.equal(saved.length, 0)
  globalThis.confirm = () => true
  assert((await teamCall(raw, 'bots.update', swap)).ok)
  assert.deepEqual(saved.map((s) => s.updates.permissionMode), ['ask'])
  // The desktop publishes the new agent immediately, before the host finishes
  // switching Home. Two successive picks must not share a stale version.
  const move = {botId:bot.id,updates:{agent:'codex',launch:null}}
  const level = {botId:bot.id,updates:{launch:{model:routes.qwen.id,options:{effort:'high'}}}}
  for (const outcome of ['accepted','refused','other-device']) {
    let current: any = {...bot,agent:'antigravity'}
    const gate = Promise.withResolvers<void>()
    const versions:number[]=[]
    const transport = async (method:string, params?:any) => {
      if(method==='bots.list')return {ok:true,result:{bots:[current]}}
      assert.equal(method,'bots.update')
      versions.push(params.expectedUpdatedAt)
      if(versions.length===1)await gate.promise
      if(outcome==='refused'||params.expectedUpdatedAt!==current.updatedAt)return {ok:false}
      current={...current,...params.updates,updatedAt:current.updatedAt+1}
      const result={ok:true,result:{bot:current}}
      if(outcome==='other-device')current={...current,updatedAt:current.updatedAt+1}
      return result
    }
    await teamCall(transport,'bots.list',{})
    const first=teamCall(transport,'bots.update',move)
    const second=teamCall(transport,'bots.update',level)
    gate.resolve()
    const results=await Promise.all([first,second])
    assert.deepEqual(versions,outcome==='refused'?[17]:[17,18])
    assert.equal(results[1].ok,outcome==='accepted')
    if(outcome==='accepted')assert.deepEqual(current.launch,level.updates.launch)
    else assert(!current.launch)
  }
  console.log('PASS consecutive agent and effort edits, failed switch and cross-device conflict')
  console.log('PASS', combined.length, 'models,', pairs, 'launch combinations, purpose, invalid options, stale updates and Claude confirmation')
}
main().catch((e) => { console.error(e); process.exitCode = 1 })
