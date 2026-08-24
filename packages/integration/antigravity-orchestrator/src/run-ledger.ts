/**
 * Per-run in-memory ledger backed by a durable normalized-event sink.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/run-ledger
 */

import type { RunId } from './types.ts'
import { runEventId } from './domain/ids.ts'
import { applyRunEvent, isTerminalRunStatus, replayRunEvents } from './domain/reducer.ts'
import { runEventRecord, type RunEventRecord, type RunRecord } from './domain/spec.ts'

/** Durable boundary implemented by AntigravityDomainStore. */
export interface RunEventSink {
  /** Persist event first and the rebuildable run projection second. */
  appendRunEvent(event: RunEventRecord, nextRun: RunRecord): Promise<void>
}

/** Seed fields carried by the first authoritative event. */
export type RunSeed = Omit<RunRecord, 'eventSeq' | 'updatedAt'>

/** Input for one normalized event after run initialization. */
export interface RunEventInput {
  readonly kind: RunEventRecord['kind']
  readonly type: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly time?: string
}

/** Options for one lifecycle transition. */
export interface RunTransitionOptions {
  readonly source: string
  readonly time?: string
  readonly type?: string
  readonly payload?: Readonly<Record<string, unknown>>
  readonly stateDelta?: Readonly<Record<string, unknown>>
}

/** Result of one lifecycle transition attempt. */
export interface RunTransitionResult {
  readonly changed: boolean
  readonly run: RunRecord
  readonly reason?: 'same-state' | 'terminal-first-wins'
  readonly event?: RunEventRecord
}

/** Result of a bounded wait. */
export interface RunWaitResult {
  readonly reason: 'event' | 'terminal' | 'timeout'
  readonly eventSeq: number
}

interface Waiter {
  readonly sinceEvent: number
  readonly resolve: (value: RunWaitResult) => void
  readonly reject: (error: Error) => void
}

const DEFAULT_MAX_EVENTS = 2_000
const DEFAULT_MAX_WAIT_MS = 600_000

/**
 * One live run ledger. Commits are serialized. Store durability completes
 * before the in-memory snapshot changes or any waiter/listener is notified.
 */
export class RunLedger {
  private current?: RunRecord
  private readonly events: RunEventRecord[] = []
  private readonly waiters = new Set<Waiter>()
  private readonly listeners = new Set<(event: RunEventRecord) => void>()
  private operationTail: Promise<void> = Promise.resolve()
  private pendingWrites = 0
  private persistenceError?: Error
  private closed = false

  private constructor(
    readonly runId: RunId,
    private readonly sink: RunEventSink,
    private readonly maxEvents: number,
    private readonly maxWaitMs: number,
    private readonly now: () => string,
    private readonly onListenerError?: (error: unknown) => void,
  ) {}

  /** Create a new ledger by durably committing its initial event. */
  static async create(options: {
    readonly seed: RunSeed
    readonly sink: RunEventSink
    readonly maxEvents?: number
    readonly maxWaitMs?: number
    readonly now?: () => string
    readonly onListenerError?: (error: unknown) => void
    readonly initialPayload?: Readonly<Record<string, unknown>>
  }): Promise<RunLedger> {
    const ledger = new RunLedger(
      options.seed.id,
      options.sink,
      normalizePositiveInteger(options.maxEvents, DEFAULT_MAX_EVENTS, 'maxEvents'),
      normalizePositiveInteger(options.maxWaitMs, DEFAULT_MAX_WAIT_MS, 'maxWaitMs'),
      options.now ?? (() => new Date().toISOString()),
      options.onListenerError,
    )
    const { id: _id, ...stateDelta } = options.seed
    await ledger.commitInitial({
      kind: 'lifecycle',
      type: 'prepared',
      payload: options.initialPayload ?? {},
    }, stateDelta)
    return ledger
  }

  /** Reopen a ledger from an already reconciled projection and event stream. */
  static open(options: {
    readonly run: RunRecord
    readonly events: readonly RunEventRecord[]
    readonly sink: RunEventSink
    readonly maxEvents?: number
    readonly maxWaitMs?: number
    readonly now?: () => string
    readonly onListenerError?: (error: unknown) => void
  }): RunLedger {
    const rebuilt = replayRunEvents(options.events)
    if (rebuilt === undefined || JSON.stringify(rebuilt) !== JSON.stringify(options.run)) {
      throw new Error(`run ${options.run.id} cannot open from a mismatched event projection`)
    }
    const ledger = new RunLedger(
      options.run.id,
      options.sink,
      normalizePositiveInteger(options.maxEvents, DEFAULT_MAX_EVENTS, 'maxEvents'),
      normalizePositiveInteger(options.maxWaitMs, DEFAULT_MAX_WAIT_MS, 'maxWaitMs'),
      options.now ?? (() => new Date().toISOString()),
      options.onListenerError,
    )
    ledger.current = freezeRun(options.run)
    ledger.events.push(...options.events.slice(-ledger.maxEvents).map(freezeEvent))
    return ledger
  }

