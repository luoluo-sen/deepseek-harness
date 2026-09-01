/**
 * Official AGY stream-json executor over DSH subprocess and credential seams.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/official-executor
 */

import { createHash } from 'node:crypto'
import { createInterface } from 'node:readline'
import type { Readable } from 'node:stream'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { RunExecution, RunExecutionOutcome, RunExecutionUpdate, RunExecutor, PreparedRun } from './run-manager.ts'
import { resolveProcessAuth } from './auth-policy.ts'
import { buildAgyProcessEnvironment } from './process-environment.ts'
import type { AntigravityDomainStore } from './domain/store.ts'
import type { AgySessionId as AgySessionIdType, AccountId, RunId } from './types.ts'
import { AgySessionId } from './domain/ids.ts'
import { AgySessionBroker, oneShotArgv, type AgySessionState, type OneShotArgvOptions } from './agy-session.ts'
import type { AgySessionRecord, UsageTokens } from './domain/spec.ts'

interface PersistentSessionEntry {
  readonly key: string
  readonly sessionId: AgySessionIdType
  readonly ownerSessionId: SessionIdType
  readonly accountId: AccountId
  readonly broker: AgySessionBroker
  active: PersistentSessionTurn | undefined
  activeRunId: RunId | undefined
  persisted?: AgySessionRecord
  persistenceTail: Promise<void>
}

interface PersistentSessionTurn {
  readonly updates: AsyncQueue<RunExecutionUpdate>
  readonly stderr: AsyncQueue<string>
  readonly persistToolPayloads: () => boolean
  readonly response: { value: string }
  readonly terminal: { value?: RunExecutionOutcome }
  subagentCount: number
}

/** Official CLI process executor. */
export class OfficialAgyExecutor implements RunExecutor {
  private readonly sessions = new Map<string, PersistentSessionEntry>()

  constructor(
    private readonly subprocess: SubprocessRuntime,
    private readonly credentials: CredentialProvider,
    private readonly store: AntigravityDomainStore,
    private readonly graceMs = 5_000,
    private readonly oneShotOptions: OneShotArgvOptions = {},
  ) {}

  /** Start one CLI process; setup failures settle as failed Run outcomes. */
  start(run: PreparedRun): RunExecution {
    const updates = new AsyncQueue<RunExecutionUpdate>()
    const stderr = new AsyncQueue<string>()
    let session: PersistentSessionEntry | undefined
    let child: SubprocessHandle | undefined
    let canceled = false
    let cancelReason = ''
    const done = (run.executionMode === 'oneshot'
      ? this.launchOneShot(run, updates, stderr, (handle) => { child = handle }, () => canceled, () => cancelReason, () => this.store.settings().persistToolPayloads)
      : this.launchPersistent(
        run,
        updates,
        stderr,
        (entry) => { session = entry },
        () => canceled,
        () => cancelReason,
        () => this.store.settings().persistToolPayloads,
      )).then(
      outcome => outcome,
      (error: unknown) => ({ status: 'failed' as const, errorSummary: errorMessage(error) }),
    )
    return {
      updates,
      stderr,
      done,
      cancel: (reason) => {
        canceled = true
        cancelReason = reason ?? 'canceled'
        if (session !== undefined) void session.broker.terminate(new Error(cancelReason))
        else child?.terminate()
      },
    }
  }

