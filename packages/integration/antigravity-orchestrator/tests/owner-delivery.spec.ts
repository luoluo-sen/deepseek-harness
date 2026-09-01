import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RunId } from '../src/domain/ids.ts'
import { deliverPendingDecisions } from '../src/owner-delivery.ts'
import { SupervisionBroker } from '../src/supervision.ts'
import type { RunManager } from '../src/run-manager.ts'

function fakeOwner() {
  const steer = vi.fn()
  const inject = vi.fn()
  const followup = vi.fn()
  const owner = { steer, inject, followup } as unknown as Agent
  return { owner, steer, inject, followup }
}

function fakeContext(outcome?: 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable') {
  const get = vi.fn((name: string) => name === 'approval' && outcome !== undefined ? {} : undefined)
  const request = vi.fn(async () => outcome)
  const ctx = { get, approval: { request } } as unknown as Context
  return { ctx, request }
}

const fakeManager = () => ({ cancel: vi.fn(async () => undefined) }) as unknown as RunManager

describe('owner decision delivery', () => {
  it('steers decisions immediately without approval service composed', async () => {
    const broker = new SupervisionBroker()
    const runId = RunId('run-1')
    broker.updateProgress({ runId, eventSeq: 9, toolStepCount: 3 })
    broker.requireDecision({ runId, eventSeq: 10, text: 'Approve workspace write?' })
    const { ctx } = fakeContext()
    const manager = fakeManager()
    const { owner, steer, inject, followup } = fakeOwner()

    await expect(deliverPendingDecisions(ctx, broker, manager, owner)).resolves.toEqual({ steered: 1, canceled: [] })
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

  it('keeps an allowed decision steering and never cancels the run', async () => {
    const broker = new SupervisionBroker()
    broker.requireDecision({ runId: RunId('run-2'), eventSeq: 3, text: 'Run git push?' })
    const { ctx, request } = fakeContext('allowed-once')
    const manager = fakeManager()
    const { owner, steer } = fakeOwner()

    await expect(deliverPendingDecisions(ctx, broker, manager, owner)).resolves.toEqual({ steered: 1, canceled: [] })
    expect(request).toHaveBeenCalledOnce()
    expect(steer).toHaveBeenCalledOnce()
    expect(manager.cancel).not.toHaveBeenCalled()
  })

  it('cancels the run when the owner rejects the decision', async () => {
    const broker = new SupervisionBroker()
    broker.requireDecision({ runId: RunId('run-3'), eventSeq: 4, text: 'Delete the file?' })
    const { ctx } = fakeContext('rejected')
    const manager = fakeManager()
    const { owner, steer } = fakeOwner()

    await expect(deliverPendingDecisions(ctx, broker, manager, owner)).resolves.toEqual({ steered: 0, canceled: ['run-3'] })
    expect(steer).not.toHaveBeenCalled()
    expect(manager.cancel).toHaveBeenCalledWith('run-3', expect.stringContaining('owner decision rejected'))
  })

  it('cancels the run when the approval seam fails closed as unavailable', async () => {
    const broker = new SupervisionBroker()
    broker.requireDecision({ runId: RunId('run-4'), eventSeq: 5, text: 'Anything?' })
    const { ctx } = fakeContext('unavailable')
    const manager = fakeManager()
    const { owner, steer } = fakeOwner()

    await expect(deliverPendingDecisions(ctx, broker, manager, owner)).resolves.toEqual({ steered: 0, canceled: ['run-4'] })
    expect(steer).not.toHaveBeenCalled()
    expect(manager.cancel).toHaveBeenCalledWith('run-4', expect.stringContaining('owner decision unavailable'))
    expect(broker.counts()).toEqual({ progress: 0, decisions: 0 })
  })
})
