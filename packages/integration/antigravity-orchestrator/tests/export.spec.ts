import { readFile, stat } from 'node:fs/promises'
import { unzipSync, strFromU8 } from 'fflate'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { createTemporaryExport } from '../src/export.ts'
import { RunLedger, type RunSeed } from '../src/run-ledger.ts'
import type { RunManager } from '../src/run-manager.ts'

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

const seed: RunSeed = {
  id: RunId('run-export'),
  ownerSessionId: SessionId('owner-1'),
  accountId: AccountId('account-1'),
  taskLabel: 'export test',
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

describe('temporary export', () => {
  it('builds a Store-backed ZIP and removes it after delivery', async () => {
    const h = await harness()
    const ledger = await RunLedger.create({ seed, sink: h.store, now: () => now })
    await ledger.transition('running', { source: 'spawn', time: now })
    await ledger.record({ kind: 'diagnostic', type: 'note', time: now, payload: { message: 'safe' } })
    const manager = {} as RunManager
    const exported = await createTemporaryExport({
      store: h.store,
      manager,
      runId: seed.id,
      ownerSessionId: SessionId('owner-1'),
      parentLogs: { read: vi.fn(async () => [{ type: 'user', text: 'parent' }]) },
    })
    expect((await stat(exported.path)).isFile()).toBe(true)
    const files = unzipSync(await readFile(exported.path))
    expect(Object.keys(files).sort()).toEqual(['events.json', 'manifest.json', 'parent-session-events.json', 'run.json'])
    expect(strFromU8(files['manifest.json']!)).toContain('includesRawToolPayloads')
    await exported.complete()
    await expect(stat(exported.path)).rejects.toMatchObject({ code: 'ENOENT' })
    await ledger.close()
    await h.fiber.dispose()
  })

  it('cleans the temporary directory when parent log reading times out', async () => {
    const h = await harness()
    const ledger = await RunLedger.create({ seed, sink: h.store, now: () => now })
    const manager = {} as RunManager
    const pending = new Promise<readonly unknown[]>(() => {})
    await expect(createTemporaryExport({
      store: h.store,
      manager,
      runId: seed.id,
      ownerSessionId: SessionId('owner-1'),
      parentLogs: { read: async () => pending },
      timeoutMs: 5,
    })).rejects.toThrow(/parent session log read/)
    await ledger.close()
    await h.fiber.dispose()
  })
})
