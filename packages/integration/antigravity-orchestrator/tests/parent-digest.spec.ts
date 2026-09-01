import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { buildParentDigest } from '../src/parent-digest.ts'
import { RunLedger, type RunSeed } from '../src/run-ledger.ts'
import { RunManager } from '../src/run-manager.ts'

const now = '2026-08-24T00:00:00.000Z'

async function harness() {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const fiber = await ctx.plugin(AntigravityDomainStore)
  await vi.waitFor(() => { expect(ctx.antigravityStore).toBeInstanceOf(AntigravityDomainStore) })
  return { fiber, store: ctx.antigravityStore }
}

function seed(owner: string): RunSeed {
  return {
    id: RunId('run-1'),
    ownerSessionId: SessionId(owner),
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
    startedAt: now,
  }
}

describe('parent digest', () => {
  it('is owner-scoped and ignores eventSeq-only diagnostic changes', async () => {
    const h = await harness()
    const ledger = await RunLedger.create({ seed: seed('owner-1'), sink: h.store, now: () => now })
    await ledger.transition('running', { source: 'spawn', time: now })
    const first = buildParentDigest(h.store, SessionId('owner-1'))
    expect(first?.text).toContain('run-1')
    expect(buildParentDigest(h.store, SessionId('owner-2'))).toBeUndefined()
    await ledger.record({ kind: 'diagnostic', type: 'heartbeat', time: now, payload: {} })
    const diagnosticOnly = buildParentDigest(h.store, SessionId('owner-1'))
    expect(diagnosticOnly?.fingerprint).toBe(first?.fingerprint)
    expect(diagnosticOnly?.progressAcks[0]?.eventSeq).toBeGreaterThan(first?.progressAcks[0]?.eventSeq ?? 0)
    await ledger.record({ kind: 'tool-end', type: 'tool-completed', time: now }, {
      toolStepCount: 1,
      subagentCount: 0,
      lastToolName: 'write_file',
    })
    expect(buildParentDigest(h.store, SessionId('owner-1'))?.fingerprint).not.toBe(first?.fingerprint)
    await ledger.close()
    await h.fiber.dispose()
  })

  it('marks a delivered terminal observed through the Manager ledger', async () => {
    const h = await harness()
    const ledger = await RunLedger.create({ seed: seed('owner-1'), sink: h.store, now: () => now })
    await ledger.transition('running', { source: 'spawn', time: now })
    await ledger.transition('completed', { source: 'result', time: now })
    await ledger.close()
    const manager = await RunManager.open({
      store: h.store,
      executor: { start: () => { throw new Error('must not start') } },
      now: () => now,
    })
    const digest = buildParentDigest(h.store, SessionId('owner-1'))
    expect(digest?.terminalRunIds).toEqual([RunId('run-1')])
    await manager.markTerminalObserved(SessionId('owner-1'), digest?.terminalRunIds ?? [])
    expect(buildParentDigest(h.store, SessionId('owner-1'))).toBeUndefined()
    expect(h.store.getRunForOwner(RunId('run-1'), SessionId('owner-1'))?.terminalObservedByParent).toBe(true)
    await manager.dispose()
    await h.fiber.dispose()
  })
})
