import {build} from '../upstream/node_modules/esbuild/lib/main.js'
await build({entryPoints:['accounts/subscription.ts'],bundle:true,platform:'node',format:'cjs',
 target:'node24',outfile:'../src/subscription-native.cjs',minify:false,legalComments:'eof'})
await build({entryPoints:['../src/accounts-ui.mjs'],bundle:true,platform:'browser',format:'esm',
 target:'es2022',outfile:'../src/accounts-client.mjs',minify:false,legalComments:'eof'})
