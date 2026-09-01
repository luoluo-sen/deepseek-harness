import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import type { KvUnit, StorageBackend } from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId, runEventId } from '../src/domain/ids.ts'
import { applyRunEvent } from '../src/domain/reducer.ts'
import { AntigravityDomainStore, RunOwnerMismatchError } from '../src/domain/store.ts'
import type { RunEventRecord, RunRecord } from '../src/domain/spec.ts'

const time1 = '2026-08-24T00:00:00.000Z'
const time2 = '2026-08-24T00:00:01.000Z'

function initialEvent(): { event: RunEventRecord; run: RunRecord } {
  const runId = RunId('run-1')
  const stateDelta = {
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
    startedAt: time1,
  }
  const event: RunEventRecord = {
    id: runEventId(runId, 1),
    runId,
    seq: 1,
    time: time1,
    kind: 'lifecycle',
    type: 'prepared',
    payload: {},
    stateDelta,
  }
  const run = applyRunEvent(undefined, event)
  return { event, run }
}

function failRunSnapshotBackend(pool: MemoryMediaPool): StorageBackend {
  const inner = new MemoryStorageBackend(pool)
  return {
    kv: {
      open: async (descriptor) => {
        const unit = await inner.kv.open(descriptor)
        return {
          loadAll: () => unit.loadAll(),
          putRecord: async (table, key, value) => {
            if (table === 'runs') throw new Error('injected run snapshot failure')
            await unit.putRecord(table, key, value)
          },
          deleteRecord: (table, key) => unit.deleteRecord(table, key),
          setGlobal: value => unit.setGlobal(value),
          close: () => unit.close(),
        } satisfies KvUnit
      },
    },
    close: () => inner.close(),
  }
}

async function harness(options: { pool?: MemoryMediaPool; backend?: StorageBackend } = {}) {
  const pool = options.pool ?? new MemoryMediaPool()
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', options.backend ?? new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const fiber = await ctx.plugin(AntigravityDomainStore)
  await vi.waitFor(() => { expect(ctx.antigravityStore).toBeInstanceOf(AntigravityDomainStore) })
  return { ctx, fiber, pool, store: ctx.antigravityStore }
}

describe('AntigravityDomainStore', () => {
  it('stores event then projection and fences reads by owner session', async () => {
    const { fiber, store } = await harness()
    const { event, run } = initialEvent()
    await store.appendRunEvent(event, run)

    expect(store.getRunForOwner(run.id, SessionId('owner-1'))).toEqual(run)
    expect(store.listEventsForOwner(run.id, SessionId('owner-1'))).toEqual([event])
    expect(() => store.getRunForOwner(run.id, SessionId('owner-2'))).toThrow(RunOwnerMismatchError)
    expect(() => store.listEventsForOwner(run.id, SessionId('owner-2'))).toThrow(RunOwnerMismatchError)
    await fiber.dispose()
  })

  it('rebuilds a missing snapshot from the event that survived a split write', async () => {
    const pool = new MemoryMediaPool()
    const failing = await harness({ pool, backend: failRunSnapshotBackend(pool) })
    const { event, run } = initialEvent()
    await expect(failing.store.appendRunEvent(event, run)).rejects.toThrow('injected run snapshot failure')
    expect(pool.media.get('antigravity_orchestrator')?.tables.get('run_events')?.size).toBe(1)
    expect(pool.media.get('antigravity_orchestrator')?.tables.get('runs')?.size ?? 0).toBe(0)
    await failing.fiber.dispose()

    const recovered = await harness({ pool })
    expect(recovered.store.getRunForOwner(run.id, SessionId('owner-1'))).toEqual(run)
    await recovered.fiber.dispose()
  })

  it('replays contiguous transitions and keeps the first terminal outcome', async () => {
    const { fiber, store } = await harness()
    const first = initialEvent()
    await store.appendRunEvent(first.event, first.run)

    const runningEvent: RunEventRecord = {
      id: runEventId(first.run.id, 2),
      runId: first.run.id,
      seq: 2,
      time: time2,
      kind: 'lifecycle',
      type: 'started',
      payload: {},
      stateDelta: { status: 'running' },
    }
    const running = applyRunEvent(first.run, runningEvent)
    await store.appendRunEvent(runningEvent, running)

    const completedEvent: RunEventRecord = {
      id: runEventId(first.run.id, 3),
      runId: first.run.id,
      seq: 3,
      time: '2026-08-24T00:00:02.000Z',
      kind: 'result',
      type: 'completed',
      payload: {},
      stateDelta: { status: 'completed', outcomeClass: 'success', endedAt: '2026-08-24T00:00:02.000Z' },
    }
    const completed = applyRunEvent(running, completedEvent)
    await store.appendRunEvent(completedEvent, completed)

    const lateFailure: RunEventRecord = {
      id: runEventId(first.run.id, 4),
      runId: first.run.id,
      seq: 4,
      time: '2026-08-24T00:00:03.000Z',
      kind: 'diagnostic',
      type: 'late-process-exit',
      payload: {},
      stateDelta: { status: 'failed', outcomeClass: 'failed', endedAt: '2026-08-24T00:00:03.000Z' },
    }
    const final = applyRunEvent(completed, lateFailure)
    await store.appendRunEvent(lateFailure, final)
    expect(final).toMatchObject({ status: 'completed', outcomeClass: 'success', eventSeq: 4 })
    await fiber.dispose()
  })
})
