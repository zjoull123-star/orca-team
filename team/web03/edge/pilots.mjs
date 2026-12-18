export const tests=['@SLOT1@','@SLOT2@','@SLOT3@','@SLOT4@']
const choices=['claude','codex','astra','agy']
export function enginesFor(servername,hostname,map){
 if(!servername||!hostname||!map)return []
 const id=map.get(hostname)
 if(!id||servername!==id+'.team.test')return []
 if(servername===process.env.TEAM_CLI_PILOT)return choices
 const index=map.slot(hostname)-1
 const user=tests[index]
 if(!user||!map.personal(user,id))return []
 const value=process.env['TEAM_TEST_'+user.toUpperCase()]?.split(',')||[]
 return value.every(e=>choices.includes(e))?[...new Set(value)]:[]
}
