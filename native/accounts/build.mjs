import {build} from '../upstream/node_modules/esbuild/lib/main.js'
import {ORCAD_COMMONJS_MODULE_OPTIONS as spec,ORCAD_BUNDLE_PLUGINS,ORCAD_EXTERNAL_MODULES,ORCAD_SERVER_BUILD_TARGET} from '../upstream/config/scripts/orcad-distribution/server-bundle/orcad-entry-build.mjs'
import {resolve} from 'node:path'
const name=process.argv[2] || 'service'
if(!['service','smoke'].includes(name))throw Error('target')
await build({...spec,entryPoints:[resolve('accounts/'+name+'.ts')],bundle:true,
  platform:'node',target:ORCAD_SERVER_BUILD_TARGET,format:'cjs',outfile:resolve('account-runtime/'+name+'.cjs'),
  external:ORCAD_EXTERNAL_MODULES,plugins:ORCAD_BUNDLE_PLUGINS,minify:false,legalComments:'eof',
  define:{...spec.define,'process.env.NODE_ENV':'"production"'},logLevel:'error'})
