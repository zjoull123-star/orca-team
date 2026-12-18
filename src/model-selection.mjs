// Cloud rows are projected by the host's probe. The JSON only contains the
// project defaults and local Qwen. Client requests cannot supply a listing.
import catalog from './bot-models.json' with {type:'json'}
import {validAgyId,agyLevel} from './agy-discovery.mjs'

export const targets=Object.freeze(Object.fromEntries(
  ['claude','codex','agy'].map(engine=>[engine,catalog[engine][0].id])
))
export function validModelId(engine,id){
  if(engine==='agy')return validAgyId(id)
  if(typeof id!=='string'||!/^[a-z0-9][a-z0-9._-]{1,117}(?:\[\d+[km]\])?$/.test(id))return false
  return engine==='claude'?id.startsWith('claude-'):engine==='codex'&&/^(?:gpt-|codex-|o[0-9])/.test(id)
}
export function modelSelection(engine, model, effort, listed) {
  if(!Object.hasOwn(targets,engine))return null
  // Existing project-panel calls without a selection use the same defaults.
  if(model===undefined && effort===undefined){
    const first=catalog[engine][0]
    return {model:first.id,effort:engine==='agy'?'high':first.efforts[0]??null}
  }
  if(typeof model!=='string'||!(effort===null||typeof effort==='string'))return null
  if(!validModelId(engine,model)||model!==(listed===undefined?targets[engine]:listed?.modelId))return null
  if(engine==='agy')return effort===agyLevel(model)?{model,effort}:null
  const levels=listed===undefined?catalog[engine][0].efforts:listed.efforts
  if(!Array.isArray(levels)||(levels.length ? !levels.includes(effort) : effort!==null))return null
  if(effort!==null&&!/^[a-z][a-z0-9_-]{0,25}$/.test(effort))return null
  return {model,effort}
}
export function requireSelection(engine, model, effort, listed) {
  const selected=modelSelection(engine,model,effort,listed)
  if(!selected)throw Error('Unsupported model or effort')
  return selected
}
