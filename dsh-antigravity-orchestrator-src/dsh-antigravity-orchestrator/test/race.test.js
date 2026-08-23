import assert from 'node:assert/strict'
import test from 'node:test'
import { RunLedger } from '../lib/run-ledger.js'

test('terminal races have one winner across 1000 iterations', async () => {
  for (let index = 0; index < 1_000; index += 1) {
    const ledger = new RunLedger({ runId: `race-${index}`, path: `race-${index}.ndjson`, appendFile: async () => {} })
    ledger.transition('running', { source: 'spawn' })
    const results = await Promise.all([
      Promise.resolve().then(() => ledger.settleTerminalClaim('result', 'completed')),
      Promise.resolve().then(() => ledger.settleTerminalClaim('cancel', 'canceled')),
    ])
    const state = ledger.snapshot()
    assert.ok(['completed', 'canceled'].includes(state.status))
    assert.equal(results.filter(result => result.changed).length, 1)
    assert.equal(ledger.recent(100).filter(event => event.kind === 'lifecycle' && ['completed', 'canceled'].includes(event.status)).length, 1)
    await ledger.close()
  }
})

test('wait cursor resolves once for event, terminal, timeout, and abort', async () => {
  const ledger = new RunLedger({ runId: 'wait-race', path: 'wait-race.ndjson', appendFile: async () => {}, maxWaitTimeoutMs: 1_000 })
  ledger.transition('running', { source: 'spawn' })
  const eventWait = ledger.wait({ sinceEvent: ledger.snapshot().eventSeq, timeoutMs: 500 })
  ledger.record({ kind: 'checkpoint' })
  assert.equal((await eventWait).reason, 'event')
  const terminalWait = ledger.wait({ sinceEvent: ledger.snapshot().eventSeq, timeoutMs: 500 })
  ledger.transition('completed', { source: 'result' })
  assert.equal((await terminalWait).reason, 'terminal')
  const timeoutLedger = new RunLedger({ runId: 'wait-timeout', path: 'wait-timeout.ndjson', appendFile: async () => {} })
  timeoutLedger.transition('running', { source: 'spawn' })
  const timeout = await timeoutLedger.wait({ sinceEvent: timeoutLedger.snapshot().eventSeq, timeoutMs: 1 })
  assert.equal(timeout.reason, 'timeout')
  await timeoutLedger.close()
  const abort = new AbortController()
  abort.abort(new Error('abort'))
  const abortLedger = new RunLedger({ runId: 'wait-abort', path: 'wait-abort.ndjson', appendFile: async () => {} })
  abortLedger.transition('running', { source: 'spawn' })
  await assert.rejects(abortLedger.wait({ sinceEvent: abortLedger.snapshot().eventSeq, signal: abort.signal }), /abort/)
  await abortLedger.close()
  await ledger.close()
})
