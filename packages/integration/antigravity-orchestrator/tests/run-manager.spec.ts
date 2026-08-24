import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { RunManager, type PreparedRun, type RunExecution, type RunExecutor } from '../src/run-manager.ts'

class Queue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiting: ((value: IteratorResult<T>) => void) | undefined
  private ended = false

  push(value: T): void {
    if (this.waiting !== undefined) {
      const resolve = this.waiting
      this.waiting = undefined
      resolve({ done: false, value })
    } else {
      this.values.push(value)
    }
  }

  end(): void {
    this.ended = true
    this.waiting?.({ done: true, value: undefined })
    this.waiting = undefined
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      const value = this.values.shift()
      if (value !== undefined) { yield value; continue }
      if (this.ended) return
      const next = await new Promise<IteratorResult<T>>((resolve) => { this.waiting = resolve })
      if (next.done) return
      yield next.value
    }
  }
}

class FakeExecutor implements RunExecutor {
  starts: PreparedRun[] = []
  readonly updates = new Queue<never>()
  readonly stderr = new Queue<string>()
  resolveDone!: (value: { status: 'completed'; responsePreview: string }) => void
  canceled = false

  start(run: PreparedRun): RunExecution {
    this.starts.push(run)
    const done = new Promise<{ status: 'completed'; responsePreview: string }>((resolve) => { this.resolveDone = resolve })
    return {
      updates: this.updates,
      stderr: this.stderr,
      done,
      cancel: () => { this.canceled = true },
    }
  }

  finish(response = 'done'): void {
    this.updates.end()
    this.stderr.end()
    this.resolveDone({ status: 'completed', responsePreview: response })
  }
}

class ProtocolFailureExecutor implements RunExecutor {
  canceled = 0
  private resolveDone!: (value: { status: 'failed'; errorSummary: string }) => void

  start(): RunExecution {
    const done = new Promise<{ status: 'failed'; errorSummary: string }>((resolve) => { this.resolveDone = resolve })
    const updates: AsyncIterable<never> = {
      async *[Symbol.asyncIterator]() {
        throw new Error('protocol stream failed')
      },
    }
    return {
      updates,
      done,
      cancel: () => {
        this.canceled += 1
        this.resolveDone({ status: 'failed', errorSummary: 'canceled after protocol failure' })
      },
    }
  }
}

async function storeHarness(pool = new MemoryMediaPool()) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const fiber = await ctx.plugin(AntigravityDomainStore)
  await vi.waitFor(() => { expect(ctx.antigravityStore).toBeInstanceOf(AntigravityDomainStore) })
  return { ctx, fiber, pool, store: ctx.antigravityStore }
}

describe('RunManager', () => {
  it('starts only after the initial event is durable and keeps stderr in a bounded memory tail', async () => {
    const harness = await storeHarness()
    const executor = new FakeExecutor()
    const manager = await RunManager.open({
      store: harness.store,
      executor,
      stderrTailChars: 5,
      newRunId: () => RunId('run-1'),
      now: () => '2026-08-24T00:00:00.000Z',
    })
    const prepared = manager.prepare({
      ownerSessionId: SessionId('owner-1'),
      accountId: AccountId('account-1'),
      task: 'test task',
      cwd: 'C:/workspace',
    })
    expect(executor.starts).toEqual([])
    const run = manager.startPrepared(prepared)
    await run.ready
    await vi.waitFor(() => { expect(executor.starts).toHaveLength(1) })
    executor.stderr.push('1234')
    executor.stderr.push('5678')
    executor.finish('completed output')
    await expect(run.done).resolves.toMatchObject({ status: 'completed', responsePreview: 'completed output' })
    expect(manager.stderrTail(run.id, SessionId('owner-1'))).toBe('45678')
    expect(harness.pool.media.get('antigravity_orchestrator')?.tables.has('stderr')).toBe(false)
    await manager.dispose()
    await harness.fiber.dispose()
  })

  it('persists only a bounded prompt preview when the explicit prompt policy is enabled', async () => {
    const harness = await storeHarness()
    await harness.store.setSettings({ ...harness.store.settings(), persistPrompts: true, updatedAt: '2026-08-24T00:00:00.000Z' })
    const executor = new FakeExecutor()
    const manager = await RunManager.open({
      store: harness.store,
      executor,
      newRunId: () => RunId('run-prompt-policy'),
      now: () => '2026-08-24T00:00:00.000Z',
    })
    const run = manager.startPrepared(manager.prepare({
      ownerSessionId: SessionId('owner-1'),
      accountId: AccountId('account-1'),
      task: 'prompt that is explicitly allowed to be retained',
      cwd: 'C:/workspace',
    }))
    await run.ready
    const preparedEvent = harness.store.listEventsForRecovery(run.id)[0]
    expect(preparedEvent?.payload).toEqual({ prompt: 'prompt that is explicitly allowed to be retained' })
    executor.finish()
    await run.done
    await manager.dispose()
    await harness.fiber.dispose()
  })

  it('marks an interrupted active run orphaned after restart without launching AGY', async () => {
    const pool = new MemoryMediaPool()
    const firstHarness = await storeHarness(pool)
    const firstExecutor = new FakeExecutor()
    const firstManager = await RunManager.open({
      store: firstHarness.store,
      executor: firstExecutor,
      newRunId: () => RunId('run-restart'),
      now: () => '2026-08-24T00:00:00.000Z',
    })
    const run = firstManager.startPrepared(firstManager.prepare({
      ownerSessionId: SessionId('owner-1'),
      accountId: AccountId('account-1'),
      task: 'interrupted',
      cwd: 'C:/workspace',
    }))
    await run.ready
    await vi.waitFor(() => { expect(run.snapshot()?.status).toBe('running') })

    // Simulate process loss: close the Store domain without asking the Manager to settle.
    await firstHarness.fiber.dispose()
    const secondHarness = await storeHarness(pool)
    const secondExecutor = new FakeExecutor()
    const recovered = await RunManager.open({
      store: secondHarness.store,
      executor: secondExecutor,
      now: () => '2026-08-24T00:01:00.000Z',
    })
    expect(recovered.getRun(RunId('run-restart'), SessionId('owner-1'))).toMatchObject({
      status: 'orphaned',
      outcomeClass: 'orphaned',
    })
    expect(secondExecutor.starts).toEqual([])
    await recovered.dispose()
    await secondHarness.fiber.dispose()
  })

  it('cancels the executor even when protocol-error persistence fails', async () => {
    const harness = await storeHarness()
    const executor = new ProtocolFailureExecutor()
    const original = harness.store.appendRunEvent.bind(harness.store)
    const append = vi.spyOn(harness.store, 'appendRunEvent')
    append.mockImplementation(async (event, run) => {
      if (event.type === 'protocol-error') throw new Error('protocol error persistence failed')
      await original(event, run)
    })
    const manager = await RunManager.open({
      store: harness.store,
      executor,
      newRunId: () => RunId('run-protocol-failure'),
      now: () => '2026-08-24T00:00:00.000Z',
    })
    const run = manager.startPrepared(manager.prepare({
      ownerSessionId: SessionId('owner-1'),
      accountId: AccountId('account-1'),
      task: 'protocol failure',
      cwd: 'C:/workspace',
    }))
    await expect(run.done).rejects.toThrow('protocol error persistence failed')
    expect(executor.canceled).toBe(1)
    await manager.dispose()
    await harness.fiber.dispose()
  })
})
