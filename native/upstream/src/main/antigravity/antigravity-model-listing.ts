import type { AgentSessionModelOption } from '../../shared/agent-session/options/model-catalog/agent-session-model-option'
import {
  ANTIGRAVITY_ACP_DIALECT,
  antigravityModelChoices
} from '../acp/acp-dialects/antigravity-dialect'
import { acpModelMenuModels } from '../acp/options/acp-model-menu'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { parseAntigravityLevelModelId } from '../../shared/agent-session/options/catalog-providers/agent-session-option-catalog-antigravity'
import { teamBotModels, type TeamBotModel } from '../../shared/team-models'

/** `agy models` prints "<id>\t<name>" per model and level; the menu is the one a chat builds. */
export function parseAgyModelListing(stdout: string): AgentSessionModelOption[] {
  const availableModels = stdout.split(/\r?\n/).flatMap((line) => {
    const [modelId, name, ...extra] = line.split('\t').map((field) => field.trim())
    return modelId && name && extra.length === 0 ? [{ modelId, name }] : []
  })
  const options = antigravityModelChoices(availableModels).map(({ id, label }) => ({
    value: id,
    name: label
  }))
  return acpModelMenuModels({
    dialect: ANTIGRAVITY_ACP_DIALECT,
    modelOption: { type: 'select', id: 'model', name: 'Model', currentValue: '', options },
    effortOption: null,
    state: { availableModels, currentModelId: '' },
    currentModel: undefined
  })
}

// Project the same listing into the original desktop model catalog and the
// phone's Bot sheet. Keep the exact listed ID for every selectable level.
export function teamAgyListing(stdout: string) {
  const models: AgentSessionModelOption[] = []
  const rows: TeamBotModel[] = []
  const ids = stdout.trim().split(/\r?\n/).map(line => line.split('\t')[0]!)
  const unique = new Set(ids)
  if (!stdout.trim() || unique.size !== ids.length || ids.length > 128) return { models, rows }
  const preferred = unique.has('gemini-4-neon-high') ? 'gemini-4-neon-high' : ids[0]
  for (const model of parseAgyModelListing(stdout)) {
    const variants: Record<string, string> = {}
    const single = parseAntigravityLevelModelId(model.id)
    if (unique.has(model.id) && single) variants[single.level] = model.id
    for (const { value } of model.efforts) {
      const exact = ids.find(id => {
        const part = parseAntigravityLevelModelId(id)
        return part?.family === model.id && part.level === value
      })
      if (exact) variants[value] = exact
    }
    const efforts = Object.keys(variants)
    const defaultEffort = (variants.high ? 'high' : efforts[0]) ?? null
    const id = defaultEffort ? variants[defaultEffort]! : model.id
    if (!unique.has(id) || teamBotModels.some(m => m.id === id)) continue
    const isDefault = id === preferred || Object.values(variants).includes(preferred!)
    models.push({ ...model, isDefault, ...(defaultEffort ? { defaultEffort } : {}) })
    const row: TeamBotModel = {
      agent: 'antigravity', engine: 'agy', family: model.id, id,
      label: 'agy · ' + model.label, efforts, defaultEffort, variants
    }
    if (isDefault) rows.unshift(row)
    else rows.push(row)
  }
  return { models, rows }
}

let listing: Promise<ReturnType<typeof teamAgyListing>> | undefined
export function readTeamAgyListing() {
  if (process.env.ORCA_TEAM_WORKDIR !== '/work') return Promise.resolve({ models: [], rows: [] })
  // The company gateway owns the subscription-keyed cache. Never retain
  // an old account's list in the native process on a failed refresh.
  return listing ??= promisify(execFile)('/server/bin/agy', ['models'], {
    timeout: 25500, maxBuffer: 65536, encoding: 'utf8'
  }).then(({ stdout }) => teamAgyListing(stdout))
    .catch(() => ({ models: [], rows: [] }))
    .finally(() => { listing = undefined })
}
