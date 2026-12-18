// subscriptionEnv: the host-default agy account always uses agy's file store,
// the store the provider proxy reads; other engines keep the plain host HOME.
import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync,readFileSync} from 'node:fs'
import {subscriptionEnv} from '../src/selection.mjs'

const profile='a'.repeat(64)
test('host-default agy pins file token storage',t=>{
 // The host-default home is fixed in source; exercise it only where it exists.
 if(!existsSync('/home/orca'))return t.skip('no /home/orca on this machine')
 assert.deepEqual(subscriptionEnv('agy',{home:'/home/orca',hostDefault:true,profile,signed:true}),
  {HOME:'/home/orca',AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1'})
 assert.deepEqual(subscriptionEnv('claude',{home:'/home/orca',hostDefault:true,profile,signed:true}),{HOME:'/home/orca'})
})
test('source keeps the agy file-store pin on the host-default branch',()=>{
 const src=readFileSync(new URL('../src/selection.mjs',import.meta.url),'utf8')
 const branch=src.slice(src.indexOf('if(hostDefault){'),src.indexOf('const directory='))
 assert.match(branch,/engine==='agy'\?\{HOME:home,AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1'\}:\{HOME:home\}/)
})