  /** One headless `--print` process per run; it exits with its own result. */
  private async launchOneShot(
    run: PreparedRun,
    updates: AsyncQueue<RunExecutionUpdate>,
    stderr: AsyncQueue<string>,
    onChild: (handle: SubprocessHandle) => void,
    isCanceled: () => boolean,
    cancelReason: () => string,
    persistToolPayloads: () => boolean,
  ): Promise<RunExecutionOutcome> {
    const account = this.store.getAccount(run.accountId)
    if (account === undefined) throw new Error(`unknown Antigravity account ${run.accountId}`)
    const auth = await resolveProcessAuth(account, this.credentials)
    if (auth.kind === 'external-worker') {
      throw new Error(`account ${account.id} requires trusted external worker ${auth.workerRef}; no local worker launcher is configured`)
    }
    if (isCanceled()) {
      updates.end()
      stderr.end()
      return { status: 'canceled', errorSummary: cancelReason() }
    }
    const env = buildAgyProcessEnvironment(auth)
    const executable = await this.subprocess.resolveExecutable('agy', env)
    const child = this.subprocess.spawn({
      argv: oneShotArgv([executable], run.task, this.oneShotOptions),
      cwd: run.cwd,
      env,
      graceMs: this.graceMs,
      stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
    })
    onChild(child)
    child.stderr?.on('data', (chunk) => { stderr.push(String(chunk)) })
    const persist = persistToolPayloads()
    let response = ''
    let subagentCount = 0
    let terminal: RunExecutionOutcome | undefined
    const consume = new Promise<void>((resolve, reject) => {
      const reader = createInterface({ input: child.stdout!, crlfDelay: Infinity })
      reader.on('line', (line) => {
        const update = parseAgyLine(line, response, persist, subagentCount)
        if (update === undefined) return
        if (typeof update.stateDelta?.subagentCount === 'number') subagentCount = update.stateDelta.subagentCount
        if (update.responsePreview !== undefined) response = update.responsePreview
        if (update.terminalStatus !== undefined) {
          terminal = {
            status: update.terminalStatus,
            responsePreview: update.responsePreview ?? response,
            partialOutputAvailable: Boolean(update.responsePreview ?? response),
          }
        }
        updates.push(update)
      })
      reader.on('close', resolve)
      reader.on('error', reject)
    })
    try {
      const [outcome] = await Promise.all([child.done, consume, readStreamClosed(child.stderr)])
      if (isCanceled()) {
        updates.end()
        stderr.end()
        return { status: 'canceled', errorSummary: cancelReason(), responsePreview: response, partialOutputAvailable: Boolean(response) }
      }
      updates.end()
      stderr.end()
      if (terminal !== undefined) return terminal
      return {
        status: outcome.exitCode === 0 ? 'completed' : 'failed',
        responsePreview: response,
        partialOutputAvailable: Boolean(response),
        ...(outcome.exitCode === 0 ? {} : { errorSummary: `AGY one-shot process exited with code ${outcome.exitCode ?? 'signal'}` }),
      }
    } catch (error) {
      updates.fail(error)
      stderr.fail(error)
      child.terminate()
      await child.done.catch(() => undefined)
      throw error
    }
  }

  private async launchPersistent(
    run: PreparedRun,
    updates: AsyncQueue<RunExecutionUpdate>,
    stderr: AsyncQueue<string>,
    onSession: (entry: PersistentSessionEntry) => void,
    isCanceled: () => boolean,
    cancelReason: () => string,
    persistToolPayloads: () => boolean,
  ): Promise<RunExecutionOutcome> {
    const entry = await this.getOrCreateSession(run)
    onSession(entry)
    const turn: PersistentSessionTurn = {
      updates,
      stderr,
      persistToolPayloads,
      response: { value: '' },
      terminal: {},
      subagentCount: 0,
    }
    entry.active = turn
    entry.activeRunId = run.id
    if (isCanceled()) {
      entry.active = undefined
      updates.end()
      stderr.end()
      return { status: 'canceled', errorSummary: cancelReason() }
    }
    try {
      entry.broker.start()
      await this.queueSessionPersist(entry)
      await this.queueSessionPersist(entry, 'busy', run.id)
      const receipt = await entry.broker.ask(run.task)
      await entry.persistenceTail
      if (isCanceled()) {
        await this.closeSession(entry)
        updates.end()
        stderr.end()
        return {
          status: 'canceled',
          errorSummary: cancelReason(),
          responsePreview: turn.response.value,
          partialOutputAvailable: Boolean(turn.response.value),
        }
      }
      const final = turn.terminal.value ?? outcomeFromReceipt(receipt.result, turn.response.value)
      entry.active = undefined
      entry.activeRunId = undefined
      await this.queueSessionPersist(entry, final.status === 'completed' ? 'idle' : 'failed', null)
      updates.end()
      stderr.end()
      return {
        ...final,
        responsePreview: final.responsePreview ?? turn.response.value,
        partialOutputAvailable: final.partialOutputAvailable ?? Boolean(turn.response.value),
      }
    } catch (error) {
      if (isCanceled()) {
        await this.closeSession(entry)
        updates.end()
        stderr.end()
        return { status: 'canceled', errorSummary: cancelReason(), responsePreview: turn.response.value, partialOutputAvailable: Boolean(turn.response.value) }
      }
      entry.active = undefined
      entry.activeRunId = undefined
      await this.queueSessionPersist(entry, 'failed', null)
      updates.fail(error)
      stderr.fail(error)
      await this.closeSession(entry)
      throw error
    }
  }

  /** Close every persistent process owned by this executor during HMR. */
  async dispose(): Promise<void> {
    await Promise.all([...this.sessions.values()].map(entry => this.closeSession(entry)))
    this.sessions.clear()
  }

