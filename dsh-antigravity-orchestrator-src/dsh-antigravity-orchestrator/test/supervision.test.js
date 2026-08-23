import assert from 'node:assert/strict'
import test from 'node:test'
import { SupervisionBroker } from '../lib/supervision.js'

function parent(status = 'idle') {
  const calls = []
  const pending = new Map()
  return {
    status,
    calls,
    inbox: {
      replace(oldId, message) {
        if (!pending.has(oldId)) throw new Error('message already claimed')
        pending.delete(oldId)
        pending.set(message.id, message)
        calls.push(['replace', message])
      },
      remove(id) { pending.delete(id); calls.push(['remove', id]) },
    },
    inject(message) { pending.set(message.id, message); calls.push(['inject', message]) },
    steer(message) { calls.push(['steer', message]) },
    followup(message) { calls.push(['followup', message]) },
  }
}

function runFixture(agent, index = '1') {
  return {
    id: `run-${index}`,
    parentAgent: agent,
    supervision: 'milestones',
    status: 'running',
    startedAt: new Date(Date.now() - 5_000).toISOString(),
    toolStepCount: 0,
    eventSeq: 0,
  }
}

test('progress is latest-value coalesced and terminal removes stale progress before one wake', async () => {
  const agent = parent('idle')
  const broker = new SupervisionBroker({}, { getSettings: () => ({ minProgressIntervalMs: 1, minProgressToolSteps: 1 }) }, { maxConsecutiveWakes: 3 })
  const run = runFixture(agent)
  for (let index = 1; index <= 100; index += 1) {
    run.toolStepCount = index
    run.eventSeq = index
    await broker.progress(run, `progress-${index}`)
  }
  run.status = 'completed'
  await broker.terminal(run, 'terminal')
  await broker.terminal(run, 'duplicate')
  assert.equal(agent.calls.filter(([method]) => method === 'followup').length, 1)
  assert.equal(agent.calls.filter(([method]) => method === 'remove').length, 1)
  assert.equal(agent.calls.filter(([method]) => method === 'inject').length >= 1, true)
  assert.equal(agent.calls.filter(([method]) => method === 'replace').length <= 99, true)
  await broker.dispose()
})

test('busy terminal steers and idle wake budget exhausts then resets only on user claim', async () => {
  const agent = parent('idle')
  let claim
  const broker = new SupervisionBroker({ on(_event, listener) { claim = listener; return () => {} } }, { getSettings: () => ({}) }, { maxConsecutiveWakes: 3 })
  for (let index = 0; index < 4; index += 1) await broker.terminal({ ...runFixture(agent, index), status: 'completed' }, `terminal-${index}`)
  assert.deepEqual(agent.calls.map(([method]) => method), ['followup', 'followup', 'followup', 'inject'])
  claim({ agent, message: { source: { kind: 'user' } } })
  await broker.terminal({ ...runFixture(agent, 'reset'), status: 'completed' }, 'reset')
  assert.equal(agent.calls.at(-1)[0], 'followup')

  const busy = parent('running')
  await broker.terminal({ ...runFixture(busy, 'busy'), status: 'completed', parentAgent: busy }, 'busy terminal')
  assert.equal(busy.calls[0][0], 'steer')
  await broker.dispose()
  assert.deepEqual(broker.resourceCounts(), { runs: 0, timers: 0, tails: 0 })
})
