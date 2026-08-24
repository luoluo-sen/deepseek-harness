import { describe, expect, it, vi } from 'vitest'
import { readQuotaView, type UsageTextRunner } from '../src/quota-policy.ts'

function runner(result: { exitCode: number; stdout: string; stderr: string }) {
  const runUsage = vi.fn(async () => result)
  return { provider: { runUsage } satisfies UsageTextRunner, runUsage }
}

describe('quota policy', () => {
  it('defaults to disabled semantics without starting a CLI', async () => {
    const { provider, runUsage } = runner({ exitCode: 0, stdout: 'unused', stderr: '' })
    await expect(readQuotaView('disabled', { administrator: false, runner: provider })).resolves.toEqual({
      mode: 'disabled',
      available: false,
      warning: 'Machine-readable AGY quota is disabled; use the official /usage interface.',
    })
    expect(runUsage).not.toHaveBeenCalled()
  })

  it('returns standalone official CLI text verbatim for an administrator', async () => {
    const usage = 'Gemini 2.5 Pro: 37% remaining\nReset: 1h 4m'
    const { provider, runUsage } = runner({ exitCode: 0, stdout: usage, stderr: '' })
    const view = await readQuotaView('cli-text', { administrator: true, runner: provider })
    expect(view).toMatchObject({ mode: 'cli-text', available: true, text: usage })
    expect(view).not.toHaveProperty('remainingPercent')
    expect(view).not.toHaveProperty('routingScore')
    expect(view).not.toHaveProperty('authRequired')
    expect(runUsage).toHaveBeenCalledOnce()
  })

  it('returns a display failure without changing account or auth state', async () => {
    const { provider } = runner({ exitCode: 1, stdout: '', stderr: 'usage unavailable' })
    await expect(readQuotaView('cli-text', { administrator: true, runner: provider })).resolves.toEqual({
      mode: 'cli-text',
      available: false,
      error: 'usage unavailable',
      warning: 'Official AGY usage text is display-only and must not drive routing or authentication state.',
    })
  })

  it('rejects non-administrator and missing standalone-runner calls', async () => {
    await expect(readQuotaView('cli-text', { administrator: false })).rejects.toThrow(/administrator/)
    await expect(readQuotaView('cli-text', { administrator: true })).rejects.toThrow(/standalone/)
  })
})
