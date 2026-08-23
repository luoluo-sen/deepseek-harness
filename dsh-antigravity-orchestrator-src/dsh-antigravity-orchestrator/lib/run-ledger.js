import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { isTerminalRunStatus, reduceRunState } from './run-state.js'

const DEFAULT_WAIT_TIMEOUT_MS = 30_000
const DEFAULT_MAX_WAIT_TIMEOUT_MS = 600_000

const INITIAL_STATE = Object.freeze({
  status: 'starting',
  statusDetail: undefined,
  terminalSource: undefined,
  terminalAt: undefined,
  terminalClaimStatus: '',
  terminalClaimSource: '',
  terminalClaimAt: undefined,
  ownerSessionId: undefined,
  ownerAgentId: undefined,
  parentCwd: undefined,
  allowedRoots: Object.freeze([]),
  taskLabel: '',
  eventSeq: 0,
  lastEventAt: undefined,
  stepCount: 0,
  toolStepCount: 0,
  lastToolName: '',
  conversationId: '',
  partialOutputAvailable: false,
  artifacts: Object.freeze([]),
  outputPath: '',
  partialArtifactPath: '',
  jobId: '',
  terminalObservedByParent: false,
  authRequired: false,
  quotaLimited: false,
  responsePreview: '',
  error: '',
  usage: undefined,
})

export class RunLedger {
  constructor(options) {
    if (!options?.runId) throw new Error('RunLedger requires a runId')
    if (!options?.path) throw new Error('RunLedger requires a path')
    this.runId = String(options.runId)
    this.path = options.path
    this.maxEvents = Math.max(1, Number(options.maxEvents) || 1_000)
    this.maxWaitTimeoutMs = Math.max(1, Number(options.maxWaitTimeoutMs) || DEFAULT_MAX_WAIT_TIMEOUT_MS)
    this.now = options.now ?? (() => new Date().toISOString())
    this.appendFile = options.appendFile ?? fs.appendFile
    this.onEvent = options.onEvent
    this.onWriteError = options.onWriteError
    this.state = freezeState({ ...INITIAL_STATE, ...(options.initialState ?? {}) })
    this.events = [...(options.initialEvents ?? [])].slice(-this.maxEvents).map(Object.freeze)
    this.waiters = new Set()
    this.listeners = new Set()
    this.writeTail = Promise.resolve()
    this.writeError = undefined
    this.pendingWrites = 0
    this.disposed = false
  }

  snapshot() {
    return structuredClone(this.state)
  }

  recent(limit = 100) {
    const count = Math.max(0, Math.min(Number(limit) || 0, this.maxEvents))
    return this.events.slice(-count)
  }

  record(event, stateDelta = {}) {
    for (const key of [
      'status', 'statusDetail', 'terminalSource', 'terminalAt',
      'terminalClaimStatus', 'terminalClaimSource', 'terminalClaimAt',
    ]) {
      if (Object.hasOwn(stateDelta, key)) {
        throw new Error(`run lifecycle field ${key} may change only through RunLedger lifecycle methods`)
      }
    }
    return this.commit(event, stateDelta)
  }

