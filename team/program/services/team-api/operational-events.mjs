import { ChatFault, isExecutionId } from '../../packages/orca-adapter/public-chat.mjs'

const pairingReasons = new Set([
  'native_call', 'offer_validation', 'offer_recording', 'interrupted',
])
const executionReasons = new Set([
  'runtime_identity', 'cli_refused', 'chat_unavailable', 'history_unverified',
  'receipt_unverified', 'wrong_request', 'completion_unverified', 'reply_unverified', 'reply_too_large',
  'execution_interrupted', 'authorization_changed', 'input_unavailable', 'cleanup_unverified',
])

export function executionFailureReason(error) {
  return error instanceof ChatFault && executionReasons.has(error.message) ? error.message : 'execution_interrupted'
}

export function reportPairingFailure(generation, reason) {
  if (!isExecutionId(generation)) return
  console.warn(JSON.stringify({ event: 'workbench_pair_failed', status: 'failed', generation,
    reason: pairingReasons.has(reason) ? reason : 'interrupted' }))
}

export function reportPublicExecutionFailure(run, reason, cleaned) {
  if (!isExecutionId(run) || reason === 'authorization_changed' || (!reason && cleaned)) return
  const code = reason ?? 'cleanup_unverified'
  console.warn(JSON.stringify({ event: 'public_ai_execution_failed', status: 'failed', run,
    reason: executionReasons.has(code) ? code : 'execution_interrupted',
    cleanup: cleaned === true ? 'verified' : 'unverified' }))
}
