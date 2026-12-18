import {resolve,join} from 'node:path'
import {lstatSync,realpathSync,mkdirSync} from 'node:fs'
import {strict as assert} from 'node:assert'
import {installOrcadHostAdapters,prepareOrcadSecretStore,runOrcadQuitHandlers} from '../upstream/src/main/orcad/host-runtime/orcad-host-adapters'
import {resolveUserDataPath} from '../upstream/src/main/orcad/host-runtime/orcad-app-paths'
import {createOrcadProfileStateStartup} from '../upstream/src/main/orcad/profile-state/orcad-profile-state-startup'
import {createProviderAccountServices} from '../upstream/src/main/providers/accounts/provider-account-services'
import {RuntimeAccountController} from '../upstream/src/main/runtime/agent-session/environment/runtime-account-controller'

export async function open(){
  process.umask(0o077)
  const home=process.env.HOME!
  assert(home===resolve(home) && realpathSync(home)===home && process.cwd()===home)
  assert(lstatSync(home).uid===process.getuid!() && !(lstatSync(home).mode&0o077))
  assert(resolveUserDataPath()===join(home,'.orca') && !process.env.CODEX_HOME && !process.env.CLAUDE_CONFIG_DIR)
  for(const dir of ['.orca','.config','tmp','.sealed']){
    const file=join(home,dir)
    mkdirSync(file,{mode:0o700,recursive:true})
    const st=lstatSync(file)
    assert(st.isDirectory()&&st.uid===process.getuid!()&&!(st.mode&0o077))
  }
  installOrcadHostAdapters()
  await prepareOrcadSecretStore(join(home,'.sealed'),resolveUserDataPath())
  const {store}=await createOrcadProfileStateStartup(resolveUserDataPath())
  const svc=createProviderAccountServices(store,{setClaudeStatusLineListener:()=>{}})
  const runtime=new RuntimeAccountController()
  runtime.setServices(svc)
  const close=async()=>{
    svc.rateLimits.stop()
    runOrcadQuitHandlers()
    await store.freezeWritesAsync()
  }
  return {home,svc,runtime,store,close}
}
