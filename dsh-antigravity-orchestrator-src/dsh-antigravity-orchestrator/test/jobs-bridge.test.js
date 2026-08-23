import assert from 'node:assert/strict'
import test from 'node:test'
import {
  completionDetail,
  mapRunStatus,
  startAgyAsJob,
  startSessionTurnAsJob,
} from '../lib/job-bridge.js'

function runFixture(overrides = {}) {
  return {
    id: 'run-1',
    done: Promise.resolve({
      status: 'completed',
      outcomeClass: 'completed',
      toolStepCount: 2,
      ...overrides.summary,
    }),
    ...overrides,
  }
}

test('Jobs bridge prepares before owner preflight and links only after JobId mint', async () => {
  const calls = []
  const owner = { id: 'agent-1' }
  const run = runFixture()
  const manager = {
    async prepare(request) {
      calls.push(`prepare:${request.task}`)
      return { taskLabel: request.task, prepared: true }
    },
    startPrepared(prepared) {
      calls.push(`start:${prepared.prepared}`)
      return run
    },
    async linkJob(runId, jobId, linkedOwner) {
      calls.push(`link:${runId}:${jobId}:${linkedOwner.id}`)
    },
    readProgress() {
      calls.push('read')
      return 'progress'
    },
    cancel() {
      calls.push('cancel')
    },
  }
  const jobs = {
    start(spec) {
      // This marker represents LocalJobRegistry's preflight boundary.  The
      // producer is not called until after this point, and the id does not
      // exist while producer.run() executes.
      calls.push('jobs-preflight')
      const hooks = spec.run()
      assert.equal(hooks.readOutput(), 'progress')
      return 'antigravity-1'
    },
  }

  const result = await startAgyAsJob(
    { get: key => key === 'jobs' ? jobs : undefined },
    manager,
    { task: 'review task', parentAgent: owner },
  )

  assert.equal(result.jobsAvailable, true)
  assert.equal(result.jobId, 'antigravity-1')
  assert.equal(result.run, run)
  assert.equal(calls.at(-1), 'link:run-1:antigravity-1:agent-1')
  assert.deepEqual(calls, [
    'prepare:review task',
    'jobs-preflight',
    'start:true',
    'read',
    'link:run-1:antigravity-1:agent-1',
  ])
})

test('Jobs preflight rejection starts no AGY process', async () => {
  const calls = []
  const manager = {
    async prepare() {
      calls.push('prepare')
      return { taskLabel: 'blocked' }
    },
    startPrepared() {
      calls.push('start')
      throw new Error('must not start')
    },
  }
  const jobs = {
    start() {
      calls.push('preflight')
      throw new Error('background jobs unavailable for this owner')
    },
  }

  await assert.rejects(
    () => startAgyAsJob({ get: () => jobs }, manager, { task: 'blocked', parentAgent: { id: 'agent' } }),
    /background jobs unavailable/,
  )
  assert.deepEqual(calls, ['prepare', 'preflight'])
})

test('Run terminal, cancellation, and output hooks project through RunManager', async () => {
  const calls = []
  const owner = { id: 'agent-2' }
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const run = { id: 'run-2', done }
  const manager = {
    async prepare() { return { taskLabel: 'mapped' } },
    startPrepared() { return run },
    linkJob() {},
    cancel(runId, linkedOwner) { calls.push(['cancel', runId, linkedOwner]) },
    readProgress(runId, linkedOwner) {
      calls.push(['read', runId, linkedOwner])
      return 'delta'
    },
  }
  let hooks
  const jobs = {
    start(spec) {
      hooks = spec.run()
      return 'antigravity-2'
    },
  }

  const result = await startAgyAsJob({ get: () => jobs }, manager, { task: 'mapped', parentAgent: owner })
  assert.equal(hooks.readOutput(), 'delta')
  hooks.cancel('stop')
  assert.deepEqual(calls, [
    ['read', 'run-2', owner],
    ['cancel', 'run-2', owner],
  ])

  resolveDone({ status: 'canceled', outcomeClass: 'canceled', toolStepCount: 4, partialOutputAvailable: true })
  assert.deepEqual(await hooks.done, {
    status: 'killed',
    detail: 'canceled, 4 tool steps, partial output available',
  })
  assert.equal(result.jobId, 'antigravity-2')
})

test('Jobs-unavailable fallback is explicit and uses manager.start directly', async () => {
  const calls = []
  const run = runFixture({ id: 'direct-1' })
  const manager = {
    async start(request) {
      calls.push(request.task)
      return run
    },
    async prepare() {
      throw new Error('prepare must not run in direct fallback')
    },
  }
  const result = await startAgyAsJob({ get: () => undefined }, manager, { task: 'direct' })
  assert.equal(result.jobsAvailable, false)
  assert.equal(result.jobId, null)
  assert.equal(result.run, run)
  assert.deepEqual(calls, ['direct'])
})

test('Run statuses and completion details have a single projection mapping', () => {
  assert.equal(mapRunStatus('completed'), 'completed')
  assert.equal(mapRunStatus('canceled'), 'killed')
  assert.equal(mapRunStatus('orphaned'), 'killed')
  assert.equal(mapRunStatus('failed'), 'failed')
  assert.equal(completionDetail({ outcomeClass: 'failed-with-output', toolStepCount: 44, partialOutputAvailable: true }), 'failed-with-output, 44 tool steps, partial output available')
})

test('persistent session turns use the same post-mint Job link boundary', async () => {
  const calls = []
  const owner = { id: 'session-owner' }
  const run = { id: 'turn-run', turnId: 'session-turn-1', done: Promise.resolve({ status: 'completed', toolStepCount: 1 }) }
  const manager = {
    async prepareSessionTurn(sessionId, task, linkedOwner) {
      calls.push(`prepare:${sessionId}:${task}:${linkedOwner.id}`)
      return { sessionId, task, owner: linkedOwner }
    },
    startSessionTurnPrepared(prepared) {
      calls.push(`start:${prepared.task}`)
      return run
    },
    linkJob(runId, jobId) { calls.push(`link:${runId}:${jobId}`) },
    cancel() {},
    readProgress() { return 'turn output' },
  }
  const jobs = { start(spec) { calls.push('preflight'); const hooks = spec.run(); assert.equal(hooks.readOutput(), 'turn output'); return 'antigravity-3' } }
  const result = await startSessionTurnAsJob({ get: () => jobs }, manager, { sessionId: 'session-1', task: 'turn', owner })
  assert.equal(result.jobId, 'antigravity-3')
  assert.deepEqual(calls, ['prepare:session-1:turn:session-owner', 'preflight', 'start:turn', 'link:turn-run:antigravity-3'])
})
