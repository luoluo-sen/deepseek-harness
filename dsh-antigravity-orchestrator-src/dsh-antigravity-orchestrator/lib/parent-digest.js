import { boundedText } from './utils.js'
import { outcomeClass } from './run-state.js'

export function buildParentDigest(runs, options = {}) {
  const maxRuns = options.maxRuns ?? 6
  const maxChars = options.maxChars ?? 4_000
  const candidates = relevantRuns(runs).slice(0, maxRuns)
  if (!candidates.length) return ''
  const lines = ['[AGY coordination snapshot - derived from RunLedger]']
  for (const run of candidates) {
    const startedMs = new Date(run.startedAt).getTime()
    const endedMs = run.endedAt ? new Date(run.endedAt).getTime() : Date.now()
    const elapsed = Number.isFinite(startedMs) ? Math.max(0, endedMs - startedMs) : 0
    const fields = [
      `${run.id.slice(0, 8)} ${outcomeClass(run)}`,
      `${Math.round(elapsed / 1000)}s`,
      `${run.toolStepCount ?? 0} tools`,
      `event#${run.eventSeq ?? 0}`,
    ]
    if (run.lastToolName) fields.push(`last=${run.lastToolName}`)
    if (run.partialOutputAvailable) fields.push('partial-output=yes')
    if (run.jobId) fields.push(`job=${run.jobId}`)
    if (run.conversationId) fields.push(`conversation=${run.conversationId}`)
    if (run.error) fields.push(`error=${boundedText(run.error, 160)}`)
    lines.push(`- ${fields.join(' | ')}`)
  }
  lines.push('Use antigravity_status(wait=true, since_event=...) only when blocked; do not duplicate active work.')
  return boundedText(lines.join('\n'), maxChars)
}

export function buildParentDigestFingerprint(runs, options = {}) {
  const bucketSize = Math.max(1, Number(options.toolStepBucket) || 10)
  return JSON.stringify(relevantRuns(runs).map(run => ({
    id: run.id,
    status: run.status,
    tools: run.supervision === 'verbose'
      ? (run.toolStepCount ?? 0)
      : Math.floor((run.toolStepCount ?? 0) / bucketSize) * bucketSize,
    lastToolName: run.lastToolName || '',
    partialOutputAvailable: Boolean(run.partialOutputAvailable),
    jobId: run.jobId || '',
    conversationId: run.conversationId || '',
    authRequired: Boolean(run.authRequired),
    quotaLimited: Boolean(run.quotaLimited),
    error: boundedText(run.error || '', 240),
  })))
}

function relevantRuns(runs) {
  return runs
    .filter(run => ['starting', 'running', 'canceling'].includes(run.status) || run.terminalObservedByParent !== true)
    .sort((left, right) => String(right.lastEventAt ?? right.startedAt).localeCompare(String(left.lastEventAt ?? left.startedAt)))
}
