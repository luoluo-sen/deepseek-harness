/**
 * Store-backed run lifecycle manager with an injected AGY process executor.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/run-manager
 */

import { createHash, randomUUID } from 'node:crypto'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type { AccountId, RunId } from './types.ts'
import { RunId as toRunId } from './domain/ids.ts'
import { isTerminalRunStatus } from './domain/reducer.ts'
import type { RunRecord } from './domain/spec.ts'
import type { AntigravityDomainStore } from './domain/store.ts'
import { RunLedger, type RunEventInput, type RunSeed } from './run-ledger.ts'
import { sanitizePrompt } from './security.ts'

/** Immutable request accepted before a Jobs producer starts. */
export interface PrepareRunRequest {
  readonly ownerSessionId: SessionId
  readonly accountId: AccountId
  readonly task: string
  readonly cwd: string
  readonly taskLabel?: string
  /** `persistent` keeps a conversational process; `oneshot` runs a single headless turn. */
  readonly executionMode?: 'persistent' | 'oneshot'
}

/** Prepared identity and process request. Preparation has no process side effects. */
export interface PreparedRun {
  readonly id: RunId
  readonly ownerSessionId: SessionId
  readonly accountId: AccountId
  readonly task: string
  readonly taskLabel: string
  readonly taskHash: string
  readonly cwd: string
  readonly preparedAt: string
  readonly executionMode: 'persistent' | 'oneshot'
}

/** One normalized update produced from official AGY stream-json output. */
export interface RunExecutionUpdate {
  readonly event: RunEventInput
  readonly stateDelta?: Readonly<Record<string, unknown>>
  readonly terminalStatus?: Extract<RunRecord['status'], 'completed' | 'failed'>
  readonly responsePreview?: string
  readonly decisionRequired?: string
}

/** Final process-tree outcome after output streams and cleanup settle. */
export interface RunExecutionOutcome {
  readonly status: Extract<RunRecord['status'], 'completed' | 'failed' | 'canceled'>
  readonly responsePreview?: string
  readonly errorSummary?: string
  readonly partialOutputAvailable?: boolean
}

/** Live process execution owned by the injected executor. */
export interface RunExecution {
  readonly updates: AsyncIterable<RunExecutionUpdate>
  readonly stderr?: AsyncIterable<string>
  readonly done: Promise<RunExecutionOutcome>
  cancel(reason?: string): void
}

/** Process implementation injected into the manager. */
export interface RunExecutor {
  start(run: PreparedRun): RunExecution
  dispose?(): Promise<void>
}

/** Public lifecycle handle for one newly started run. */
export interface ManagedRun {
  readonly id: RunId
  readonly ready: Promise<RunRecord>
  readonly done: Promise<RunRecord>
  snapshot(): RunRecord | undefined
  linkJob(jobId: JobId): Promise<RunRecord>
  cancel(reason?: string): Promise<void>
}

interface LiveRun {
  readonly prepared: PreparedRun
  readonly ready: Promise<RunRecord>
  ledger?: RunLedger
  execution?: RunExecution
  cancelRequested?: string
  readonly done: Promise<RunRecord>
}

const ACTIVE_STATUSES = new Set<RunRecord['status']>(['starting', 'running', 'canceling'])

/**
 * Run lifecycle owner. Durable recovery reads only Store projections/events;
 * raw stderr remains bounded in memory and is never a second durable log.
 */
export class RunManager {
  private readonly ledgers = new Map<RunId, RunLedger>()
  private readonly live = new Map<RunId, LiveRun>()
  private readonly stderrTails = new Map<RunId, string>()
  private disposed = false

  private constructor(
    private readonly store: AntigravityDomainStore,
    private readonly executor: RunExecutor,
    private readonly stderrTailChars: number,
    private readonly now: () => string,
    private readonly newRunId: () => RunId,
    private readonly onUpdate?: (runId: RunId, update: RunExecutionUpdate, eventSeq: number) => void,
  ) {}