  /** Current immutable projection clone. */
  snapshot(): RunRecord {
    return structuredClone(this.requireRun())
  }

  /** Most recent immutable events. */
  recent(limit = 100): readonly RunEventRecord[] {
    const count = Math.max(0, Math.min(Math.trunc(limit), this.maxEvents))
    if (count === 0) return []
    return this.events.slice(-count)
  }

  /** Commit a non-lifecycle normalized event. */
  record(input: RunEventInput, stateDelta: Readonly<Record<string, unknown>> = {}): Promise<RunEventRecord> {
    return this.enqueue(() => this.commitNow(input, stateDelta))
  }

  /**
   * Commit one lifecycle transition. Concurrent terminal claims are serialized;
   * the first terminal is durable and later claims become diagnostics.
   */
  transition(status: RunRecord['status'], options: RunTransitionOptions): Promise<RunTransitionResult> {
    return this.enqueue(async () => {
      const current = this.requireRun()
      if (current.status === status) return { changed: false, run: this.snapshot(), reason: 'same-state' }
      if (isTerminalRunStatus(current.status)) {
        const event = await this.commitNow({
          kind: 'diagnostic',
          type: 'terminal-transition-ignored',
          ...(options.time === undefined ? {} : { time: options.time }),
          payload: {
            attemptedStatus: status,
            attemptedSource: options.source,
            winningStatus: current.status,
          },
        }, {})
        return { changed: false, run: this.snapshot(), reason: 'terminal-first-wins', event }
      }

      const outcomeClass = terminalOutcome(status, Boolean(options.stateDelta?.partialOutputAvailable))
      const event = await this.commitNow({
        kind: isTerminalRunStatus(status) ? 'result' : 'lifecycle',
        type: options.type ?? status,
        ...(options.time === undefined ? {} : { time: options.time }),
        payload: { source: options.source, ...(options.payload ?? {}) },
      }, {
        ...(options.stateDelta ?? {}),
        status,
        outcomeClass,
        ...(isTerminalRunStatus(status) ? { endedAt: options.time ?? this.now() } : {}),
      })
      return { changed: true, run: this.snapshot(), event }
    })
  }

