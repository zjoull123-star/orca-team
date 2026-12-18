import {buildOrcadEntry,buildOrcadLauncher} from '../upstream/config/scripts/orcad-distribution/server-bundle/orcad-entry-build.mjs'
import {resolve} from 'node:path'
const slot=resolve(process.argv[2],'orcad')
process.chdir(new URL('../upstream/',import.meta.url).pathname)
await buildOrcadEntry(slot+'/orcad-server.js')
await buildOrcadLauncher(slot+'/orcad.js')