  private async getOrCreateSession(
    run: PreparedRun,
  ): Promise<PersistentSessionEntry> {
    const key = `${run.accountId}:${run.ownerSessionId}`
    const existing = this.sessions.get(key)
    if (existing !== undefined && !['closed', 'failed'].includes(existing.broker.snapshot().state)) return existing
    if (existing !== undefined) this.sessions.delete(key)
    const account = this.store.getAccount(run.accountId)
    if (account === undefined) throw new Error(`unknown Antigravity account ${run.accountId}`)
    const auth = await resolveProcessAuth(account, this.credentials)
    if (auth.kind === 'external-worker') {
      throw new Error(`account ${account.id} requires trusted external worker ${auth.workerRef}; no local worker launcher is configured`)
    }
    const env = buildAgyProcessEnvironment(auth)
    const executable = await this.subprocess.resolveExecutable('agy', env)
    const persisted = this.store.listAgySessionsForRecovery()
      .filter(session => session.ownerSessionId === run.ownerSessionId && session.accountId === run.accountId)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0]
    const sessionId = persisted?.id ?? AgySessionId(`agy-${createHash('sha256').update(key).digest('hex').slice(0, 24)}`)
    const holder: { entry?: PersistentSessionEntry } = {}
    const broker = new AgySessionBroker(
      spec => this.subprocess.spawn(spec),
      {
        sessionId,
        argv: [executable],
        cwd: run.cwd,
        env,
        graceMs: this.graceMs,
        ...(persisted?.conversationId === undefined ? {} : { conversationId: persisted.conversationId }),
        onEvent: (event) => {
          const active = holder.entry?.active
          if (active === undefined) return
          const update = parseAgyLine(JSON.stringify(event), active.response.value, active.persistToolPayloads(), active.subagentCount)
          if (update === undefined) return
          if (typeof update.stateDelta?.subagentCount === 'number') active.subagentCount = update.stateDelta.subagentCount
          if (update.responsePreview !== undefined) active.response.value = update.responsePreview
          if (update.terminalStatus !== undefined) {
            active.terminal.value = {
              status: update.terminalStatus,
              responsePreview: update.responsePreview ?? active.response.value,
              partialOutputAvailable: Boolean(update.responsePreview ?? active.response.value),
            }
          }
          active.updates.push(update)
        },
        onStderr: (text) => { holder.entry?.active?.stderr.push(text) },
        onState: (state) => {
          const current = holder.entry
          if (current === undefined) return
          void this.queueSessionPersist(current, state).catch((error: unknown) => {
            current.active?.updates.fail(error)
            void current.broker.terminate(toError(error))
          })
        },
        onProtocolError: (error) => { holder.entry?.active?.updates.fail(error) },
      },
    )
    const entry: PersistentSessionEntry = {
      key,
      sessionId,
      ownerSessionId: run.ownerSessionId,
      accountId: run.accountId,
      broker,
      active: undefined,
      activeRunId: undefined,
      ...(persisted === undefined ? {} : { persisted }),
      persistenceTail: Promise.resolve(),
    }
    holder.entry = entry
    this.sessions.set(key, entry)
    return entry
  }

  private queueSessionPersist(entry: PersistentSessionEntry, state?: AgySessionState, activeRunId?: RunId | null): Promise<void> {
    entry.persistenceTail = entry.persistenceTail.then(async () => {
      const snapshot = entry.broker.snapshot()
      const now = new Date().toISOString()
      const selectedRunId = activeRunId === undefined ? entry.activeRunId : activeRunId
      const record: AgySessionRecord = {
        id: entry.sessionId,
        ownerSessionId: entry.ownerSessionId,
        accountId: entry.accountId,
        ...(snapshot.conversationId === null ? {} : { conversationId: snapshot.conversationId }),
        status: state ?? snapshot.state,
        ...(selectedRunId === undefined || selectedRunId === null ? {} : { activeRunId: selectedRunId }),
        createdAt: entry.persisted?.createdAt ?? now,
        updatedAt: now,
      }
      await this.store.putAgySession(record)
      entry.persisted = record
    })
    return entry.persistenceTail
  }

  private async closeSession(entry: PersistentSessionEntry): Promise<void> {
    this.sessions.delete(entry.key)
    entry.active = undefined
    entry.activeRunId = undefined
    await entry.broker.terminate(new Error('AGY session released'))
    await this.queueSessionPersist(entry, 'closed')
  }
}

