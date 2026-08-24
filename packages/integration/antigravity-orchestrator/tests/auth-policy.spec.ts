import { describe, expect, it, vi } from 'vitest'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { AccountId } from '../src/domain/ids.ts'
import type { AccountRecord } from '../src/domain/spec.ts'
import { publicAuthView, resolveProcessAuth } from '../src/auth-policy.ts'

const now = '2026-08-24T00:00:00.000Z'

function account(overrides: Partial<AccountRecord>): AccountRecord {
  return {
    id: AccountId('account-1'),
    label: 'Primary',
    authMode: 'keyring-single',
    enabled: true,
    health: {
      binary: 'unknown',
      auth: 'unknown',
      network: 'unknown',
      model: 'unknown',
      quota: 'unknown',
      worker: 'unknown',
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  }
}

function credentials(value?: string) {
  const resolve = vi.fn(async () => value === undefined ? undefined : { value, source: 'test' })
  const describe = vi.fn(async () => ({ configured: value !== undefined, source: 'test', writable: true }))
  return { provider: { resolve, describe } as unknown as CredentialProvider, resolve }
}

describe('resolveProcessAuth', () => {
  it('leaves official keyring auth implicit and never resolves a credential', async () => {
    const { provider, resolve } = credentials('unused')
    await expect(resolveProcessAuth(account({}), provider)).resolves.toEqual({ kind: 'keyring-single', env: {} })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('resolves a Gemini reference once into the ephemeral child environment', async () => {
    const { provider, resolve } = credentials('gemini-secret')
    const configured = account({ authMode: 'gemini-api-key', credentialRef: credentialRef('AGY_GEMINI_PRIMARY') })
    await expect(resolveProcessAuth(configured, provider)).resolves.toEqual({
      kind: 'gemini-api-key',
      env: { GEMINI_API_KEY: 'gemini-secret' },
    })
    expect(resolve).toHaveBeenCalledOnce()
    await expect(publicAuthView(configured, provider)).resolves.toMatchObject({
      mode: 'gemini-api-key',
      credentialConfigured: true,
    })
  })

  it('requires an explicit trusted launcher for external workers', async () => {
    const { provider } = credentials()
    await expect(resolveProcessAuth(account({ authMode: 'external-worker', workerRef: 'worker-primary' }), provider))
      .resolves.toEqual({ kind: 'external-worker', env: {}, workerRef: 'worker-primary' })
    await expect(resolveProcessAuth(account({ authMode: 'external-worker' }), provider)).rejects.toThrow(/worker reference/)
  })
})
