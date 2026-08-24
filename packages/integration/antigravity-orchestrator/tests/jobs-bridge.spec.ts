import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { JobId, type JobHooks, type JobStart } from '@deepseek-ai/dsh-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { startRunAsJob } from '../src/jobs-bridge.ts'
import { RunManager, type PreparedRun, type RunExecution, type RunExecutor } from '../src/run-manager.ts'

const owner = { session: { header: { id: SessionId('owner-1') } } } as unknown as Agent

class ControlledExecutor implements RunExecutor {
  starts: PreparedRun[] = []
  resolveDone!: (outcome: { status: 'completed' | 'failed'; responsePreview?: string; errorSummary?: string; partialOutputAvailable?: boolean }) => void

  start(run: PreparedRun): RunExecution {
    this.starts.push(run)
    const done = new Promise<Parameters<ControlledExecutor['resolveDone']>[0]>((resolve) => { this.resolveDone = resolve })
    return {
      updates: (async function* () {})(),
      done,
      cancel: () => {},
    }
  }
}

class FakeJobs {
  hooks?: JobHooks
  failPreflight = false

  start(spec: JobStart): JobId {
    if (this.failPreflight) throw new Error('Jobs preflight rejected owner')
    this.hooks = spec.run()
    return JobId('antigravity-1')
  }
}

async function harness() {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const storeFiber = await ctx.plugin(AntigravityDomainStore)
  await vi.waitFor(() => { expect(ctx.antigravityStore).toBeInstanceOf(AntigravityDomainStore) })
  const executor = new ControlledExecutor()
  const manager = await RunManager.open({
    store: ctx.antigravityStore,
    executor,
    newRunId: () => RunId('run-1'),
    now: () => '2026-08-24T00:00:00.000Z',
  })
  return { ctx, executor, manager, storeFiber }
}

function request() {
  return {
    ownerSessionId: SessionId('owner-1'),
    accountId: AccountId('account-1'),
    task: 'test job',
    cwd: 'C:/workspace',
  }
}

describe('Jobs bridge', () => {
  it('does not start AGY when Jobs preflight rejects', async () => {
    const h = await harness()
    const jobs = new FakeJobs()
    jobs.failPreflight = true
    h.ctx.provide('jobs', jobs as never)
    await expect(startRunAsJob(h.ctx, h.manager, request(), owner)).rejects.toThrow(/preflight/)
    expect(h.executor.starts).toEqual([])
    await h.manager.dispose()
    await h.storeFiber.dispose()
  })

  it('links JobId after producer start and settles completed consistently', async () => {
    const h = await harness()
    const jobs = new FakeJobs()
    h.ctx.provide('jobs', jobs as never)
    const started = await startRunAsJob(h.ctx, h.manager, request(), owner)
    expect(started.jobId).toBe('antigravity-1')
    expect(started.run.snapshot()).toMatchObject({ jobId: 'antigravity-1', status: 'running' })
    h.executor.resolveDone({ status: 'completed', responsePreview: 'done' })
    await expect(jobs.hooks?.done).resolves.toMatchObject({ status: 'completed', detail: 'success' })
    const final = await started.run.done
    expect(final).toMatchObject({ status: 'completed', jobId: 'antigravity-1' })
    await h.manager.dispose()
    await h.storeFiber.dispose()
  })

  it('keeps failed-with-output failed while delivering partial output', async () => {
    const h = await harness()
    const jobs = new FakeJobs()
    h.ctx.provide('jobs', jobs as never)
    const started = await startRunAsJob(h.ctx, h.manager, request(), owner)
    h.executor.resolveDone({
      status: 'failed',
      responsePreview: 'usable partial result',
      errorSummary: 'process failed',
      partialOutputAvailable: true,
    })
    const outcome = await jobs.hooks?.done
    expect(outcome).toMatchObject({ status: 'failed', detail: 'failed-with-output' })
    expect(outcome?.output).toContain('usable partial result')
    expect(outcome?.output).toContain('process failed')
    expect((await started.run.done).status).toBe('failed')
    await h.manager.dispose()
    await h.storeFiber.dispose()
  })
})
