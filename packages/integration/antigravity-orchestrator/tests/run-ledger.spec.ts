import { describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AccountId, RunId } from '../src/domain/ids.ts'
import type { RunEventRecord, RunRecord } from '../src/domain/spec.ts'
import { RunLedger, type RunEventSink, type RunSeed } from '../src/run-ledger.ts'

const times = [
  '2026-08-24T00:00:00.000Z',
  '2026-08-24T00:00:01.000Z',
  '2026-08-24T00:00:02.000Z',
  '2026-08-24T00:00:03.000Z',
]

const seed: RunSeed = {
  id: RunId('run-1'),
  ownerSessionId: SessionId('owner-1'),
  accountId: AccountId('account-1'),
  taskLabel: 'test',
  taskHash: 'a'.repeat(64),
  cwd: 'C:/workspace',
  status: 'starting',
  outcomeClass: 'pending',
  toolStepCount: 0,
  subagentCount: 0,
  partialOutputAvailable: false,
  artifactIds: [],
  terminalObservedByParent: false,
  startedAt: times[0]!,
}

class Sink implements RunEventSink {
  readonly writes: Array<{ event: RunEventRecord; run: RunRecord }> = []
  readonly phases: string[] = []
  failSeq?: number

  async appendRunEvent(event: RunEventRecord, run: RunRecord): Promise<void> {
    this.phases.push(`persist:${event.seq}`)
    if (event.seq === this.failSeq) throw new Error(`injected persistence failure at ${event.seq}`)
    this.writes.push({ event, run })
  }
}

function clock(): () => string {
  let index = 0
  return () => times[Math.min(index++, times.length - 1)]!
}

describe('RunLedger', () => {
  it('persists before publishing and wakes a cursor waiter only after durability', async () => {
    const sink = new Sink()
    const ledger = await RunLedger.create({ seed, sink, now: clock() })
    ledger.subscribe((event) => { sink.phases.push(`publish:${event.seq}`) })
    const waiting = ledger.wait({ sinceEvent: 1, timeoutMs: 1_000 })

    await ledger.transition('running', { source: 'test' })
    await expect(waiting).resolves.toEqual({ reason: 'event', eventSeq: 2 })
    expect(sink.phases).toEqual(['persist:1', 'persist:2', 'publish:2'])
    expect(ledger.snapshot()).toMatchObject({ status: 'running', eventSeq: 2 })
  })

  it('leaves memory unpublished and seals the ledger after a persistence failure', async () => {
    const sink = new Sink()
    const ledger = await RunLedger.create({ seed, sink, now: clock() })
    const seen: RunEventRecord[] = []
    ledger.subscribe((event) => { seen.push(event) })
    sink.failSeq = 2

    await expect(ledger.transition('running', { source: 'test' })).rejects.toThrow('injected persistence failure')
    expect(ledger.snapshot()).toMatchObject({ status: 'starting', eventSeq: 1 })
    expect(seen).toEqual([])
    await expect(ledger.record({ kind: 'diagnostic', type: 'retry' })).rejects.toThrow(/unavailable/)
  })

  it('makes concurrent terminal settlement first-wins and persists the loser as a diagnostic', async () => {
    const sink = new Sink()
    const ledger = await RunLedger.create({ seed, sink, now: clock() })
    await ledger.transition('running', { source: 'spawn' })

    const [completed, failed] = await Promise.all([
      ledger.transition('completed', { source: 'result' }),
      ledger.transition('failed', { source: 'exit' }),
    ])
    expect(completed.changed).toBe(true)
    expect(failed).toMatchObject({ changed: false, reason: 'terminal-first-wins' })
    expect(ledger.snapshot()).toMatchObject({ status: 'completed', outcomeClass: 'success', eventSeq: 4 })
    expect(ledger.recent(1)[0]).toMatchObject({ kind: 'diagnostic', type: 'terminal-transition-ignored' })
  })

  it('keeps terminal outcome and end time first-wins across late diagnostic deltas', async () => {
    const sink = new Sink()
    const ledger = await RunLedger.create({ seed, sink, now: clock() })
    await ledger.transition('running', { source: 'spawn' })
    await ledger.transition('completed', { source: 'result' })
    const terminal = ledger.snapshot()
    await ledger.record({ kind: 'diagnostic', type: 'late-step' }, {
      outcomeClass: 'failed',
      endedAt: '2026-08-24T00:09:09.000Z',
      status: 'failed',
    })
    expect(ledger.snapshot()).toMatchObject({
      status: 'completed',
      outcomeClass: terminal.outcomeClass,
      endedAt: terminal.endedAt,
    })
  })

  it('reopens only from a replay-equivalent snapshot and drains waiters on close', async () => {
    const sink = new Sink()
    const original = await RunLedger.create({ seed, sink, now: clock() })
    await original.transition('running', { source: 'spawn' })
    const run = original.snapshot()
    const events = original.recent(10)
    const opened = RunLedger.open({ run, events, sink })
    expect(opened.snapshot()).toEqual(run)
    expect(() => RunLedger.open({ run: { ...run, toolStepCount: 99 }, events, sink })).toThrow(/mismatched/)

    const waiting = opened.wait({ sinceEvent: run.eventSeq, timeoutMs: 10_000 })
    await opened.close()
    await expect(waiting).rejects.toThrow('closed')
    expect(opened.resourceCounts()).toEqual({ waiters: 0, listeners: 0, pendingWrites: 0 })
  })
})