/** Run the official standalone `/usage` command for display-only quota text. */
export async function runOfficialUsage(
  subprocess: SubprocessRuntime,
  credentials: CredentialProvider,
  store: AntigravityDomainStore,
  accountId: PreparedRun['accountId'],
  cwd = process.cwd(),
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const account = store.getAccount(accountId)
  if (account === undefined) throw new Error(`unknown Antigravity account ${accountId}`)
  const auth = await resolveProcessAuth(account, credentials)
  if (auth.kind === 'external-worker') {
    throw new Error(`account ${account.id} requires trusted external worker ${auth.workerRef}; usage is unavailable locally`)
  }
  const env = buildAgyProcessEnvironment(auth)
  const executable = await subprocess.resolveExecutable('agy', env)
  const child = subprocess.spawn({
    argv: [executable, '/usage'],
    cwd,
    env,
    graceMs: 5_000,
    stdio: { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' },
  })
  const stdout = readStreamText(child.stdout)
  const stderr = readStreamText(child.stderr)
  try {
    const [outcome, stdoutText, stderrText] = await Promise.all([child.done, stdout, stderr])
    return {
      exitCode: outcome.exitCode ?? 1,
      stdout: stdoutText,
      stderr: stderrText,
    }
  } catch (error) {
    child.terminate()
    await Promise.allSettled([child.done, stdout, stderr])
    throw error
  }
}

export function parseAgyLine(line: string, response: string, persistToolPayloads = false, subagentCount = 0): RunExecutionUpdate | undefined {
  let value: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(line)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return { event: { kind: 'diagnostic', type: 'unparsed', payload: { text: line } } }
    value = parsed as Record<string, unknown>
  } catch {
    return { event: { kind: 'diagnostic', type: 'unparsed', payload: { text: line } } }
  }
  if (value.event === 'init') {
    const conversationId = typeof value.conversation_id === 'string' ? value.conversation_id : undefined
    return { event: { kind: 'lifecycle', type: 'agy-init', payload: { ...(conversationId === undefined ? {} : { conversationId }) } }, stateDelta: conversationId === undefined ? {} : { conversationId } }
  }
  if (value.event === 'step_update') {
    const step = value.step_update && typeof value.step_update === 'object' ? value.step_update as Record<string, unknown> : {}
    const delta = typeof step.text_delta === 'string' ? response + step.text_delta : response
    const tool = typeof step.tool_name === 'string' ? step.tool_name : undefined
    return {
      event: {
        kind: step.state === 'DONE' && tool !== undefined ? 'tool-end' : 'diagnostic',
        type: 'step-update',
        payload: { step: stepPayload(step, persistToolPayloads) },
      },
      stateDelta: {
        ...(delta === response ? {} : { responsePreview: delta.slice(0, 4_000), partialOutputAvailable: true }),
        ...(tool === undefined ? {} : { lastToolName: tool, toolStepCount: Number(step.step_index ?? 0) + 1 }),
      },
      ...(delta === response ? {} : { responsePreview: delta }),
    }
  }
  if (value.event === 'subagent_update' || value.event === 'subagent_info') {
    const info = value.subagent_info && typeof value.subagent_info === 'object' ? value.subagent_info as Record<string, unknown> : {}
    return {
      event: { kind: 'tool-start', type: 'subagent', payload: { subagent: subagentPayload(info, persistToolPayloads) } },
      stateDelta: { subagentCount: subagentCount + 1 },
    }
  }
  if (value.event === 'decision_required' || value.event === 'permission_request' || value.event === 'approval_request') {
    const text = externalText(value.question ?? value.prompt ?? value.message ?? value.text) ?? 'AGY requires an owner decision.'
    return {
      event: { kind: 'decision-required', type: 'decision-required', payload: { notice: text.slice(0, 4_000) } },
      decisionRequired: text.slice(0, 4_000),
    }
  }
  if (value.event === 'result') {
    const result = value.result && typeof value.result === 'object' ? value.result as Record<string, unknown> : {}
    const resultText = typeof result.response === 'string' ? result.response : response
    const resultStatus = typeof result.status === 'string' ? result.status : 'unknown'
    const resultError = externalText(result.error)
    const failed = resultStatus.toUpperCase() === 'ERROR' || resultError !== undefined
    const usage = parseUsageTokens(result.usage)
    return {
      event: {
        kind: 'usage',
        type: failed ? 'failed' : 'completed',
        payload: { status: resultStatus, ...(usage === undefined ? {} : { usage }) },
      },
      terminalStatus: failed ? 'failed' : 'completed',
      stateDelta: {
        ...(resultText ? { responsePreview: resultText, partialOutputAvailable: true } : {}),
        ...(resultError === undefined ? {} : { errorSummary: resultError.slice(0, 4_000) }),
        ...(usage === undefined ? {} : { usageTokens: usage }),
      },
      ...(resultText ? { responsePreview: resultText } : {}),
    }
  }
  return { event: { kind: 'diagnostic', type: 'agy-event', payload: { event: value.event ?? 'unknown' } } }
}

