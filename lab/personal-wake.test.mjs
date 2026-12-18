import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {randomUUID} from 'node:crypto'
import {createPersonalWake, personalOpen} from '../src/personal-wake.mjs'

const generation = randomUUID()
const binding = {org: randomUUID(), actor: randomUUID(), generation, space: randomUUID(),
  host: 'w-' + generation + '.team.test:8443'}
const version = 'test-version'
const portal = 'portal.example.invalid'

function scenario({sleeping = true, proof = true, publish = true, other = false, fence = true} = {}) {
  const trace = []
  const initial = randomUUID()
  const row = {...binding, container:'a'.repeat(64), runtime: initial, repo_commit: null}
  const fresh = {...row, runtime: randomUUID()}
  let live = sleeping ? null : row
  const adapter = {
    versionFor: () => version,
    async observe() {
      trace.push('observe')
      if (!live) throw Error('offline')
      return {...live}
    },
    async manager(action) {
      trace.push(action)
      if (action === 'idle-status') return {idle:proof}
      if (action === 'idle-wake') {
        live = fresh
        return other ? {...fresh, container:'b'.repeat(64)} : fresh
      }
      assert.equal(action, 'idle-release')
      assert.equal(row.runtime, fresh.runtime)
      return {released:true}
    }
  }
  const postgres = {
    openWorkbenchWorkerPool: async () => ({end: async () => trace.push('end')}),
    requestTransaction: async (_, write, run) => run({
      async query(sql, args) {
        if (sql.includes('FROM team.runtimes')) {
          assert.ok(!write)
          assert.deepEqual(args, [generation])
          return {rows:[{...row}]}
        }
        if (sql.includes('has_function_privilege')) return {rows:[{dedicated:true}]}
        assert.ok(write && sql.includes('team.workbench_idle_transition'))
        assert.deepEqual(args.slice(0,8), [binding.org,generation,binding.host,binding.actor,binding.space,null,row.container,initial])
        const next = args[8]
        trace.push(next ? 'publish' : 'fence')
        if (next && publish) row.runtime = next
        return {rows:[{changed:next ? publish : fence}]}
      }
    })
  }
  return {wake:createPersonalWake({adapter, postgres, binding, version, connection:{}}), trace}
}

function request(wake) {
  const until = Date.now() + 60_000
  const state = {role:'portal', actor:binding.actor, peer:'local', until}
  const ctx = {member:{actor:binding.actor}, state, peer:state.peer, until}
  const headers = {host:portal, origin:'https://' + portal, 'content-type':'application/x-www-form-urlencoded','content-length':'0'}
  const req = {method:'POST',url:'/open',headers,headersDistinct:{origin:[headers.origin],'content-type':[headers['content-type']]}}
  return {req, res:{}, portal, ctx, owner:binding.actor, current:()=>true, wake,
    forward:()=>200, denied:()=>403, retry:()=>503}
}

test('two portal opens share one cold wake, warm entry leaves grants alone', async () => {
  const {wake, trace} = scenario()
  const users = [request(wake),request(wake)]
  const opened = users.map((r,i) => personalOpen({...r,forward:()=>trace.push('ticket-'+i)}))
  await Promise.all(opened)
  assert.deepEqual(trace,['observe','idle-status','fence','idle-wake','publish','idle-release','observe','end','ticket-0','ticket-1'])
  trace.length = 0
  assert.equal(await personalOpen(request(wake)),200)
  assert.deepEqual(trace,['observe','end'])
})

test('no wake without clean proof or a valid transition, no ticket on failed publication', async () => {
  for (const options of [{proof:false},{fence:false},{other:true},{publish:false}]) {
    const {wake, trace} = scenario(options)
    assert.equal(await personalOpen(request(wake)),503)
    if (options.proof === false || options.fence === false) assert.ok(!trace.includes('idle-wake'))
    if (options.other) assert.ok(!trace.includes('publish'))
    assert.ok(!trace.includes('idle-release'))
    assert.equal(trace.at(-1),'end')
  }
})

test('member, foreign origin, invalid form and non-personal request do not start the workbench', async () => {
  const {wake,trace}=scenario()
  for (const change of [r=>r.ctx.member.actor=randomUUID(),r=>r.req.headers.origin='https://other.invalid',
    r=>r.req.headers['content-length']='1',r=>r.req.url='/team',r=>r.ctx.state.role='project',r=>r.ctx.state.until=0]) {
    const r=request(wake)
    change(r)
    assert.equal(await personalOpen(r),403)
  }
  assert.deepEqual(trace,[])
})

test('logout or disconnect during shared startup suppresses only that browser', async () => {
  const {wake}=scenario()
  const logout=request(wake), closed=request(wake)
  const opens=[logout, closed, request(wake)].map(personalOpen)
  logout.ctx.state.until=0
  closed.res.destroyed=true
  assert.deepEqual(await Promise.all(opens),[403,undefined,200])
})
