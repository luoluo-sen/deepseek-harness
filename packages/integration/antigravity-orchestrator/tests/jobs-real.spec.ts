import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox, type Agent } from '@deepseek-ai/dsh-agent'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { startRunAsJob } from '../src/jobs-bridge.ts'
import { RunManager, type PreparedRun, type RunExecution, type RunExecutor } from '../src/run-manager.ts'

function stubAgent(ctx: Context): { agent: Agent; dispose: () => Promise<void> } {
  const id = SessionId('owner-real')
  const scopeFiber = ctx.plugin(() => {})
  const session = Session.create(id)
  const agent = {
    id,
    options: {},
    session,
    inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle' as const,
    ctx: scopeFiber.ctx,
    send: () => {},
    followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }),
    inject: () => {},
    cancel() {},
    runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
    whenIdle() { return Promise.resolve() },
  } as Agent
  return { agent, dispose: () => scopeFiber.dispose() }
}

class ControlledExecutor implements RunExecutor {
  starts: PreparedRun[] = []
  resolveDone!: (outcome: { status: 'completed'; responsePreview: string }) => void

  start(run: PreparedRun): RunExecution {
    this.starts.push(run)
    const done = new Promise<{ status: 'completed'; responsePreview: string }>((resolve) => { this.resolveDone = resolve })
    return { updates: (async function* () {})(), done, cancel: () => {} }
  }
}

async function harness() {
  const ctx = new Context()
  const agentFiber = await ctx.plugin(AgentRegistry)
  const jobsFiber = await ctx.plugin(LocalJobRegistry)
  const storageFiber = await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const storeFiber = await ctx.plugin(AntigravityDomainStore)
  await vi.waitFor(() => { expect(ctx.antigravityStore).toBeInstanceOf(AntigravityDomainStore) })
  const owned = stubAgent(ctx)
  const unregister = ctx.agents.register(owned.agent)
  const executor = new ControlledExecutor()
  const manager = await RunManager.open({
    store: ctx.antigravityStore,
    executor,
    newRunId: () => RunId('run-real'),
    now: () => '2026-08-24T00:00:00.000Z',
  })
  return {
    ctx,
    executor,
    manager,
    owner: owned.agent,
    dispose: async () => {
      await manager.dispose()
      unregister()
      await owned.dispose()
      await storeFiber.dispose()
      await storageFiber.dispose()
      await jobsFiber.dispose()
      await agentFiber.dispose()
    },
  }
}

function request() {
  return {
    ownerSessionId: SessionId('owner-real'),
    accountId: AccountId('account-1'),
    task: 'real registry test',
    cwd: 'C:/workspace',
  }
}

describe('JobsLocal integration', () => {
  it('preflights the controller before starting and then projects a real terminal Job', async () => {
    const h = await harness()
    await expect(startRunAsJob(h.ctx, h.manager, request(), h.owner)).rejects.toThrow(/no job controller/)
    expect(h.executor.starts).toEqual([])

    const detachController = h.ctx.jobs.attachController('antigravity-test')
    const started = await startRunAsJob(h.ctx, h.manager, request(), h.owner)
    expect(started.jobId).toBe('antigravity-1')
    expect(h.executor.starts).toHaveLength(1)
    h.executor.resolveDone({ status: 'completed', responsePreview: 'complete' })
    await expect(h.ctx.jobs.wait(started.jobId, 5_000, h.owner)).resolves.toMatchObject({
      id: started.jobId,
      status: 'completed',
      ownerSession: SessionId('owner-real'),
    })
    expect(await started.run.done).toMatchObject({ status: 'completed', jobId: started.jobId })
    detachController()
    await h.dispose()
  })
})