  /** Wait for a newer durable event, terminal state, timeout, or abort. */
  wait(options: { readonly sinceEvent?: number; readonly timeoutMs?: number; readonly signal?: AbortSignal } = {}): Promise<RunWaitResult> {
    const run = this.requireRun()
    const sinceEvent = normalizeCursor(options.sinceEvent)
    const timeoutMs = Math.min(normalizePositiveInteger(options.timeoutMs, 30_000, 'timeoutMs'), this.maxWaitMs)
    if (run.eventSeq > sinceEvent || isTerminalRunStatus(run.status)) {
      return Promise.resolve({
        reason: isTerminalRunStatus(run.status) ? 'terminal' : 'event',
        eventSeq: run.eventSeq,
      })
    }
    if (this.closed) return Promise.reject(new Error('Antigravity run ledger is closed'))
    if (options.signal?.aborted === true) {
      return Promise.reject(toError(options.signal.reason ?? abortError(), 'Antigravity run wait aborted'))
    }

    return new Promise((resolve, reject) => {
      const onAbort = () => {
        waiter.reject(toError(options.signal?.reason ?? abortError(), 'Antigravity run wait aborted'))
      }
      const cleanup = () => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
        options.signal?.removeEventListener('abort', onAbort)
      }
      const waiter: Waiter = {
        sinceEvent,
        resolve: (value) => { cleanup(); resolve(value) },
        reject: (error) => { cleanup(); reject(error) },
      }
      const timer = setTimeout(() => {
        waiter.resolve({ reason: 'timeout', eventSeq: this.requireRun().eventSeq })
      }, timeoutMs)
      timer.unref()
      this.waiters.add(waiter)
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  /** Subscribe after optional bounded replay. */
  subscribe(listener: (event: RunEventRecord) => void, replay = 0): () => void {
    this.assertAvailable()
    for (const event of this.recent(replay)) listener(event)
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Await every queued durable write and surface a stored write failure. */
  async flush(): Promise<void> {
    await this.operationTail
    if (this.persistenceError !== undefined) throw this.persistenceError
  }

  /** Reject waiters and drain all writes. */
  async close(reason: Error = new Error('Antigravity run ledger closed')): Promise<void> {
    if (this.closed) return this.flush()
    this.closed = true
    for (const waiter of [...this.waiters]) waiter.reject(reason)
    this.waiters.clear()
    this.listeners.clear()
    await this.flush()
  }

  /** Resource counts used by HMR tests and diagnostics. */
  resourceCounts(): { waiters: number; listeners: number; pendingWrites: number } {
    return {
      waiters: this.waiters.size,
      listeners: this.listeners.size,
      pendingWrites: this.pendingWrites,
    }
  }

  private async commitInitial(input: RunEventInput, stateDelta: Readonly<Record<string, unknown>>): Promise<void> {
    const event = runEventRecord.parse({
      id: runEventId(this.runId, 1),
      runId: this.runId,
      seq: 1,
      time: input.time ?? this.now(),
      kind: input.kind,
      type: input.type,
      payload: input.payload ?? {},
      stateDelta,
    })
    const next = freezeRun(applyRunEvent(undefined, event))
    await this.persist(event, next)
    this.current = next
    this.events.push(freezeEvent(event))
  }

  private async commitNow(input: RunEventInput, stateDelta: Readonly<Record<string, unknown>>): Promise<RunEventRecord> {
    for (const forbidden of ['id', 'eventSeq', 'updatedAt']) {
      if (Object.hasOwn(stateDelta, forbidden)) throw new Error(`run state delta cannot set ${forbidden}`)
    }
    const current = this.requireRun()
    const seq = current.eventSeq + 1
    const event = freezeEvent(runEventRecord.parse({
      id: runEventId(this.runId, seq),
      runId: this.runId,
      seq,
      time: input.time ?? this.now(),
      kind: input.kind,
      type: input.type,
      payload: input.payload ?? {},
      stateDelta,
    }))
    const next = freezeRun(applyRunEvent(current, event))
    await this.persist(event, next)

    this.current = next
    this.events.push(event)
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents)
    this.publish(event)
    return event
  }

  private async persist(event: RunEventRecord, next: RunRecord): Promise<void> {
    this.pendingWrites += 1
    try {
      await this.sink.appendRunEvent(event, next)
    } catch (error) {
      this.persistenceError = error instanceof Error ? error : new Error(String(error))
      throw this.persistenceError
    } finally {
      this.pendingWrites -= 1
    }
  }

  private publish(event: RunEventRecord): void {
    const run = this.requireRun()
    for (const waiter of [...this.waiters]) {
      if (event.seq > waiter.sinceEvent || isTerminalRunStatus(run.status)) {
        waiter.resolve({
          reason: isTerminalRunStatus(run.status) ? 'terminal' : 'event',
          eventSeq: event.seq,
        })
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        this.onListenerError?.(error)
      }
    }
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    try {
      this.assertAvailable()
    } catch (error) {
      return Promise.reject(toError(error, 'Antigravity run operation rejected'))
    }
    const result = this.operationTail.then(async () => {
      this.assertPersistenceHealthy()
      return operation()
    })
    this.operationTail = result.then(() => {}, () => {})
    return result
  }

  private assertAvailable(): void {
    if (this.closed) throw new Error('Antigravity run ledger is closed')
    this.assertPersistenceHealthy()
  }

  private assertPersistenceHealthy(): void {
    if (this.persistenceError !== undefined) {
      throw new Error('Antigravity run ledger is unavailable after a persistence failure', { cause: this.persistenceError })
    }
  }

  private requireRun(): RunRecord {
    if (this.current === undefined) throw new Error('Antigravity run ledger is not initialized')
    return this.current
  }
}

function terminalOutcome(status: RunRecord['status'], partialOutput: boolean): RunRecord['outcomeClass'] {
  switch (status) {
    case 'starting':
    case 'running':
    case 'canceling':
      return 'pending'
    case 'completed':
      return 'success'
    case 'failed':
      return partialOutput ? 'failed-with-output' : 'failed'
    case 'canceled':
      return 'canceled'
    case 'orphaned':
      return 'orphaned'
  }
}

function freezeRun(run: RunRecord): RunRecord {
  return Object.freeze({ ...run, artifactIds: Object.freeze([...run.artifactIds]) })
}

function freezeEvent(event: RunEventRecord): RunEventRecord {
  return Object.freeze({
    ...event,
    payload: Object.freeze({ ...event.payload }),
    stateDelta: Object.freeze({ ...event.stateDelta }),
  })
}

function normalizeCursor(value: number | undefined): number {
  const cursor = value ?? 0
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new TypeError('sinceEvent must be a non-negative safe integer')
  return cursor
}

function normalizePositiveInteger(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback
  if (!Number.isSafeInteger(result) || result <= 0) throw new TypeError(`${name} must be a positive safe integer`)
  return result
}

function abortError(): Error {
  const error = new Error('operation aborted')
  error.name = 'AbortError'
  return error
}

function toError(error: unknown, fallback: string): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  return new Error(fallback)
}