  /** Open from durable Store state and mark interrupted active runs orphaned. */
  static async open(options: {
    readonly store: AntigravityDomainStore
    readonly executor: RunExecutor
    readonly stderrTailChars?: number
    readonly now?: () => string
    readonly newRunId?: () => RunId
    readonly onUpdate?: (runId: RunId, update: RunExecutionUpdate, eventSeq: number) => void
  }): Promise<RunManager> {
    const manager = new RunManager(
      options.store,
      options.executor,
      positiveInteger(options.stderrTailChars, 128_000, 'stderrTailChars'),
      options.now ?? (() => new Date().toISOString()),
      options.newRunId ?? (() => toRunId(randomUUID())),
      options.onUpdate,
    )
    await manager.recover()
    return manager
  }

  /** Validate and freeze a process-free run request. */
  prepare(request: PrepareRunRequest): PreparedRun {
    this.assertOpen()
    const task = request.task.trim()
    if (task.length === 0) throw new TypeError('Antigravity task must be non-empty')
    if (request.cwd.trim().length === 0) throw new TypeError('Antigravity cwd must be non-empty')
    return Object.freeze({
      id: this.newRunId(),
      ownerSessionId: request.ownerSessionId,
      accountId: request.accountId,
      task,
      taskLabel: request.taskLabel?.trim() || boundedText(task, 160),
      taskHash: createHash('sha256').update(task, 'utf8').digest('hex'),
      cwd: request.cwd,
      preparedAt: this.now(),
      executionMode: request.executionMode ?? 'persistent',
    })
  }

  /**
   * Start after the caller's Jobs preflight. Returns synchronously so it can
   * be invoked inside `jobs.start().run`; AGY starts only after the initial
   * event is durable.
   */
  startPrepared(prepared: PreparedRun): ManagedRun {
    this.assertOpen()
    if (this.live.has(prepared.id) || this.ledgers.has(prepared.id)) {
      throw new Error(`Antigravity run ${prepared.id} already exists`)
    }

    let resolveReady!: (run: RunRecord) => void
    let rejectReady!: (error: unknown) => void
    const ready = new Promise<RunRecord>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
    const slot = {} as LiveRun
    const done = this.initializeAndExecute(prepared, slot, resolveReady, rejectReady)
    Object.assign(slot, { prepared, ready, done })
    this.live.set(prepared.id, slot)

    return {
      id: prepared.id,
      ready,
      done,
      snapshot: () => this.ledgers.get(prepared.id)?.snapshot(),
      linkJob: jobId => this.linkJob(prepared.id, jobId),
      cancel: reason => this.cancel(prepared.id, reason),
    }
  }

  /** Read one durable run through its owner fence. */
  getRun(id: RunId, ownerSessionId: SessionId): RunRecord | undefined {
    return this.store.getRunForOwner(id, ownerSessionId)
  }

  /** Owner-filtered durable run list. */
  listRuns(ownerSessionId: SessionId): RunRecord[] {
    return this.store.listRunsForOwner(ownerSessionId)
  }

  /** Mark selected terminal Runs observed through authoritative diagnostic events. */
  async markTerminalObserved(ownerSessionId: SessionId, ids: readonly RunId[]): Promise<void> {
    for (const id of ids) {
      const run = this.store.getRunForOwner(id, ownerSessionId)
      if (run === undefined || !isTerminalRunStatus(run.status) || run.terminalObservedByParent) continue
      const ledger = this.ledgers.get(id)
      if (ledger === undefined) throw new Error('missing recovered ledger for Antigravity run ' + id)
      await ledger.record({
        kind: 'diagnostic',
        type: 'terminal-observed-by-parent',
        payload: {},
      }, { terminalObservedByParent: true })
    }
  }

  /** In-memory stderr tail for a currently managed run. */
  stderrTail(id: RunId, ownerSessionId: SessionId): string {
    this.store.getRunForOwner(id, ownerSessionId)
    return this.stderrTails.get(id) ?? ''
  }

