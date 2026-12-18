import {ownerClaims,publicKeys,discover,signed} from '../access.mjs'
import {createHash} from 'node:crypto'
import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
const digest=s=>createHash('sha256').update(s).digest('hex')
const keys=await publicKeys()
assert.equal(await discover(keys),readFileSync('conf/gbos-aud','utf8').trim())
assert.throws(()=>signed(undefined,keys))
const now=Math.floor(Date.now()/1000)
const owner='owner@example.invalid'
const sample={iss:'https://team-access.example.invalid',aud:['example'],type:'app',iat:now-5,exp:now+600,email:owner,sub:'local-example'}
const validate=change=>ownerClaims({...sample,...change},'example',digest(owner))
assert.equal(validate({}).until,sample.exp*1000)
for(const invalid of [{email:'other@example.invalid'},{exp:now-1},{aud:['wrong']},{iss:'https://example.invalid'},{type:'org'},{sub:''},{nbf:now+300}])assert.throws(()=>validate(invalid))
console.log('Application metadata and key signature confirmed, owner rule and seven denial conditions checked with synthetic data')
