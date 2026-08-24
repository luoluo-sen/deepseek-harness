import { describe, expect, it } from 'vitest'
import { RunId } from '../src/domain/ids.ts'
import { SupervisionBroker } from '../src/supervision.ts'

describe('SupervisionBroker', () => {
  it('contains no wake_parent or terminal delivery operation', () => {
    const broker = new SupervisionBroker()
    expect(broker).not.toHaveProperty('wakeParent')
    expect(broker).not.toHaveProperty('deliverTerminal')
    expect(broker).not.toHaveProperty('notifyTerminal')
  })

  it('coalesces arbitrary progress to one replaceable snapshot per Run', () => {
    const broker = new SupervisionBroker()
    const runId = RunId('run-1')
    for (let eventSeq = 1; eventSeq <= 100; eventSeq += 1) {
      broker.updateProgress({
        runId,
        eventSeq,
        toolStepCount: eventSeq,
        lastToolName: `tool-${eventSeq}`,
      })
    }
    expect(broker.counts()).toEqual({ progress: 1, decisions: 0 })
    expect(broker.progressSnapshots()).toEqual([{
      runId,
      eventSeq: 100,
      toolStepCount: 100,
      lastToolName: 'tool-100',
    }])
  })

  it('delivers decision-required immediately and independently of progress', () => {
    const broker = new SupervisionBroker()
    const runId = RunId('run-1')
    broker.updateProgress({ runId, eventSeq: 10, toolStepCount: 4 })
    broker.requireDecision({ runId, eventSeq: 11, text: 'Approve file deletion?' })
    expect(broker.takeDecisions()).toEqual([{ runId, eventSeq: 11, text: 'Approve file deletion?' }])
    expect(broker.takeDecisions()).toEqual([])
    expect(broker.progressSnapshots()).toHaveLength(1)
  })

  it('ignores stale progress and clears every resource on disposal', () => {
    const broker = new SupervisionBroker()
    const runId = RunId('run-1')
    broker.updateProgress({ runId, eventSeq: 2, toolStepCount: 2 })
    broker.updateProgress({ runId, eventSeq: 1, toolStepCount: 1 })
    broker.requireDecision({ runId, eventSeq: 3, text: 'choose' })
    expect(broker.progressSnapshots()[0]?.eventSeq).toBe(2)
    broker.clear()
    expect(broker.counts()).toEqual({ progress: 0, decisions: 0 })
  })
})
