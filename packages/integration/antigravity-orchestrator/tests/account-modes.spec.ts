import { describe, expect, it, vi } from 'vitest'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import { accountRecord } from '../src/domain/spec.ts'
import { resolveProcessAuth } from '../src/auth-policy.ts'

const now = '2026-08-24T00:00:00.000Z'
const base = {
  id: 'account-1',
  label: 'Primary',
  enabled: true,
  createdAt: now,
  updatedAt: now,
}

function credentials() {
  const resolve = vi.fn(async () => ({ value: 'gemini-secret', source: 'test' }))
  return { provider: { resolve } as unknown as CredentialProvider, resolve }
}

describe('account authentication modes', () => {
  it('keeps keyring-single free of credential and worker references', async () => {
    const { provider, resolve } = credentials()
    const keyring = accountRecord.parse({ ...base, authMode: 'keyring-single' })
    expect(() => accountRecord.parse({ ...base, authMode: 'keyring-single', credentialRef: 'AGY_GEMINI' }))
      .toThrow(/credentialRef belongs only/)
    expect(() => accountRecord.parse({ ...base, authMode: 'keyring-single', workerRef: 'worker-1' }))
      .toThrow(/workerRef belongs only/)
    await expect(resolveProcessAuth(keyring, provider)).resolves.toEqual({ kind: 'keyring-single', env: {} })
    expect(resolve).not.toHaveBeenCalled()
  })

  it('requires a valid credential reference for gemini-api-key', async () => {
    const { provider, resolve } = credentials()
    expect(() => accountRecord.parse({ ...base, authMode: 'gemini-api-key' })).toThrow(/requires credentialRef/)
    expect(() => accountRecord.parse({ ...base, authMode: 'gemini-api-key', credentialRef: 'invalid ref' })).toThrow()
    const gemini = accountRecord.parse({ ...base, authMode: 'gemini-api-key', credentialRef: 'AGY_GEMINI_PRIMARY' })
    await expect(resolveProcessAuth(gemini, provider)).resolves.toEqual({
      kind: 'gemini-api-key',
      env: { GEMINI_API_KEY: 'gemini-secret' },
    })
    expect(resolve).toHaveBeenCalledOnce()
  })

  it('requires a launcher reference for external-worker without resolving a credential', async () => {
    const { provider, resolve } = credentials()
    expect(() => accountRecord.parse({ ...base, authMode: 'external-worker' })).toThrow(/requires workerRef/)
    const worker = accountRecord.parse({ ...base, authMode: 'external-worker', workerRef: 'worker-primary' })
    await expect(resolveProcessAuth(worker, provider)).resolves.toEqual({
      kind: 'external-worker',
      env: {},
      workerRef: 'worker-primary',
    })
    expect(resolve).not.toHaveBeenCalled()
  })
})
