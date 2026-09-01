import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId, RunId, runEventId } from '../src/domain/ids.ts'
import { applyRunEvent } from '../src/domain/reducer.ts'
import { accountRecord, type RunEventRecord } from '../src/domain/spec.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { sanitizePrompt } from '../src/security.ts'

const now = '2026-08-24T00:00:00.000Z'

async function storeHarness() {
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

describe('no-token persistence', () => {
  it('redacts credential-shaped literals from explicitly persisted prompt previews', () => {
    const sanitized = sanitizePrompt('use api_key=AIzaSyA12345678901234567890 and token=secret-value')
    expect(sanitized).toContain('api_key=[redacted]')
    expect(sanitized).toContain('token=[redacted]')
    expect(sanitized).not.toContain('AIzaSyA12345678901234567890')
  })

  it('rejects token paths, token values, and plugin-managed HOME fields on account records', () => {
    const base = {
      id: 'account-1',
      label: 'Primary',
      authMode: 'keyring-single',
      enabled: true,
      createdAt: now,
      updatedAt: now,
    }
    expect(() => accountRecord.parse({ ...base, accessToken: 'secret' })).toThrow()
    expect(() => accountRecord.parse({ ...base, tokenFile: 'C:/token.json' })).toThrow()
    expect(() => accountRecord.parse({ ...base, homeDir: 'C:/agy-home' })).toThrow()
  })

  it('rejects nested credential-shaped event fields before the event write', async () => {
    const harness = await storeHarness()
    const runId = RunId('run-1')
    const event: RunEventRecord = {
      id: runEventId(runId, 1),
      runId,
      seq: 1,
      time: now,
      kind: 'lifecycle',
      type: 'prepared',
      payload: { nested: { access_token: 'secret' } },
      stateDelta: {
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
        startedAt: now,
      },
    }
    const run = applyRunEvent(undefined, event)
    await expect(harness.store.appendRunEvent(event, run)).rejects.toThrow(/secret field/)
    expect(harness.store.listRunsForRecovery()).toEqual([])
    expect(harness.store.listEventsForRecovery(runId)).toEqual([])
    await harness.fiber.dispose()
  })

  it('rejects environment and token-key variants after normalization', async () => {
    const harness = await storeHarness()
    const runId = RunId('run-secret-variants')
    const baseEvent: RunEventRecord = {
      id: runEventId(runId, 1),
      runId,
      seq: 1,
      time: now,
      kind: 'lifecycle',
      type: 'prepared',
      payload: {},
      stateDelta: {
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
        startedAt: now,
      },
    }
    for (const key of ['HOME', 'GEMINI_API_KEY', 'gemini_api_key', 'googleApiKey', 'bearerToken', 'secretKey', 'DSH_HOME']) {
      const event = { ...baseEvent, id: runEventId(runId, 1), payload: { [key]: 'secret' } }
      const run = applyRunEvent(undefined, event)
      await expect(harness.store.appendRunEvent(event, run)).rejects.toThrow(/secret field/)
    }
    await harness.fiber.dispose()
  })
})
