/**
 * Immediate owner delivery for AGY decisions. Jobs owns all terminal notices.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/owner-delivery
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { SupervisionBroker } from './supervision.ts'
import type { RunManager } from './run-manager.ts'

export interface DecisionDelivery {
  /** Decisions steered into the owner conversation. */
  readonly steered: number
  /** Runs whose decision the owner rejected; each is now canceling. */
  readonly canceled: readonly string[]
}

/**
 * Settle every pending decision through the DSH approval seam, then steer the
 * survivors into the current owner step. AGY's stream-json input defines no
 * answer event, so an approval cannot resume the waiting turn — it decides the
 * run's fate instead: `allowed-once` keeps the run alive and steers the
 * question to the owner; every other outcome (`rejected`, `cancelled`, or the
 * fail-closed `unavailable`) cancels the run, because with nobody to approve
 * it the requested action must not proceed. Progress remains coalesced for
 * pre-step digest injection; no completion enters this path.
 */
export async function deliverPendingDecisions(
  ctx: Context,
  broker: SupervisionBroker,
  manager: RunManager,
  owner: Agent,
): Promise<DecisionDelivery> {
  const decisions = broker.takeDecisions()
  const canceled: string[] = []
  if (decisions.length === 0 || ctx.get('approval') === undefined) {
    for (const decision of decisions) steer(owner, decision.runId, decision.text)
    return { steered: decisions.length, canceled }
  }
  let steered = 0
  for (const decision of decisions) {
    const outcome = await ctx.approval.request({
      agent: owner,
      toolName: 'antigravity_run',
      reason: `Antigravity run ${decision.runId} requires a decision: ${decision.text}`,
    })
    if (outcome === 'allowed-once') {
      steer(owner, decision.runId, decision.text)
      steered += 1
      continue
    }
    canceled.push(decision.runId)
    void manager.cancel(decision.runId, `owner decision ${outcome} on AGY permission request`).catch(() => undefined)
  }
  return { steered, canceled }
}

function steer(owner: Agent, runId: string, text: string): void {
  owner.steer(createUserMessage({
    content: [{
      type: 'text',
      text: `Antigravity run ${runId} requires a decision: ${text}`,
    }],
    source: {
      kind: 'plugin',
      plugin: 'antigravity-orchestrator',
      form: 'notice',
      summary: 'decision required',
    },
  }))
}
