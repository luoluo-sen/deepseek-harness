import { describe, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RunId } from '../src/domain/ids.ts'
import { deliverPendingDecisions } from '../src/owner-delivery.ts'
import { SupervisionBroker } from '../src/supervision.ts'

describe('owner decision delivery', () => {
  it('steers decisions immediately without consuming progress or sending terminal notifications', () => {
    const broker = new SupervisionBroker()
    const runId = RunId('run-1')
    broker.updateProgress({ runId, eventSeq: 9, toolStepCount: 3 })
    broker.requireDecision({ runId, eventSeq: 10, text: 'Approve workspace write?' })
    const steer = vi.fn()
    const inject = vi.fn()
    const followup = vi.fn()
    const owner = { steer, inject, followup } as unknown as Agent

    expect(deliverPendingDecisions(broker, owner)).toBe(1)
    expect(steer).toHaveBeenCalledOnce()
    const notice: unknown = steer.mock.calls[0]?.[0]
    expect(notice).toMatchObject({
      source: { plugin: 'antigravity-orchestrator', form: 'notice' },
    })
    expect(JSON.stringify(notice)).toContain('Approve workspace write?')
    expect(inject).not.toHaveBeenCalled()
    expect(followup).not.toHaveBeenCalled()
    expect(broker.counts()).toEqual({ progress: 1, decisions: 0 })
  })
})
