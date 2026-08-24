/**
 * Immediate owner delivery for AGY decisions. Jobs owns all terminal notices.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/owner-delivery
 */

import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SupervisionBroker } from './supervision.ts'

/**
 * Steer every pending decision into the current owner step. Progress remains
 * coalesced for pre-step digest injection; no completion enters this path.
 */
export function deliverPendingDecisions(broker: SupervisionBroker, owner: Agent): number {
  const decisions = broker.takeDecisions()
  for (const decision of decisions) {
    owner.steer(createUserMessage({
      content: [{
        type: 'text',
        text: `Antigravity run ${decision.runId} requires a decision: ${decision.text}`,
      }],
      source: {
        kind: 'plugin',
        plugin: 'antigravity-orchestrator',
        form: 'notice',
        summary: 'decision required',
      },
    }))
  }
  return decisions.length
}
