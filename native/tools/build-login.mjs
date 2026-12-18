import {createRequire} from 'node:module'
import {writeFile} from 'node:fs/promises'
const root=process.env.ORCA_ROOT
const require=createRequire(root+'/package.json')
const output=await require('esbuild').build({write:false,stdin:{contents:`
 export {parseCodexDeviceAuthPrompt} from './codex-accounts/login/codex-device-auth-prompt'
 export {agyLoginLink} from './antigravity/antigravity-sign-in-url'
 export {stripAnsiEscapeSequences} from '../shared/terminal/protocol/escape/ansi-escape-sequences'`,resolveDir:root+'/src/main'},bundle:true,platform:'node',format:'esm',outfile:'edge/provider-links.mjs'})
// Preserve the relative module labels in the original R2 manifest, independent of the checkout name.
const text=output.outputFiles[0].text.replace(
  /^\/\/ \.\.\/\.\.\/native\/upstream\/src\//gm,
  '// ../v3-d02-d05-arm64.3B9Fwbu4/replayed/orca/src/'
)
await writeFile('edge/provider-links.mjs',text)
