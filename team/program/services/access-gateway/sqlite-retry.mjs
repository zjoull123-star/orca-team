import { setTimeout } from 'node:timers/promises'
import { isSqliteBusy } from '../team-api/accounts.mjs'

const budgetMs = 5500
const intervalMs = 40

export const sqliteRetryDeadline = () => performance.now() + budgetMs

// Operations must be synchronous and safe to repeat after a rolled-back attempt.
export async function retrySqlite(operation, { signal, onBusy, deadline = sqliteRetryDeadline() } = {}) {
  let waiting = false
  for (;;) {
    signal?.throwIfAborted()
    try {
      return operation()
    } catch (error) {
      if (!isSqliteBusy(error)) throw error
      const remaining = deadline - performance.now()
      if (remaining <= 0) throw error
      if (!waiting) onBusy?.()
      waiting = true
      await setTimeout(Math.min(remaining, intervalMs), undefined, { signal })
      if (performance.now() >= deadline) throw error
    }
  }
}
