// Input comes from accountDirectory.route over the private process pipe.
// Provider processes receive one home and only their own launch override.
import {realpathSync,lstatSync} from 'node:fs'
import {join,sep,dirname} from 'node:path'
import {strict as assert} from 'node:assert'
export function subscriptionEnv(engine,subscription){
 const {home,config,hostDefault,profile,signed}=subscription
 assert(signed===true&&/^[0-9a-f]{64}$/.test(profile)&&realpathSync(home)===home)
 if(hostDefault){
    assert(home==='/home/orca'&&!config)
    // agy picks its token store from the session: file under SSH, the desktop
    // keyring otherwise. Host refreshes run from systemd, so without this a
    // refresh lands in the keyring and the provider proxy, which reads agy's
    // file store, loses the account. Pin agy's own file store, as for profiles.
    return engine==='agy'?{HOME:home,AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1'}:{HOME:home}
 }
 const directory=join(import.meta.dirname,'../state/profiles')
 const st=lstatSync(home)
 assert(dirname(home)===directory&&/^[a-f0-9]{64}$/.test(home.slice(directory.length+1))&&
   st.isDirectory()&&st.uid===process.getuid()&&!(st.mode&0o077))
 const env={HOME:home,XDG_CONFIG_HOME:join(home,'.config'),XDG_CACHE_HOME:join(home,'.cache'),
   XDG_DATA_HOME:join(home,'.local/share'),TMPDIR:join(home,'tmp')}
 if(engine==='agy'){
    assert(!config)
    return {...env,AGY_CLI_FORCE_FILE_TOKEN_STORAGE:'1'}
 }
 assert(['codex','claude'].includes(engine)&&config?.startsWith(home+sep)&&realpathSync(config)===config)
 return {...env,[engine==='codex'?'CODEX_HOME':'CLAUDE_CONFIG_DIR']:config}
}
