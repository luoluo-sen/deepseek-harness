export const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'canceled', 'orphaned'])

const ALLOWED_TRANSITIONS = new Map([
  ['starting', new Set(['running', 'failed', 'canceled', 'orphaned'])],
  ['running', new Set(['canceling', 'completed', 'failed', 'canceled', 'orphaned'])],
  ['canceling', new Set(['canceled', 'failed', 'orphaned'])],
])

export function isTerminalRunStatus(status) {
  return TERMINAL_RUN_STATUSES.has(status)
}

export function reduceRunState(state, nextStatus, options = {}) {
  const currentStatus = state.status
  if (isTerminalRunStatus(currentStatus)) {
    return {
      changed: false,
      state,
      ignoredStatus: nextStatus,
      reason: 'terminal-first-wins',
    }
  }
  if (currentStatus === nextStatus) {
    return { changed: false, state, reason: 'same-state' }
  }
  if (!ALLOWED_TRANSITIONS.get(currentStatus)?.has(nextStatus)) {
    throw new Error(`invalid Antigravity run transition: ${currentStatus} -> ${nextStatus}`)
  }
  const terminal = isTerminalRunStatus(nextStatus)
  const next = Object.freeze({
    ...state,
    status: nextStatus,
    statusDetail: options.detail,
    ...(terminal ? {
      terminalSource: String(options.source || 'unknown'),
      terminalAt: options.time,
    } : {}),
  })
  return { changed: true, state: next }
}

export function outcomeClass(run) {
  if (run.status === 'failed' && hasUsableOutput(run)) return 'failed-with-output'
  return run.status
}

export function hasUsableOutput(run) {
  return Boolean(
    String(run.response ?? run.responsePreview ?? '').trim()
    || run.resultEnvelope?.structured_output
    || (Array.isArray(run.artifacts) && run.artifacts.length > 0),
  )
}

