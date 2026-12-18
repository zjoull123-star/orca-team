import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { computeOrcadFullVersion } from '../upstream/config/scripts/orcad-distribution/server-bundle/orcad-artifact-version.mjs'
import { readOrcadMobileWebAssetFilenames } from '../upstream/config/scripts/orcad-distribution/server-bundle/orcad-mobile-web-bundle.mjs'
import { orcadArtifactFilenames } from '../upstream/src/shared/remote-runtime/orcad-distribution/orcad-artifacts.ts'

const target = 'linux-arm64-glibc'
const appVersion = '1.4.310'
const artifactField = /^orcad (0\.1\.0\+[a-f0-9]{12})$/m
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const regular = (root, relative) => {
  const path = join(root, relative)
  assert(lstatSync(path).isFile(), 'regular-file-required')
  return readFileSync(path)
}

function inspect(root) {
  const slot = join(root, 'orcad')
  const marker = regular(slot, '.version').toString()
  const inventory = regular(root, 'VERSION').toString()
  const files = orcadArtifactFilenames(target, readOrcadMobileWebAssetFilenames(slot))
  assert.equal(files.length, 316)
  assert.equal(new Set(files).size, files.length)
  assert.match(marker, /^0\.1\.0\+[a-f0-9]{12}\n$/)
  assert.match(inventory, new RegExp(`^orca ${appVersion.replaceAll('.', '\\.')}\n`))
  assert.equal(inventory.match(/^orcad /gm)?.length, 1)
  assert(inventory.includes(`\ntarget ${target}\n`))
  const artifactVersion = computeOrcadFullVersion(slot, { target, agentBrowserFilename: null, standalone: false })
  const digest = createHash('sha256')
  for (const name of files) digest.update(regular(slot, name))
  const fullHash = digest.digest('hex')
  assert(artifactVersion.endsWith(fullHash.slice(0, 12)))
  const launcher = regular(slot, 'orcad.js').toString()
  const [gate] = launcher.matchAll(/\.digest\("hex"\)!=="([a-f0-9]{64})"\)throw new Error\("The Orca server does not match its launcher"\)/g)
  const runtimeNode = regular(slot, '.runtime-node').toString().trim()
  assert.match(runtimeNode, /^[a-f0-9]{64}$/)
  assert.equal(sha(regular(root, `runtimes/node-${runtimeNode}/bin/node`)), runtimeNode, 'bundled-serve-node-mismatch')
  const selector = regular(root, 'out/main/orcad/orcad-local-serve-selection-entry.js').toString()
  assert(selector.includes('orcad-server.js') && selector.includes('.version') && selector.includes('process.execPath'))
  assert.equal(sha(regular(slot, 'orcad-server.js')), gate?.[1], 'launcher-server-mismatch')
  return { artifactVersion, fullHash, appVersion, files:files.length, runtimeNode, launcherMatched:true,
    selectorChecked:true, installedMarkerMatched:marker===`${artifactVersion}\n`,
    distributionMarkerMatched:inventory.match(artifactField)?.[1]===artifactVersion }
}

const [mode, root] = process.argv.slice(2)
assert(['check','rewrite','reject-stale'].includes(mode))
let result = inspect(root)
if (mode==='rewrite') {
  writeFileSync(join(root,'orcad/.version'),`${result.artifactVersion}\n`)
  const inventory = join(root,'VERSION')
  writeFileSync(inventory, readFileSync(inventory,'utf8').replace(artifactField,`orcad ${result.artifactVersion}`))
  result=inspect(root)
}
if (mode === 'reject-stale') assert(!result.installedMarkerMatched && !result.distributionMarkerMatched)
else assert(result.installedMarkerMatched && result.distributionMarkerMatched, 'artifact-version-markers-mismatch')
console.log(JSON.stringify(result))