  /** Request idempotent cancellation and wait only for the transition write. */
  async cancel(id: RunId, reason = 'canceled by owner'): Promise<void> {
    const slot = this.live.get(id)
    if (slot === undefined) {
      const ledger = this.ledgers.get(id)
      if (ledger === undefined || isTerminalRunStatus(ledger.snapshot().status)) return
      throw new Error(`Antigravity run ${id} is active without an execution owner`)
    }
    slot.cancelRequested ??= reason
    slot.execution?.cancel(reason)
    const ledger = slot.ledger
    if (ledger !== undefined && ledger.snapshot().status === 'running') {
      await ledger.transition('canceling', { source: 'cancel', payload: { reason } })
    }
  }

  /** Link the registry-issued JobId only after jobs.start returns it. */
  async linkJob(id: RunId, jobId: JobId): Promise<RunRecord> {
    const slot = this.live.get(id)
    if (slot !== undefined) await slot.ready
    const ledger = this.ledgers.get(id)
    if (ledger === undefined) throw new Error('unknown Antigravity run ' + id)
    const current = ledger.snapshot()
    if (current.jobId !== undefined) {
      if (current.jobId !== jobId) {
        throw new Error('Antigravity run ' + id + ' is already linked to job ' + current.jobId)
      }
      return current
    }
    await ledger.record({
      kind: 'lifecycle',
      type: 'job-linked',
      payload: { jobId },
    }, { jobId })
    return ledger.snapshot()
  }

  /** Close executions, await settlement, close ledgers, and clear memory. */
  async dispose(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    for (const slot of this.live.values()) {
      slot.cancelRequested ??= 'Antigravity manager disposed'
      slot.execution?.cancel(slot.cancelRequested)
    }
    await Promise.all([...this.live.values()].map(slot => slot.done.catch(() => undefined)))
    await Promise.all([...this.ledgers.values()].map(ledger => ledger.close().catch(() => undefined)))
    await this.executor.dispose?.()
    this.live.clear()
    this.ledgers.clear()
    this.stderrTails.clear()
  }

  /** Diagnostics for HMR/resource tests. */
  resourceCounts(): { runs: number; executions: number; waiters: number; listeners: number; pendingWrites: number } {
    let waiters = 0
    let listeners = 0
    let pendingWrites = 0
    for (const ledger of this.ledgers.values()) {
      const counts = ledger.resourceCounts()
      waiters += counts.waiters
      listeners += counts.listeners
      pendingWrites += counts.pendingWrites
    }
    return { runs: this.ledgers.size, executions: this.live.size, waiters, listeners, pendingWrites }
  }

  private async recover(): Promise<void> {
    for (const run of this.store.listRunsForRecovery()) {
      const events = this.store.listEventsForRecovery(run.id)
      const ledger = RunLedger.open({ run, events, sink: this.store, now: this.now })
      this.ledgers.set(run.id, ledger)
      if (ACTIVE_STATUSES.has(run.status)) {
        await ledger.transition('orphaned', {
          source: 'dsh-restart',
          payload: { previousStatus: run.status },
          stateDelta: { errorSummary: 'DSH restarted before the AGY process lifecycle settled' },
        })
      }
    }
  }

