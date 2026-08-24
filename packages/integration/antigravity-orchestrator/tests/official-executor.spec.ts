import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import type { SubprocessHandle, SubprocessOutcome } from '@deepseek-ai/dsh-subprocess'
import { AccountId, RunId } from '../src/domain/ids.ts'
import { AgySessionId } from '../src/domain/ids.ts'
import { accountRecord, type AgySessionRecord } from '../src/domain/spec.ts'
import { OfficialAgyExecutor, parseAgyLine, runOfficialUsage } from '../src/official-executor.ts'
import type { AntigravityDomainStore } from '../src/domain/store.ts'
import type { PreparedRun } from '../src/run-manager.ts'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

const now = '2026-08-24T00:00:00.000Z'

const account = accountRecord.parse({
  id: AccountId('account-1'),
  label: 'Primary',
  authMode: 'keyring-single',
  enabled: true,
  createdAt: now,
  updatedAt: now,
})

const prepared: PreparedRun = {
  id: RunId('run-1'),
  ownerSessionId: 'owner-1' as PreparedRun['ownerSessionId'],
  accountId: account.id,
  task: 'inspect the workspace',
  taskLabel: 'inspect',
  taskHash: 'a'.repeat(64),
  cwd: process.cwd(),
  preparedAt: now,
}

class PersistentFakeProcess implements SubprocessHandle {
  readonly pid = 99
  readonly stdin = new PassThrough()
  readonly stdout = new PassThrough()
  readonly stderr = new PassThrough()
  readonly collected = {}
  readonly done: Promise<SubprocessOutcome>
  private resolveDone!: (outcome: SubprocessOutcome) => void
  terminated = false

  constructor() {
    this.stdin.resume()
    this.done = new Promise((resolve) => { this.resolveDone = resolve })
  }

  terminate(): void {
    if (this.terminated) return
    this.terminated = true
    this.finish({ exitCode: null, signal: 'SIGTERM' })
  }

  async waitForExit(): Promise<boolean> { await this.done; return true }

  finish(outcome: SubprocessOutcome = { exitCode: 0, signal: null }): void {
    this.stdin.end()
    this.stdout.end()
    this.stderr.end()
    this.resolveDone(outcome)
  }

  result(response: string): void {
    this.stdout.write(`${JSON.stringify({ event: 'result', result: { response } })}\n`)
  }
}

function store(persistToolPayloads = false, recovered: readonly AgySessionRecord[] = []): AntigravityDomainStore {
  return {
    getAccount: () => account,
    settings: () => ({ persistToolPayloads }),
    listAgySessionsForRecovery: () => [...recovered],
    putAgySession: vi.fn(async () => {}),
  } as unknown as AntigravityDomainStore
}

