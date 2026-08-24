import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import { AccountId } from '../src/domain/ids.ts'
import type { AccountRecord } from '../src/domain/spec.ts'
import { AntigravityDomainStore } from '../src/domain/store.ts'
import { publicAccountDto } from '../src/public-dto.ts'

const now = '2026-08-24T00:00:00.000Z'

function geminiAccount(): AccountRecord {
  return {
    id: AccountId('account-1'),
    label: 'Primary',
    authMode: 'gemini-api-key',
    credentialRef: credentialRef('AGY_GEMINI_PRIMARY'),
    proxyRef: 'proxy-primary',
    enabled: true,
    health: { binary: 'unknown', auth: 'unknown', network: 'unknown', model: 'unknown', quota: 'unknown', worker: 'unknown' },
    createdAt: now,
    updatedAt: now,
  }
}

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

describe('account health and public DTO', () => {
  it('updates one health dimension without changing the others', async () => {
    const harness = await storeHarness()
    await harness.store.putAccount(geminiAccount())
    const quota = await harness.store.updateAccountHealth(AccountId('account-1'), 'quota', 'degraded', '2026-08-24T00:01:00.000Z')
    expect(quota.health).toMatchObject({ quota: 'degraded', auth: 'unknown', network: 'unknown', model: 'unknown' })
    const auth = await harness.store.updateAccountHealth(AccountId('account-1'), 'auth', 'ok', '2026-08-24T00:02:00.000Z')
    expect(auth.health).toMatchObject({ quota: 'degraded', auth: 'ok', network: 'unknown', model: 'unknown' })
    await harness.fiber.dispose()
  })

  it('projects a value-free account without credential/proxy references', () => {
    const dto = publicAccountDto(geminiAccount(), {
      mode: 'gemini-api-key',
      credentialConfigured: true,
      limitation: 'value-free',
    })
    expect(dto).toMatchObject({ id: 'account-1', authMode: 'gemini-api-key', credentialConfigured: true })
    expect(dto).not.toHaveProperty('credentialRef')
    expect(dto).not.toHaveProperty('proxyRef')
    expect(JSON.stringify(dto)).not.toContain('AGY_GEMINI_PRIMARY')
    expect(JSON.stringify(dto)).not.toContain('proxy-primary')
  })

  it('rejects an auth view for a different mode', () => {
    expect(() => publicAccountDto(geminiAccount(), {
      mode: 'keyring-single',
      credentialConfigured: true,
      limitation: 'wrong',
    })).toThrow(/does not match/)
  })
})