  private async initializeAndExecute(
    prepared: PreparedRun,
    slot: LiveRun,
    resolveReady: (run: RunRecord) => void,
    rejectReady: (error: unknown) => void,
  ): Promise<RunRecord> {
    let executionSettled = true
    try {
      const seed: RunSeed = {
        id: prepared.id,
        ownerSessionId: prepared.ownerSessionId,
        accountId: prepared.accountId,
        taskLabel: prepared.taskLabel,
        taskHash: prepared.taskHash,
        cwd: prepared.cwd,
        status: 'starting',
        outcomeClass: 'pending',
        toolStepCount: 0,
        subagentCount: 0,
        partialOutputAvailable: false,
        artifactIds: [],
        terminalObservedByParent: false,
        startedAt: prepared.preparedAt,
      }
      const ledger = await RunLedger.create({
        seed,
        sink: this.store,
        now: this.now,
        ...(this.store.settings().persistPrompts ? { initialPayload: { prompt: sanitizePrompt(prepared.task) } } : {}),
      })
      slot.ledger = ledger
      this.ledgers.set(prepared.id, ledger)
      resolveReady(ledger.snapshot())

      if (slot.cancelRequested !== undefined) {
        await ledger.transition('canceled', {
          source: 'cancel-before-start',
          payload: { reason: slot.cancelRequested },
        })
        return ledger.snapshot()
      }

      let execution: RunExecution
      try {
        execution = this.executor.start(prepared)
      } catch (error) {
        await ledger.transition('failed', {
          source: 'process-spawn',
          stateDelta: { errorSummary: errorMessage(error) },
        })
        return ledger.snapshot()
      }
      slot.execution = execution
      executionSettled = false
      await ledger.transition('running', { source: 'process-spawn' })
      const updates = this.consumeUpdates(ledger, execution)
      const stderr = this.consumeStderr(prepared.id, execution.stderr)
      let outcome: RunExecutionOutcome
      try {
        outcome = await execution.done
      } catch (error) {
        outcome = { status: 'failed', errorSummary: errorMessage(error) }
      } finally {
        executionSettled = true
      }
      await Promise.all([updates, stderr])

      if (!isTerminalRunStatus(ledger.snapshot().status)) {
        const cancelReason = currentCancelRequest(slot)
        const status = cancelReason === undefined ? outcome.status : 'canceled'
        await ledger.transition(status, {
          source: cancelReason === undefined ? 'process-close' : 'cancel',
          stateDelta: {
            ...(outcome.responsePreview === undefined ? {} : { responsePreview: boundedText(outcome.responsePreview, 4_000) }),
            ...(outcome.errorSummary === undefined ? {} : { errorSummary: boundedText(outcome.errorSummary, 4_000) }),
            partialOutputAvailable: outcome.partialOutputAvailable ?? Boolean(outcome.responsePreview),
          },
        })
      }
      return ledger.snapshot()
    } catch (error) {
      rejectReady(error)
      throw error
    } finally {
      if (slot.execution !== undefined && !executionSettled) {
        slot.execution.cancel('Run manager cleanup after unsettled persistence failure')
      }
      this.live.delete(prepared.id)
    }
  }

  private async consumeUpdates(ledger: RunLedger, execution: RunExecution): Promise<void> {
    try {
      for await (const update of execution.updates) {
        if (update.terminalStatus === undefined) {
          await ledger.record(update.event, update.stateDelta)
        } else {
          await ledger.transition(update.terminalStatus, {
            source: 'agy-result',
            type: update.event.type,
            ...(update.event.payload === undefined ? {} : { payload: update.event.payload }),
            ...(update.event.time === undefined ? {} : { time: update.event.time }),
            ...(update.stateDelta === undefined ? {} : { stateDelta: update.stateDelta }),
          })
        }
        this.onUpdate?.(ledger.runId, update, ledger.snapshot().eventSeq)
      }
    } catch (error) {
      try {
        if (!isTerminalRunStatus(ledger.snapshot().status)) {
          await ledger.transition('failed', {
            source: 'protocol-error',
            type: 'protocol-error',
            stateDelta: { errorSummary: errorMessage(error) },
          })
        }
      } finally {
        execution.cancel('AGY protocol stream failed')
      }
    }
  }

  private async consumeStderr(runId: RunId, stderr: AsyncIterable<string> | undefined): Promise<void> {
    if (stderr === undefined) return
    for await (const chunk of stderr) {
      const current = this.stderrTails.get(runId) ?? ''
      this.stderrTails.set(runId, boundedTail(current + chunk, this.stderrTailChars))
    }
  }

  private assertOpen(): void {
    if (this.disposed) throw new Error('Antigravity run manager is disposed')
  }
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) throw new TypeError(`${name} must be a positive safe integer`)
  return resolved
}

function boundedText(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

function boundedTail(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(value.length - maxChars)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function currentCancelRequest(slot: LiveRun): string | undefined {
  return slot.cancelRequested
}
