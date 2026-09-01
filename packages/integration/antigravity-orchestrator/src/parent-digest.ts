/**
 * Owner-scoped pre-step digest derived from durable Run projections.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/parent-digest
 */

import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { isTerminalRunStatus } from './domain/reducer.ts'
import type { AntigravityDomainStore } from './domain/store.ts'
import type { RunManager } from './run-manager.ts'
import type { SupervisionBroker } from './supervision.ts'
import { deliverPendingDecisions } from './owner-delivery.ts'
import type { RunId } from './types.ts'

/** One bounded digest and the durable records acknowledged after injection. */
export interface ParentDigest {
  readonly text: string
  readonly fingerprint: string
  readonly terminalRunIds: readonly RunId[]
  readonly progressAcks: readonly { runId: RunId; eventSeq: number }[]
}

/**
 * Build from active Runs and terminal Runs not yet observed by this owner.
 * Fingerprinting excludes eventSeq and timestamps so diagnostic-only writes
 * cannot repeat identical model context.
 */
export function buildParentDigest(
  store: AntigravityDomainStore,
  ownerSessionId: SessionId,
  maxChars = 4_000,
): ParentDigest | undefined {
  if (!Number.isSafeInteger(maxChars) || maxChars < 500) throw new TypeError('parent digest maxChars must be at least 500')
  const runs = store.listRunsForOwner(ownerSessionId)
    .filter(run => !isTerminalRunStatus(run.status) || !run.terminalObservedByParent)
    .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
  if (runs.length === 0) return undefined

  const semantics = runs.map(run => ({
    id: run.id,
    status: run.status,
    outcomeClass: run.outcomeClass,
    jobId: run.jobId ?? '',
    toolStepCount: run.toolStepCount,
    subagentCount: run.subagentCount,
    usageTokens: run.usageTokens?.totalTokens ?? 0,
    lastToolName: run.lastToolName ?? '',
    responsePreview: run.responsePreview ?? '',
    errorSummary: run.errorSummary ?? '',
    partialOutputAvailable: run.partialOutputAvailable,
    artifactIds: run.artifactIds,
  }))
  const fingerprint = createHash('sha256').update(JSON.stringify(semantics), 'utf8').digest('hex')
  const lines = ['Antigravity owned run snapshot:']
  for (const run of runs) {
    const parts = [
      `- ${run.id}: ${run.status} (${run.outcomeClass})`,
      `tools=${run.toolStepCount}`,
      `subagents=${run.subagentCount}`,
      run.usageTokens === undefined ? '' : `tokens=${run.usageTokens.totalTokens}`,
      run.lastToolName === undefined ? '' : `latest=${run.lastToolName}`,
      run.partialOutputAvailable ? 'partial-output=yes' : '',
      run.errorSummary === undefined ? '' : `error=${bounded(run.errorSummary, 320)}`,
      run.artifactIds.length === 0 ? '' : `artifacts=${run.artifactIds.slice(0, 8).join(',')}`,
    ].filter(Boolean)
    lines.push(parts.join('; '))
  }
  const text = bounded(lines.join('\n'), maxChars)
  return {
    text,
    fingerprint,
    terminalRunIds: runs.filter(run => isTerminalRunStatus(run.status)).map(run => run.id),
    progressAcks: runs.map(run => ({ runId: run.id, eventSeq: run.eventSeq })),
  }
}

/**
 * Install one pre-step waterfall listener. The disposer is effect-scoped by
 * the caller; successful injection acknowledges progress and terminal Runs.
 */
export function installParentDigest(
  ctx: Context,
  store: AntigravityDomainStore,
  manager: RunManager,
  supervision: SupervisionBroker,
  maxChars = 4_000,
): () => void {
  const fingerprints = new WeakMap<Agent, string>()
  return ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || payload.signal.aborted) return decision
    await deliverPendingDecisions(ctx, supervision, manager, payload.agent)
    const digest = buildParentDigest(store, payload.agent.session.id, maxChars)
    if (digest === undefined || fingerprints.get(payload.agent) === digest.fingerprint) return decision
    fingerprints.set(payload.agent, digest.fingerprint)
    await manager.markTerminalObserved(payload.agent.session.id, digest.terminalRunIds)
    supervision.dropDecisionsForRuns(new Set(digest.terminalRunIds))
    for (const ack of digest.progressAcks) supervision.acknowledgeProgress(ack.runId, ack.eventSeq)
    return {
      kind: 'enter',
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text: digest.text }],
          source: {
            kind: 'plugin',
            plugin: 'antigravity-orchestrator',
            form: 'snapshot',
            sections: [{ name: 'antigravity-runs', text: digest.text }],
          },
        }),
      ],
    }
  }, { prepend: true })
}

function bounded(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars)
}
