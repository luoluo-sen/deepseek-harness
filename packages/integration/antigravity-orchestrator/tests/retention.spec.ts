import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryMediaPool, MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, ArtifactId, RunId } from '../src/domain/ids.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { RunLedger, type RunSeed } from '../src/run-ledger.ts'

const oldTime = '2026-06-01T00:00:00.000Z'
const currentTime = '2026-08-24T00:00:00.000Z'

async function storeHarness(pool = new MemoryMediaPool()) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend(pool))
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const fiber = await ctx.plugin(AntigravityDomainStore)
  await vi.waitFor(() => { expect(ctx.antigravityStore).toBeInstanceOf(AntigravityDomainStore) })
  return { fiber, pool, store: ctx.antigravityStore }
}

function seed(id: string, time: string): RunSeed {
  return {
    id: RunId(id),
    ownerSessionId: SessionId('owner-1'),
    accountId: AccountId('account-1'),
    taskLabel: id,
    taskHash: 'a'.repeat(64),
    cwd: 'C:/workspace',
    status: 'starting',
    outcomeClass: 'pending',
    toolStepCount: 0,
    subagentCount: 0,
    partialOutputAvailable: false,
    artifactIds: [],
    terminalObservedByParent: false,
    startedAt: time,
  }
}

describe('Antigravity retention', () => {
  it('dry-runs without mutation and never deletes an active run', async () => {
    const harness = await storeHarness()
    const active = await RunLedger.create({
      seed: seed('active-old', oldTime),
      sink: harness.store,
      now: () => oldTime,
    })
    await active.transition('running', { source: 'spawn', time: oldTime })

    const expired = await RunLedger.create({
      seed: seed('expired-terminal', oldTime),
      sink: harness.store,
      now: () => oldTime,
    })
    await expired.transition('running', { source: 'spawn', time: oldTime })
    await expired.transition('completed', { source: 'result', time: oldTime })
    await harness.store.putArtifact({
      id: ArtifactId('artifact-1'),
      runId: expired.runId,
      path: 'C:/workspace/result.json',
      sha256: 'b'.repeat(64),
      size: 10,
      status: 'referenced',
      createdAt: oldTime,
      updatedAt: oldTime,
    })

    const dryRun = await harness.store.maintain({ dryRun: true, now: new Date(currentTime) })
    expect(dryRun).toMatchObject({
      dryRun: true,
      scannedRuns: 2,
      expiredRuns: 1,
      skippedActiveRuns: 1,
      deletedRuns: 0,
      deletedEvents: 0,
      deletedArtifacts: 0,
    })
    expect(harness.store.getRunForOwner(expired.runId, SessionId('owner-1'))).toBeDefined()

    const applied = await harness.store.maintain({ now: new Date(currentTime) })
    expect(applied).toMatchObject({
      deletedRuns: 1,
      deletedEvents: 3,
      deletedArtifacts: 1,
    })
    expect(harness.store.getRunForOwner(expired.runId, SessionId('owner-1'))).toBeUndefined()
    expect(harness.store.getRunForOwner(active.runId, SessionId('owner-1'))).toMatchObject({ status: 'running' })
    await active.close()
    await expired.close()
    await harness.fiber.dispose()
  })

  it('compacts an oversized stream behind a replay checkpoint and reopens it', async () => {
    const pool = new MemoryMediaPool()
    const harness = await storeHarness(pool)
    const settings = harness.store.settings()
    await harness.store.setSettings({
      ...settings,
      maxEventsPerRun: 100,
      updatedAt: currentTime,
    })
    const ledger = await RunLedger.create({
      seed: seed('large-run', currentTime),
      sink: harness.store,
      now: () => currentTime,
      maxEvents: 200,
    })
    await ledger.transition('running', { source: 'spawn', time: currentTime })
    for (let index = 0; index < 103; index += 1) {
      await ledger.record({
        kind: 'diagnostic',
        type: 'progress',
        time: currentTime,
        payload: { index },
      })
    }
    expect(ledger.snapshot().eventSeq).toBe(105)

    const dryRun = await harness.store.maintain({ dryRun: true, now: new Date(currentTime) })
    expect(dryRun).toMatchObject({ compactedRuns: 1, compactedEvents: 0 })
    expect(harness.store.listEventsForRecovery(ledger.runId)).toHaveLength(105)

    const applied = await harness.store.maintain({ now: new Date(currentTime) })
    expect(applied).toMatchObject({ compactedRuns: 1, compactedEvents: 5 })
    const compacted = harness.store.listEventsForRecovery(ledger.runId)
    expect(compacted).toHaveLength(100)
    expect(compacted[0]).toMatchObject({ seq: 6, type: 'projection-checkpoint' })
    expect(harness.store.projectionInvariant(ledger.runId)).toBe('matched')
    const snapshot = ledger.snapshot()
    await ledger.close()
    await harness.fiber.dispose()

    const reopened = await storeHarness(pool)
    expect(reopened.store.getRunForOwner(RunId('large-run'), SessionId('owner-1'))).toEqual(snapshot)
    expect(reopened.store.projectionInvariant(RunId('large-run'))).toBe('matched')
    await reopened.fiber.dispose()
  })
})
