import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { startAgyAsJob } from '../lib/job-bridge.js'

const localJobsPath = 'F:\\lab\\deepseek harness\\deepseek-harness\\packages\\jobs\\jobs-local\\lib\\index.js'

function makeAgent(ctx, id) {
  const scope = ctx.plugin(() => {})
  const session = Session.create(SessionId(id))
  return {
    id: session.id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted() {}, discarded() {}, claimed() {} }),
    status: 'idle',
    ctx: scope.ctx,
    send() {},
    followup() {},
    steer() {},
    inject() {},
    cancel() {},
    runMaintenance: task => task(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  }
}

test('native LocalJobRegistry owns an AGY projection with owner access and completion wait', async () => {
  if (!existsSync(localJobsPath)) {
    test.skip('deepseek-harness workspace build is unavailable')
    return
  }
  const { default: LocalJobRegistry } = await import(pathToFileURL(localJobsPath).href)
  const ctx = new Context()
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(LocalJobRegistry)
  ctx.jobs.attachController('real-jobs-test')
  const agent = makeAgent(ctx, 'jobs-owner')
  ctx.agents.register(agent)
  let resolveDone
  const managerCalls = []
  const run = {
    id: 'run-real-job',
    done: new Promise(resolve => { resolveDone = resolve }),
  }
  const manager = {
    async prepare(request) {
      managerCalls.push(`prepare:${request.task}`)
      return { taskLabel: request.task, prepared: true }
    },
    startPrepared() {
      managerCalls.push('startPrepared')
      return run
    },
    async linkJob(runId, jobId, owner) {
      managerCalls.push(`link:${runId}:${jobId}:${owner.id}`)
    },
    cancel() { managerCalls.push('cancel') },
    readProgress() { return 'real job output' },
  }
  try {
    const started = await startAgyAsJob(ctx, manager, { task: 'real jobs', parentAgent: agent })
    assert.equal(started.jobsAvailable, true)
    const listed = ctx.jobs.list(agent)
    assert.equal(listed.length, 1)
    assert.equal(String(listed[0].id), started.jobId)
    assert.equal(listed[0].ownerSession, agent.id)
    assert.deepEqual(managerCalls.slice(0, 2), ['prepare:real jobs', 'startPrepared'])
    resolveDone({ status: 'completed', toolStepCount: 2 })
    const waited = await ctx.jobs.wait(started.jobId, 1_000, agent)
    assert.equal(waited.status, 'completed')
    assert.equal(ctx.jobs.read(started.jobId, agent).text, 'real job output')
    assert.throws(() => ctx.jobs.get(started.jobId, { id: SessionId('other') }), /belongs to another session/)
  } finally {
    await ctx.fiber.dispose()
  }
})