describe('official AGY executor boundary', () => {
  it('keeps raw tool inputs out of default durable event payloads', () => {
    const line = JSON.stringify({
      event: 'step_update',
      step_update: {
        state: 'DONE',
        tool_name: 'write_file',
        step_index: 4,
        tool_input: { path: 'secret.txt', contents: 'do not persist' },
      },
    })
    const update = parseAgyLine(line, '', false)
    expect(update?.event.payload).toEqual({ step: { state: 'DONE', toolName: 'write_file', stepIndex: 4 } })
    expect(JSON.stringify(update?.event.payload)).not.toContain('do not persist')
    expect(parseAgyLine(line, '', true)?.event.payload).toMatchObject({
      step: { tool_input: { contents: 'do not persist' } },
    })
    expect(parseAgyLine(JSON.stringify({ event: 'permission_request', question: 'Allow write?' }), '')).toMatchObject({
      decisionRequired: 'Allow write?',
      event: { kind: 'decision-required' },
    })
  })

  it('does not spawn a process when cancellation wins during executable resolution', async () => {
    let releaseExecutable!: (value: string) => void
    const executable = new Promise<string>((resolve) => { releaseExecutable = resolve })
    const spawn = vi.fn()
    const subprocess = {
      resolveExecutable: vi.fn(() => executable),
      spawn,
    } as unknown as SubprocessRuntime
    const executor = new OfficialAgyExecutor(subprocess, {} as never, store())
    const execution = executor.start(prepared)
    execution.cancel('canceled before spawn')
    releaseExecutable('agy')
    await expect(execution.done).resolves.toMatchObject({ status: 'canceled', errorSummary: 'canceled before spawn' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('fails closed for external-worker accounts until a trusted launcher is injected', async () => {
    const workerAccount = { ...account, authMode: 'external-worker' as const, workerRef: 'worker-1' }
    const spawn = vi.fn()
    const subprocess = {
      resolveExecutable: vi.fn(async () => 'agy'),
      spawn,
    } as unknown as SubprocessRuntime
    const durable = store()
    durable.getAccount = () => workerAccount
    const executor = new OfficialAgyExecutor(subprocess, {} as never, durable)
    await expect(executor.start(prepared).done).resolves.toMatchObject({ status: 'failed' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('reuses one persistent stream-json process and records its session mapping', async () => {
    const child = new PersistentFakeProcess()
    const spawn = vi.fn(() => child)
    const subprocess = {
      resolveExecutable: vi.fn(async () => 'agy'),
      spawn,
    } as unknown as SubprocessRuntime
    const sessions: unknown[] = []
    const durable = store()
    durable.listAgySessionsForRecovery = () => []
    durable.putAgySession = vi.fn(async (session: unknown) => { sessions.push(session) })
    const executor = new OfficialAgyExecutor(subprocess, {} as never, durable)
    const first = executor.start(prepared)
    await new Promise<void>(resolve => setImmediate(resolve))
    child.result('first')
    await expect(first.done).resolves.toMatchObject({ status: 'completed', responsePreview: 'first' })
    const second = executor.start({ ...prepared, task: 'second task' })
    await new Promise<void>(resolve => setImmediate(resolve))
    child.result('second')
    await expect(second.done).resolves.toMatchObject({ status: 'completed', responsePreview: 'second' })
    expect(spawn).toHaveBeenCalledOnce()
    expect(sessions.some(value => (value as { activeRunId?: string }).activeRunId === prepared.id)).toBe(true)
    expect(sessions.some(value => (value as { status?: string }).status === 'idle')).toBe(true)
    await executor.dispose()
    expect(child.terminated).toBe(true)
  })

  it('cold-resumes a persisted session with its official conversation id', async () => {
    const child = new PersistentFakeProcess()
    const seenArgv: string[][] = []
    const spawn = vi.fn((spec: { readonly argv: readonly string[] }) => {
      seenArgv.push([...spec.argv])
      return child
    })
    const recovered: AgySessionRecord = {
      id: AgySessionId('agy-session-cold'),
      ownerSessionId: prepared.ownerSessionId,
      accountId: account.id,
      conversationId: 'conversation-cold',
      status: 'idle',
      createdAt: now,
      updatedAt: now,
    }
    const subprocess = {
      resolveExecutable: vi.fn(async () => 'agy'),
      spawn,
    } as unknown as SubprocessRuntime
    const executor = new OfficialAgyExecutor(subprocess, {} as never, store(false, [recovered]))
    const execution = executor.start(prepared)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(seenArgv[0]).toEqual([
      'agy', '--input-format', 'stream-json', '--output-format', 'stream-json', '--conversation', 'conversation-cold',
    ])
    child.result('resumed')
    await expect(execution.done).resolves.toMatchObject({ status: 'completed', responsePreview: 'resumed' })
    await executor.dispose()
  })

  it('runs quota text through a separate official /usage process', async () => {
    const child = new PersistentFakeProcess()
    const seen: string[][] = []
    const spawn = vi.fn((spec: { readonly argv: readonly string[] }) => {
      seen.push([...spec.argv])
      return child
    })
    const subprocess = {
      resolveExecutable: vi.fn(async () => 'agy'),
      spawn,
    } as unknown as SubprocessRuntime
    const promise = runOfficialUsage(subprocess, {} as never, store(), account.id)
    await new Promise<void>(resolve => setImmediate(resolve))
    child.stdout.write('Gemini quota text')
    child.finish()
    await expect(promise).resolves.toMatchObject({ exitCode: 0, stdout: 'Gemini quota text' })
    expect(seen[0]).toEqual(['agy', '/usage'])
  })
})
