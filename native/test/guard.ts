// Focused state tests. Real policy and host registry, synthetic record and adapter.
import assert from 'node:assert/strict'
import {setStructuredAgentSessionHost} from '../upstream/src/main/native-chat/agent-session-wire/host/structured-agent-session-registry'
import {bindTeamRoster,teamExecutionAllowed,assertTeamClaude} from '../upstream/src/main/bots/team-execution'
process.env.ORCA_TEAM_WORKDIR='/work'
const b={id:'first',name:'Beacon',folderWorkspaceId:'home',chatSessionId:'session',agent:'claude',permissionMode:'ask'}
const roster=[b] as any
const state={provider:'claude',location:{workspaceId:'folder:home'},permissionMode:'ask'}
let live='ask'
setStructuredAgentSessionHost({deps:{
 store:{getRecord:()=>state,getConversation:()=>({location:state.location})},
 adapter:{runningPermissionMode:()=>live}
}} as any)
bindTeamRoster(()=>roster)
const send=(id='session')=>teamExecutionAllowed('agentSession.send',{envelope:{sessionId:id}},roster)
const dispatch=()=>assertTeamClaude('session','ask')
const open=()=>teamExecutionAllowed('bots.chats.open',{botId:b.id,chatId:'chat:older'},roster)
assert(send() && send('older') && open())
dispatch()
state.permissionMode='full-access'
assert(!send() && !send('older') && !open())
assert.throws(dispatch)
state.permissionMode='ask'
live='full-access'
assert(!send() && !send('older') && !open())
assert.throws(dispatch)
live='ask'
assert(send())
b.permissionMode='full-access' // changed since admission
assert.throws(dispatch)
b.permissionMode='ask'
assert.throws(()=>assertTeamClaude('session',undefined))
state.provider='codex'
assert(!send())
assert.throws(dispatch)
state.provider='claude'
roster.push({...b,id:'other',folderWorkspaceId:'other-home',chatSessionId:'other'})
state.location.workspaceId='folder:other-home'
assert(!send())
assert.throws(dispatch)
state.location.workspaceId='folder:home'
dispatch()
assert(send())
console.log('PASS policy only: old session, live disagreement, concurrent change, unknown launch mode, provider switch and owner mismatch')
