import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { RunLedger, type RunEventSink, type RunSeed } from '../src/run-ledger.ts'
import type { RunEventRecord, RunRecord } from '../src/domain/spec.ts'

class Sink implements RunEventSink {
  events: RunEventRecord[] = []
  runs: RunRecord[] = []
  async appendRunEvent(event: RunEventRecord, run: RunRecord): Promise<void> {
    this.events.push(event)
    this.runs.push(run)
  }
}

function seed(id: string): RunSeed {
  const now = '2026-08-24T00:00:00.000Z'
  return {
    id: RunId(id),
    ownerSessionId: SessionId('owner-race'),
    accountId: AccountId('account-race'),
    taskLabel: 'race',
    taskHash: 'a'.repeat(64),
    cwd: 'C:/workspace',
    status: 'starting',
    outcomeClass: 'pending',
    toolStepCount: 0,
    subagentCount: 0,
    partialOutputAvailable: false,
    artifactIds: [],
    terminalObservedByParent: false,
    startedAt: now,
  }
}

describe('terminal race gate', () => {
  it('runs 1000 result-vs-exit races with one winning terminal and no lost terminal', async () => {
    let duplicateTerminal = 0
    let lostTerminal = 0
    for (let index = 0; index < 1_000; index += 1) {
      const sink = new Sink()
      const ledger = await RunLedger.create({ seed: seed(`race-${index}`), sink, now: () => '2026-08-24T00:00:00.000Z' })
      await ledger.transition('running', { source: 'spawn' })
      const [result, exit] = await Promise.all([
        ledger.transition('completed', { source: 'result' }),
        ledger.transition('failed', { source: 'process-exit' }),
      ])
      const final = ledger.snapshot()
      const terminalEvents = sink.events.filter(event => event.kind === 'result' || event.type === 'terminal-transition-ignored')
      if (!['completed', 'failed'].includes(final.status)) lostTerminal += 1
      if (terminalEvents.filter(event => event.kind === 'result').length !== 1) duplicateTerminal += 1
      expect([result.changed, exit.changed].filter(Boolean)).toHaveLength(1)
      expect(terminalEvents.length).toBe(2)
      await ledger.close()
    }
    expect({ raceIterations: 1_000, lostTerminal, duplicateTerminal }).toEqual({
      raceIterations: 1_000,
      lostTerminal: 0,
      duplicateTerminal: 0,
    })
  }, 60_000)

  it('runs cancel/result, watchdog/result, progress/terminal, and close/settlement races 1000 times each', async () => {
    const scenarios = [
      ['cancel-vs-result', 'canceled', 'completed'],
      ['watchdog-vs-result', 'failed', 'completed'],
    ] as const
    for (const [name, first, second] of scenarios) {
      for (let index = 0; index < 1_000; index += 1) {
        const sink = new Sink()
        const ledger = await RunLedger.create({ seed: seed(`${name}-${index}`), sink, now: () => '2026-08-24T00:00:00.000Z' })
        await ledger.transition('running', { source: 'spawn' })
        if (first === 'canceled') await ledger.transition('canceling', { source: 'cancel' })
        const [left, right] = await Promise.all([
          ledger.transition(first, { source: name }),
          ledger.transition(second, { source: 'result' }),
        ])
        expect([left.changed, right.changed].filter(Boolean)).toHaveLength(1)
        expect(['completed', first]).toContain(ledger.snapshot().status)
        await ledger.close()
      }
    }

    for (let index = 0; index < 1_000; index += 1) {
      const sink = new Sink()
      const ledger = await RunLedger.create({ seed: seed(`progress-terminal-${index}`), sink, now: () => '2026-08-24T00:00:00.000Z' })
      await ledger.transition('running', { source: 'spawn' })
      await Promise.all([
        ledger.record({ kind: 'diagnostic', type: 'progress', payload: { index } }),
        ledger.transition('completed', { source: 'result' }),
      ])
      expect(ledger.snapshot().status).toBe('completed')
      await ledger.close()
    }

    for (let index = 0; index < 1_000; index += 1) {
      const sink = new Sink()
      const ledger = await RunLedger.create({ seed: seed(`close-settlement-${index}`), sink, now: () => '2026-08-24T00:00:00.000Z' })
      await ledger.transition('running', { source: 'spawn' })
      const settlement = ledger.transition('completed', { source: 'result' })
      const close = ledger.close()
      await settlement
      await close
      expect(ledger.resourceCounts()).toEqual({ waiters: 0, listeners: 0, pendingWrites: 0 })
    }
  }, 60_000)
})
