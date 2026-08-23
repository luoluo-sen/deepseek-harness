import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { AgySessionBroker } from '../lib/agy-session.js'

function fakeProcess() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  stdin.resume()
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  return {
    stdin,
    stdout,
    stderr,
    done,
    waitForExit: async () => { await done; return true },
    terminate() { stdin.end(); stdout.end(); stderr.end(); resolveDone({ exitCode: null, signal: 'SIGTERM' }) },
    finish(outcome = { exitCode: 0, signal: null }) { stdin.end(); stdout.end(); stderr.end(); resolveDone(outcome) },
  }
}

test('persistent session keeps stdin open and serializes exact turns', async () => {
  const child = fakeProcess()
  const writes = []
  child.stdin.on('data', chunk => writes.push(String(chunk)))
  child.stdin.resume()
  const broker = new AgySessionBroker(() => child, { sessionId: 's1', idleTimeoutMs: 10_000 })
  broker.start()
  broker.consumeLine(JSON.stringify({ event: 'init', conversation_id: 'conv-1' }))
  const first = broker.ask('first prompt')
  await assert.rejects(() => broker.ask('overlap'), /not idle|active turn/)
  await new Promise(resolve => setImmediate(resolve))
  broker.consumeLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 1 } }))
  broker.consumeLine(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-1', response: 'one' } }))
  const firstReceipt = await first
  assert.equal(firstReceipt.turnId, 's1-turn-1')
  assert.equal(firstReceipt.result.response, 'one')
  const second = broker.ask('second prompt')
  await new Promise(resolve => setImmediate(resolve))
  broker.consumeLine(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'conv-1', response: 'two' } }))
  const secondReceipt = await second
  assert.equal(secondReceipt.turnId, 's1-turn-2')
  assert.equal(secondReceipt.result.response, 'two')
  assert.equal(writes.length, 2)
  assert.equal(broker.snapshot().state, 'IDLE')
  child.finish()
  await broker.close()
  assert.equal(broker.snapshot().state, 'CLOSED')
  assert.deepEqual(broker.resourceCounts(), { reader: 0, idleTimer: 0, activeTurn: 0 })
})

test('aborting an active turn terminates the session and rejects the turn', async () => {
  const child = fakeProcess()
  const broker = new AgySessionBroker(() => child, { sessionId: 's2' })
  broker.start()
  const controller = new AbortController()
  const turn = broker.ask('cancel me', { signal: controller.signal })
  controller.abort(new Error('stop'))
  await assert.rejects(turn, /stop/)
  await broker.terminate()
  assert.equal(broker.snapshot().state, 'CLOSED')
  assert.equal(broker.snapshot().turnState, 'TERMINAL')
})
