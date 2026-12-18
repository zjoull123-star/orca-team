// Run from the personal service directory between pg.sh ready and refresh.mjs.
// A service restart during a clean idle stop still needs the original live
// preflight. Running instances go straight to that check, with no extra wake.
import {execFileSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'
import {strict as assert} from 'node:assert'
import {createPersonalWake} from './personal-wake.mjs'

const read = path => readFileSync(path, 'utf8').trim()
const status = execFileSync('/usr/bin/python3', ['-IB', 'checks/cid.py', '--status'],
  {encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore']}).trim()
assert.ok(status === 'running' || status === 'exited')
if (status === 'exited') {
  const {generation} = JSON.parse(read('conf/directory-binding.json'))
  assert.match(generation, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/)
  const binding = JSON.parse(read(resolve('state/native/registry', generation, 'binding')))
  assert.ok(binding.org === read('conf/org') && binding.actor === read('conf/actor') && binding.generation === generation)
  const {localPersonalRuntime} = await import(resolve('release/program/services/runtime-manager/personal-local.mjs'))
  const wake = createPersonalWake({
    adapter: localPersonalRuntime({controlSocket: resolve('state/native/control/controller.sock'), links: resolve('state/native/links')}),
    postgres: await import(resolve('release/program/services/team-api/postgres/pool.mjs')),
    connection: {database: 'r2', dbPort: 55428, socketDirectory: resolve('db')},
    binding, version: read('support/server/orcad/.version'),
    report: (phase, ms) => console.info('personal prestart', phase, ms)
  })
  await wake.ready()
}
