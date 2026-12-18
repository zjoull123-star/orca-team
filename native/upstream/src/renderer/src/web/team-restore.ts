import { useAppStore } from '@/store'
import { resolveWebSessionVisibleTabId } from '@/runtime/web-session-tabs-sync/navigation/web-session-focus-intent'
import { activateAndRevealWorkspace } from '@/lib/workspace/activation/worktree-activation'
import { activateStructuredAgentSessionTab } from '@/lib/agent-session/structured-agent-session-tab-activation'

// Remember selectors, never a launch, message or command. Only resolve them in the same runtime.
export function restoreSelection() {
  const key = 'team.selection'
  const saved = JSON.parse(sessionStorage.getItem(key) || 'null')
  let waiting = !!saved
  let activated = false
  let last = ''
  const cancel = () => {
    waiting = false
  }
  window.addEventListener('pointerdown', cancel, { once: true, capture: true })
  window.addEventListener('keydown', cancel, { once: true, capture: true })
  const off = useAppStore.subscribe((state) => {
    const active = state.activeWorktreeId
    if (active && !waiting) {
      const owner = state.activeWorkspaceKey ?? active
      for (const id of new Set([owner, active])) {
        const tabId = resolveWebSessionVisibleTabId(state, id)
        const tab = state.unifiedTabsByWorktree[id]?.find((t) => t.id === tabId)
        if (!tab) continue
        const next = JSON.stringify({
          worktree: active,
          host: state.activeWorkspaceExecutionHostId,
          tab: tab.id,
          session: tab.contentType === 'agent-session' ? tab.entityId : undefined
        })
        if (next !== last) {
          sessionStorage.setItem(key, next)
          last = next
        }
        break
      }
    }
    if (!waiting) return
    const id = saved.worktree
    if (!activated && state.getKnownWorktreeById(id, saved.host)) {
      activated = true
      queueMicrotask(() => {
        if (waiting)
          activateAndRevealWorkspace(id, {
            executionHostId: saved.host,
            providesInitialSurface: true
          })
      })
      return
    }
    if (active !== id || state.activeWorkspaceExecutionHostId !== saved.host) return
    for (const owner of new Set([state.activeWorkspaceKey ?? id, id])) {
      const tab = state.unifiedTabsByWorktree[owner]?.find((t) =>
        saved.session
          ? t.contentType === 'agent-session' && t.entityId === saved.session
          : t.id === saved.tab
      )
      if (!tab) continue
      waiting = false
      queueMicrotask(() => {
        if (tab.contentType === 'agent-session')
          activateStructuredAgentSessionTab({ worktreeId: owner, tabId: tab.id })
        else useAppStore.getState().activateTab(tab.id, { worktreeId: owner, recordFocus: false })
      })
      break
    }
  })
  window.addEventListener('pagehide', off, { once: true, capture: true })
}