  commit(event, stateDelta = {}) {
    this.assertOpen()
    if (!event?.kind) throw new Error('normalized run event requires a kind')
    const time = event.time ?? this.now()
    const seq = this.state.eventSeq + 1
    const delta = normalizeStateDelta(stateDelta)
    const nextState = freezeState({
      ...this.state,
      ...delta,
      eventSeq: seq,
      lastEventAt: time,
    })
    const normalized = Object.freeze({
      ...event,
      runId: this.runId,
      seq,
      time,
      stateDelta: Object.freeze({ ...delta }),
      status: nextState.status,
      toolStepCount: nextState.toolStepCount,
      ...(nextState.lastToolName ? { lastToolName: nextState.lastToolName } : {}),
      partialOutputAvailable: Boolean(nextState.partialOutputAvailable),
    })
    this.state = nextState
    this.events.push(normalized)
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents)
    this.queueWrite(normalized)
    this.publish(normalized)
    return normalized
  }

  transition(nextStatus, options = {}) {
    this.assertOpen()
    const time = options.time ?? this.now()
    if (isTerminalRunStatus(nextStatus)
      && this.state.terminalClaimSource
      && this.state.terminalClaimSource !== String(options.source || 'unknown')) {
      const event = this.record({
        kind: 'diagnostic',
        type: 'terminal-transition-ignored',
        attemptedStatus: nextStatus,
        attemptedSource: String(options.source || 'unknown'),
        winningStatus: this.state.terminalClaimStatus,
        winningSource: this.state.terminalClaimSource,
        time,
      })
      return { changed: false, state: this.state, event, reason: 'terminal-claim-first-wins' }
    }
    const reduced = reduceRunState(this.state, nextStatus, { ...options, time })
    if (!reduced.changed) {
      if (reduced.reason === 'terminal-first-wins'
        && (nextStatus !== this.state.status || String(options.source || 'unknown') !== this.state.terminalSource)) {
        const event = this.record({
          kind: 'diagnostic',
          type: 'terminal-transition-ignored',
          attemptedStatus: nextStatus,
          attemptedSource: String(options.source || 'unknown'),
          winningStatus: this.state.status,
          winningSource: this.state.terminalSource,
          time,
        })
        return { ...reduced, event }
      }
      return reduced
    }
    const transitionDelta = {
      status: reduced.state.status,
      statusDetail: reduced.state.statusDetail,
      terminalSource: reduced.state.terminalSource,
      terminalAt: reduced.state.terminalAt,
      ...(options.stateDelta ?? {}),
    }
    const event = this.commit({
      kind: 'lifecycle',
      status: nextStatus,
      source: String(options.source || 'unknown'),
      ...(options.detail !== undefined ? { detail: options.detail } : {}),
      ...(options.event ?? {}),
      time,
    }, transitionDelta)
    return { changed: true, state: this.state, event }
  }

  claimTerminal(nextStatus, options = {}) {
    this.assertOpen()
    if (!isTerminalRunStatus(nextStatus)) throw new Error(`terminal claim requires a terminal status, got ${nextStatus}`)
    const source = String(options.source || 'unknown')
    const time = options.time ?? this.now()
    if (isTerminalRunStatus(this.state.status) || this.state.terminalClaimSource) {
      const event = this.record({
        kind: 'diagnostic',
        type: 'terminal-claim-ignored',
        attemptedStatus: nextStatus,
        attemptedSource: source,
        winningStatus: this.state.terminalClaimStatus || this.state.status,
        winningSource: this.state.terminalClaimSource || this.state.terminalSource,
        time,
      })
      return { changed: false, state: this.state, event, reason: 'terminal-claim-first-wins' }
    }
    const event = this.commit({
      kind: 'lifecycle',
      type: 'terminal-claimed',
      proposedStatus: nextStatus,
      source,
      time,
    }, {
      terminalClaimStatus: nextStatus,
      terminalClaimSource: source,
      terminalClaimAt: time,
    })
    return { changed: true, state: this.state, event }
  }

  settleTerminalClaim(source, finalStatus, options = {}) {
    const normalizedSource = String(source || 'unknown')
    if (!this.state.terminalClaimSource) {
      const claimed = this.claimTerminal(finalStatus, { source: normalizedSource, time: options.time })
      if (!claimed.changed) return claimed
    }
    if (this.state.terminalClaimSource !== normalizedSource) {
      return this.transition(finalStatus, { ...options, source: normalizedSource })
    }
    return this.transition(finalStatus, {
      ...options,
      source: normalizedSource,
      stateDelta: {
        terminalClaimStatus: '',
        terminalClaimSource: '',
        terminalClaimAt: null,
        ...(options.stateDelta ?? {}),
      },
    })
  }

  wait(options = {}) {
    const sinceEvent = normalizeCursor(options.sinceEvent)
    const timeoutMs = normalizeTimeout(options.timeoutMs, this.maxWaitTimeoutMs)
    const signal = options.signal
    if (this.state.eventSeq > sinceEvent || isTerminalRunStatus(this.state.status)) {
      return Promise.resolve({
        reason: isTerminalRunStatus(this.state.status) ? 'terminal' : 'event',
        eventSeq: this.state.eventSeq,
      })
    }
    if (this.disposed) return Promise.reject(new Error('Antigravity run ledger disposed'))
    if (signal?.aborted) return Promise.reject(signal.reason ?? abortError())
    return new Promise((resolve, reject) => {
      const waiter = { sinceEvent, resolve: settle, reject: fail }
      const timer = setTimeout(() => settle({ reason: 'timeout', eventSeq: this.state.eventSeq }), timeoutMs)
      timer.unref?.()
      const onAbort = () => fail(signal.reason ?? abortError())
      const cleanup = () => {
        clearTimeout(timer)
        this.waiters.delete(waiter)
        signal?.removeEventListener('abort', onAbort)
      }
      function settle(value) {
        cleanup()
        resolve(value)
      }
      function fail(error) {
        cleanup()
        reject(error)
      }
      this.waiters.add(waiter)
      signal?.addEventListener('abort', onAbort, { once: true })
      if (this.state.eventSeq > sinceEvent || isTerminalRunStatus(this.state.status)) {
        settle({
          reason: isTerminalRunStatus(this.state.status) ? 'terminal' : 'event',
          eventSeq: this.state.eventSeq,
        })
      }
    })
  }

  subscribe(listener, options = {}) {
    this.assertOpen()
    for (const event of this.recent(options.replay ?? 0)) listener(event)
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  async flush() {
    await this.writeTail
    if (this.writeError) throw this.writeError
  }

  async close(error = new Error('Antigravity run ledger closed')) {
    if (this.disposed) return this.flush()
    this.disposed = true
    for (const waiter of [...this.waiters]) waiter.reject(error)
    this.waiters.clear()
    this.listeners.clear()
    await this.flush()
  }

  resourceCounts() {
    return {
      waiters: this.waiters.size,
      listeners: this.listeners.size,
      pendingWrites: this.pendingWrites,
    }
  }

  queueWrite(event) {
    const line = `${JSON.stringify(event)}\n`
    this.pendingWrites += 1
    this.writeTail = this.writeTail.catch(() => {}).then(async () => {
      if (this.writeError) throw this.writeError
      await fs.mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      await this.appendFile(this.path, line, { mode: 0o600 })
    }).finally(() => {
      this.pendingWrites -= 1
    })
    this.writeTail.catch(error => {
      if (this.writeError) return
      this.writeError = error instanceof Error ? error : new Error(String(error))
      this.onWriteError?.(this.writeError)
    })
  }

  publish(event) {
    for (const waiter of [...this.waiters]) {
      if (event.seq > waiter.sinceEvent || isTerminalRunStatus(this.state.status)) {
        waiter.resolve({
          reason: isTerminalRunStatus(this.state.status) ? 'terminal' : 'event',
          eventSeq: event.seq,
        })
      }
    }
    for (const listener of [...this.listeners]) {
      try {
        listener(event)
      } catch (error) {
        this.onEvent?.({ kind: 'listener-error', error })
      }
    }
    this.onEvent?.(event)
  }

  assertOpen() {
    if (this.disposed) throw new Error('Antigravity run ledger disposed')
    if (this.writeError) throw new Error('Antigravity run ledger is unavailable after a write failure', { cause: this.writeError })
  }
}

