import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { archiveLegacyDirectory, importLegacyBundle } from '../src/legacy-import.ts'

const generatedAt = '2026-08-24T00:00:00.000Z'

function bundle() {
  const run = {
    id: 'run-legacy',
    ownerSessionId: 'owner-legacy',
    accountId: 'account-legacy',
    taskLabel: 'legacy',
    taskHash: 'a'.repeat(64),
    cwd: 'C:/workspace',
    status: 'failed',
    outcomeClass: 'failed-with-output',
    eventSeq: 1,
    toolStepCount: 1,
    subagentCount: 0,
    responsePreview: 'usable partial',
    errorSummary: 'legacy failure',
    partialOutputAvailable: true,
    artifactIds: ['artifact-legacy'],
    terminalObservedByParent: false,
    startedAt: generatedAt,
    endedAt: generatedAt,
    updatedAt: generatedAt,
  }
  const { id: _id, eventSeq: _eventSeq, updatedAt: _updatedAt, ...stateDelta } = run
  return {
    schemaVersion: 1,
    generatedAt,
    sourceSha256: 'b'.repeat(64),
    settings: {
      id: 'default',
      schemaVersion: 1,
      defaultAccountId: 'account-legacy',
      quotaMode: 'disabled',
      retentionDays: 30,
      maxEventsPerRun: 2_000,
      persistPrompts: false,
      persistToolPayloads: false,
      createdAt: generatedAt,
      updatedAt: generatedAt,
    },
    accounts: [{
      id: 'account-legacy',
      label: 'Legacy',
      authMode: 'keyring-single',
      enabled: true,
      createdAt: generatedAt,
      updatedAt: generatedAt,
    }],
    runs: [run],
    runEvents: [{
      id: 'run-legacy:000000000001',
      runId: 'run-legacy',
      seq: 1,
      time: generatedAt,
      kind: 'lifecycle',
      type: 'projection-checkpoint',
      payload: { legacyImport: true },
      stateDelta,
    }],
    agySessions: [],
    artifacts: [{
      id: 'artifact-legacy',
      runId: 'run-legacy',
      path: 'C:/workspace/result.txt',
      sha256: 'c'.repeat(64),
      size: 10,
      status: 'verified',
      createdAt: generatedAt,
      updatedAt: generatedAt,
    }],
    warnings: ['legacy source retained read-only'],
  }
}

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

describe('legacy Store import', () => {
  it('imports event-first and performs zero mutations on the second identical run', async () => {
    const h = await harness()
    const first = await importLegacyBundle(h.store, bundle())
    expect(first).toMatchObject({ mutations: 5, skipped: 0, sourceSha256: 'b'.repeat(64) })
    expect(h.store.projectionInvariant('run-legacy' as never)).toBe('matched')
    const second = await importLegacyBundle(h.store, bundle())
    expect(second.mutations).toBe(0)
    expect(second.skipped).toBe(5)
    await h.fiber.dispose()
  })

  it('rejects a conflicting primary key instead of overwriting current data', async () => {
    const h = await harness()
    await importLegacyBundle(h.store, bundle())
    const conflict = bundle()
    conflict.accounts[0]!.label = 'Different'
    await expect(importLegacyBundle(h.store, conflict)).rejects.toThrow(/conflicts/)
    expect(h.store.getAccount('account-legacy' as never)?.label).toBe('Legacy')
    await h.fiber.dispose()
  })

  it('rejects a snapshot that does not equal event replay before mutating Store', async () => {
    const h = await harness()
    const invalid = bundle()
    invalid.runs[0]!.toolStepCount = 99
    await expect(importLegacyBundle(h.store, invalid)).rejects.toThrow(/authoritative event replay/)
    expect(h.store.listRunsForRecovery()).toEqual([])
    await h.fiber.dispose()
  })

  it('archives only an already-verified matching source and exposes no delete operation', async () => {
    const renameReadOnly = vi.fn(async () => {})
    const archive = { renameReadOnly }
    const importResult = {
      sourceSha256: 'b'.repeat(64),
      mutations: 0,
      skipped: 5,
      warnings: [],
    }
    await expect(archiveLegacyDirectory({
      source: 'C:/dsh/antigravity-orchestrator',
      verifiedSourceSha256: 'b'.repeat(64),
      importResult,
      archive,
      now: new Date('2026-08-24T01:02:03.000Z'),
    })).resolves.toBe('C:/dsh/antigravity-orchestrator.legacy-readonly.20260824T010203Z')
    expect(renameReadOnly).toHaveBeenCalledWith(
      'C:/dsh/antigravity-orchestrator',
      'C:/dsh/antigravity-orchestrator.legacy-readonly.20260824T010203Z',
    )
    expect(archive).not.toHaveProperty('delete')
    await expect(archiveLegacyDirectory({
      source: 'C:/dsh/antigravity-orchestrator',
      verifiedSourceSha256: 'c'.repeat(64),
      importResult,
      archive,
    })).rejects.toThrow(/hash changed/)
  })
})