/** Parse the official result usage object; malformed accounting yields undefined. */
export function parseUsageTokens(usage: unknown): UsageTokens | undefined {
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined
  const record = usage as Record<string, unknown>
  const numbers: number[] = []
  for (const field of ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'] as const) {
    const value = record[field]
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined
    numbers.push(value)
  }
  return {
    inputTokens: numbers[0]!,
    outputTokens: numbers[1]!,
    thinkingTokens: numbers[2]!,
    cacheReadTokens: numbers[3]!,
    totalTokens: numbers[4]!,
  }
}

/** Minimal async queue for process streams. */
class AsyncQueue<T> implements AsyncIterable<T> {
  private values: T[] = []
  private waiters: Array<(result: IteratorResult<T>) => void> = []
  private ended = false
  private failure: unknown

  push(value: T): void {
    const waiter = this.waiters.shift()
    if (waiter !== undefined) waiter({ done: false, value })
    else this.values.push(value)
  }
  end(): void {
    this.ended = true
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()
      if (waiter === undefined) break
      waiter({ done: true, value: undefined })
    }
  }
  fail(error: unknown): void { this.failure = toError(error); this.end() }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.values.length > 0) {
        const value = this.values.shift()
        if (value === undefined) throw new Error('async queue value disappeared')
        yield value
        continue
      }
      if (this.failure !== undefined) throw toError(this.failure)
      if (this.ended) return
      const result = await new Promise<IteratorResult<T>>(resolve => this.waiters.push(resolve))
      if (result.done) return
      yield result.value
    }
  }
}

function outcomeFromReceipt(result: unknown, response: string): RunExecutionOutcome {
  const record = result !== null && typeof result === 'object' && !Array.isArray(result)
    ? result as Record<string, unknown>
    : {}
  const error = externalText(record.error)
  const status = typeof record.status === 'string' ? record.status.toUpperCase() : ''
  const failed = error !== undefined || status === 'ERROR' || status === 'FAILED'
  return {
    status: failed ? 'failed' : 'completed',
    ...(error === undefined ? {} : { errorSummary: error.slice(0, 4_000) }),
    ...(response.length === 0 ? {} : { responsePreview: response, partialOutputAvailable: true }),
  }
}

function externalText(value: unknown): string | undefined {
  if (value === undefined || value === null || value === false) return undefined
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value)
  try {
    const encoded = JSON.stringify(value)
    return typeof encoded === 'string' ? encoded : 'unknown AGY error'
  } catch {
    return 'unserializable AGY error'
  }
}

async function readStreamText(stream: Readable | undefined): Promise<string> {
  if (stream === undefined) return ''
  let text = ''
  for await (const chunk of stream) text += String(chunk)
  return text
}

/** Await a piped stream's natural close so `Promise.all` cannot race past it. */
function readStreamClosed(stream: Readable | undefined): Promise<void> {
  if (stream === undefined) return Promise.resolve()
  return new Promise((resolve) => { stream.once('close', resolve) })
}

function stepPayload(step: Record<string, unknown>, persistToolPayloads: boolean): Record<string, unknown> {
  if (persistToolPayloads) return { ...step }
  const state = typeof step.state === 'string' ? step.state : undefined
  const toolName = typeof step.tool_name === 'string' ? step.tool_name : undefined
  const stepIndex = typeof step.step_index === 'number' && Number.isSafeInteger(step.step_index)
    ? step.step_index
    : undefined
  return {
    ...(state === undefined ? {} : { state }),
    ...(toolName === undefined ? {} : { toolName }),
    ...(stepIndex === undefined ? {} : { stepIndex }),
  }
}

/** Child-trajectory correlation ids are not credential-shaped and are always kept. */
function subagentPayload(info: Record<string, unknown>, persistToolPayloads: boolean): Record<string, unknown> {
  if (persistToolPayloads) return { ...info }
  const conversationId = typeof info.conversation_id === 'string' ? info.conversation_id : undefined
  const logUri = typeof info.log_uri === 'string' ? info.log_uri : undefined
  const name = typeof info.name === 'string' ? info.name : undefined
  return {
    ...(conversationId === undefined ? {} : { conversationId }),
    ...(logUri === undefined ? {} : { logUri }),
    ...(name === undefined ? {} : { name }),
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error('unknown AGY process failure')
}

function errorMessage(error: unknown): string { return toError(error).message }