export async function replayRunLedger(path, options = {}) {
  let text
  try {
    text = await fs.readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT' && options.optional === true) return undefined
    throw error
  }
  let state = freezeState({ ...INITIAL_STATE, ...(options.initialState ?? {}) })
  const events = []
  let runId = options.runId ? String(options.runId) : undefined
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      throw new Error(`invalid run ledger JSON at line ${index + 1}`, { cause: error })
    }
    if (!Number.isSafeInteger(event.seq) || event.seq !== state.eventSeq + 1) {
      throw new Error(`non-monotonic run ledger sequence at line ${index + 1}: expected ${state.eventSeq + 1}, got ${String(event.seq)}`)
    }
    if (!event.runId) throw new Error(`run ledger event at line ${index + 1} has no runId`)
    runId ??= String(event.runId)
    if (String(event.runId) !== runId) throw new Error(`run ledger mixes run ids at line ${index + 1}`)
    const delta = normalizeStateDelta(event.stateDelta ?? {})
    const nextStatus = delta.status ?? state.status
    if (nextStatus !== state.status) {
      const reduced = reduceRunState(state, nextStatus, {
        detail: delta.statusDetail,
        source: delta.terminalSource ?? event.source,
        time: delta.terminalAt ?? event.time,
      })
      if (!reduced.changed) throw new Error(`invalid replayed terminal transition at line ${index + 1}`)
    }
    state = freezeState({
      ...state,
      ...delta,
      eventSeq: event.seq,
      lastEventAt: event.time,
    })
    events.push(Object.freeze(event))
  }
  return { runId, state, events }
}

function freezeState(value) {
  return Object.freeze({
    ...value,
    artifacts: Object.freeze([...(value.artifacts ?? [])]),
    allowedRoots: Object.freeze([...(value.allowedRoots ?? [])]),
  })
}

function normalizeStateDelta(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('run ledger stateDelta must be an object')
  const delta = { ...value }
  delete delta.eventSeq
  delete delta.lastEventAt
  if (delta.artifacts !== undefined) {
    if (!Array.isArray(delta.artifacts)) throw new Error('run ledger artifacts must be an array')
    delta.artifacts = Object.freeze(delta.artifacts.map(String))
  }
  if (delta.allowedRoots !== undefined) {
    if (!Array.isArray(delta.allowedRoots)) throw new Error('run ledger allowedRoots must be an array')
    delta.allowedRoots = Object.freeze(delta.allowedRoots.map(String))
  }
  return delta
}

function normalizeCursor(value) {
  const cursor = Number(value ?? 0)
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('since_event must be a non-negative safe integer')
  return cursor
}

function normalizeTimeout(value, max) {
  const timeout = Number(value ?? DEFAULT_WAIT_TIMEOUT_MS)
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('timeout_ms must be positive')
  return Math.min(Math.floor(timeout), max)
}

function abortError() {
  const error = new Error('status wait aborted')
  error.name = 'AbortError'
  return error
}
