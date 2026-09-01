/**
 * Serialized persistent official AGY stream-json process.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/agy-session
 */

import { createInterface, type Interface } from 'node:readline'
import type { Writable } from 'node:stream'
import type { SubprocessHandle, SubprocessSpawnSpec } from '@deepseek-ai/dsh-subprocess'

/** Persistent AGY process lifecycle. */
export type AgySessionState = 'new' | 'starting' | 'idle' | 'busy' | 'closing' | 'closed' | 'failed'

/** One successful official result receipt. */
export interface AgyTurnReceipt {
  readonly sessionId: string
  readonly turnId: string
  readonly conversationId: string | null
  readonly result: unknown
}

/** Value-only process summary for diagnostics and HMR checks. */
export interface AgySessionSnapshot {
  readonly sessionId: string
  readonly state: AgySessionState
  readonly conversationId: string | null
  readonly turnId: string | null
  readonly turns: number
  readonly events: number
}

/** Process constructor injected from `ctx.subprocess.spawn`. */
export type AgySessionSpawn = (spec: SubprocessSpawnSpec) => SubprocessHandle

/** Persistent process configuration. */
export interface AgySessionSpec {
  readonly sessionId: string
  readonly argv: readonly string[]
  readonly cwd: string
  readonly env?: NodeJS.ProcessEnv
  readonly graceMs: number
  readonly conversationId?: string
  readonly idleTimeoutMs?: number
  readonly onEvent?: (event: unknown, turnId: string | undefined) => void
  readonly onStderr?: (text: string) => void
  readonly onProtocolError?: (error: Error) => void
  readonly onState?: (state: AgySessionState) => void
}

interface ActiveTurn {
  readonly id: string
  readonly signal?: AbortSignal
  readonly resolve: (receipt: AgyTurnReceipt) => void
  readonly reject: (error: Error) => void
  abortListener?: () => void
  resultReceived: boolean
}

/**
 * One official AGY process. At most one prompt is live and exactly one result
 * settles it. Any framing violation destroys the process; it is never reused.
 */
export class AgySessionBroker {
  private stateValue: AgySessionState = 'new'
  private child: SubprocessHandle | undefined
  private reader: Interface | undefined
  private activeTurn: ActiveTurn | undefined
  private turnCounter = 0
  private eventCount = 0
  private conversationIdValue: string
  private conversationVerified = false
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private termination: Promise<void> | undefined

  constructor(
    private readonly spawn: AgySessionSpawn,
    private readonly spec: AgySessionSpec,
  ) {
    if (spec.sessionId.length === 0) throw new TypeError('AGY session id must be non-empty')
    if (spec.argv.length === 0) throw new TypeError('AGY session argv must be non-empty')
    if (spec.cwd.length === 0) throw new TypeError('AGY session cwd must be non-empty')
    if (!Number.isSafeInteger(spec.graceMs) || spec.graceMs <= 0) throw new TypeError('AGY session graceMs must be a positive safe integer')
    this.conversationIdValue = spec.conversationId ?? ''
  }

  /** Start the process once. */
  start(): void {
    if (this.stateValue !== 'new') return
    this.setState('starting')
    try {
      const child = this.spawn({
        argv: persistentSessionArgv(this.spec.argv, this.spec.conversationId),
        cwd: this.spec.cwd,
        env: this.spec.env,
        graceMs: this.spec.graceMs,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      })
      if (child.stdin === undefined || child.stdout === undefined) {
        throw new Error('AGY persistent session requires piped stdin and stdout')
      }
      this.child = child
      this.reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      this.reader.on('line', (line) => { this.consumeLine(line) })
      child.stderr?.on('data', (chunk) => { this.spec.onStderr?.(String(chunk)) })
      void child.done.then(
        (outcome) => { this.processEnded(new Error(`AGY session exited (${outcome.exitCode ?? outcome.signal ?? 'unknown'})`)) },
        (error: unknown) => { this.processEnded(toError(error)) },
      )
      this.setState('idle')
      this.armIdleTimer()
    } catch (error) {
      this.fail(toError(error))
      throw error
    }
  }

  /** Send exactly one non-slash prompt and await its one result. */
  async ask(content: string, options: { readonly signal?: AbortSignal } = {}): Promise<AgyTurnReceipt> {
    const prompt = content.trim()
    if (prompt.length === 0) throw new Error('AGY prompt must be non-empty')
    if (prompt.startsWith('/')) throw new Error('AGY slash commands require a standalone interactive CLI process')
    if (options.signal?.aborted === true) throw toError(options.signal.reason ?? abortError())
    this.start()
    if (this.stateValue !== 'idle' || this.activeTurn !== undefined) {
      throw new Error(`AGY session already has an unfinished turn (state ${this.stateValue})`)
    }
    const stdin = this.child?.stdin
    if (stdin === undefined) throw new Error('AGY session stdin is unavailable')

    let resolveTurn!: (receipt: AgyTurnReceipt) => void
    let rejectTurn!: (error: Error) => void
    const result = new Promise<AgyTurnReceipt>((resolve, reject) => {
      resolveTurn = resolve
      rejectTurn = reject
    })
    const turn: ActiveTurn = {
      id: `${this.spec.sessionId}-turn-${++this.turnCounter}`,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      resolve: resolveTurn,
      reject: rejectTurn,
      resultReceived: false,
    }
    this.activeTurn = turn
    this.clearIdleTimer()
    this.setState('busy')
    const signal = options.signal
    if (signal !== undefined) {
      turn.abortListener = () => { void this.terminate(toError(signal.reason ?? abortError())) }
      signal.addEventListener('abort', turn.abortListener, { once: true })
    }

    try {
      await writeLine(stdin, JSON.stringify({ event: 'user', message: { content: prompt } }))
    } catch (error) {
      const failure = toError(error)
      this.rejectActiveTurn(failure)
      await this.terminate(failure)
    }
    return result
  }

  /** Graceful close for an idle process; active turns reject. */
  async close(): Promise<void> {
    if (this.stateValue === 'closed') return
    if (this.stateValue === 'new') { this.setState('closed'); return }
    if (this.stateValue !== 'closing') this.setState('closing')
    this.clearIdleTimer()
    this.rejectActiveTurn(new Error('AGY session closed'))
    const child = this.child
    if (child?.stdin !== undefined && !child.stdin.destroyed) {
      await new Promise<void>((resolve) => { child.stdin?.end(resolve) })
    }
    await child?.done.catch(() => undefined)
    await child?.waitForExit().catch(() => false)
    this.releaseProcess()
    this.setState('closed')
  }

  /** Destroy the process tree and await complete exit. Idempotent. */
  terminate(reason: Error = new Error('AGY session terminated')): Promise<void> {
    this.termination ??= (async () => {
      this.clearIdleTimer()
      this.rejectActiveTurn(reason)
      if (!['closing', 'closed'].includes(this.stateValue)) this.setState('closing')
      const child = this.child
      child?.terminate()
      await child?.done.catch(() => undefined)
      await child?.waitForExit().catch(() => false)
      this.releaseProcess()
      if (this.stateValue !== 'closed') this.setState('closed')
    })()
    return this.termination
  }

  /** Await a current protocol-error/abort termination, if one exists. */
  async whenClosed(): Promise<void> {
    await this.termination
  }

  /** Current immutable summary. */
  snapshot(): AgySessionSnapshot {
    return {
      sessionId: this.spec.sessionId,
      state: this.stateValue,
      conversationId: this.conversationIdValue || null,
      turnId: this.activeTurn?.id ?? null,
      turns: this.turnCounter,
      events: this.eventCount,
    }
  }

  /** HMR resource counts. */
  resourceCounts(): { reader: number; idleTimer: number; activeTurn: number; process: number } {
    return {
      reader: this.reader === undefined ? 0 : 1,
      idleTimer: this.idleTimer === undefined ? 0 : 1,
      activeTurn: this.activeTurn === undefined ? 0 : 1,
      process: this.child === undefined ? 0 : 1,
    }
  }

  private consumeLine(line: string): void {
    let event: Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(line)
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('event must be an object')
      event = parsed as Record<string, unknown>
    } catch (error) {
      this.protocolFailure(new Error(`invalid AGY stream-json line: ${line.slice(0, 200)}`, { cause: error }))
      return
    }
    this.eventCount += 1
    this.spec.onEvent?.(event, this.activeTurn?.id)
    const kind = event.event
    if (kind === 'init') {
      this.verifyConversationId(readConversationId(event))
      return
    }
    if (kind !== 'result') return

    const turn = this.activeTurn
    if (turn === undefined || turn.resultReceived) {
      this.protocolFailure(new Error('AGY emitted more than one result or a result without an active turn'))
      return
    }
    turn.resultReceived = true
    this.verifyConversationId(readConversationId(event))
    this.detachAbort(turn)
    this.activeTurn = undefined
    turn.resolve({
      sessionId: this.spec.sessionId,
      turnId: turn.id,
      conversationId: this.conversationIdValue || null,
      result: event.result ?? event,
    })
    if (this.stateValue === 'busy') {
      this.setState('idle')
      this.armIdleTimer()
    }
  }

  /**
   * Accept an observed conversation id, or fail the process on the first
   * observation after a cold resume that names a different conversation: the
   * resumed context was not found, and silently adopting the new id would
   * strand the old one in durable records.
   */
  private verifyConversationId(observed: string): void {
    if (observed === '' || this.conversationVerified) {
      if (observed !== '') this.conversationIdValue = observed
      return
    }
    this.conversationVerified = true
    if (observed === this.conversationIdValue) return
    if (this.conversationIdValue === '') {
      this.conversationIdValue = observed
      return
    }
    this.protocolFailure(new Error(
      `AGY cold-resume conversation mismatch: requested ${this.conversationIdValue}, CLI reported ${observed}`,
    ))
  }

  private protocolFailure(error: Error): void {
    this.spec.onProtocolError?.(error)
    this.fail(error)
    void this.terminate(error)
  }

  private processEnded(error: Error): void {
    if (this.stateValue === 'closed') return
    if (this.stateValue === 'closing') {
      this.releaseProcess()
      this.setState('closed')
      return
    }
    this.fail(error)
    this.releaseProcess()
  }

  private fail(error: Error): void {
    this.clearIdleTimer()
    this.rejectActiveTurn(error)
    if (!['failed', 'closing', 'closed'].includes(this.stateValue)) this.setState('failed')
  }

  private rejectActiveTurn(error: Error): void {
    const turn = this.activeTurn
    if (turn === undefined) return
    this.detachAbort(turn)
    this.activeTurn = undefined
    turn.reject(error)
  }

  private detachAbort(turn: ActiveTurn): void {
    if (turn.abortListener !== undefined) turn.signal?.removeEventListener('abort', turn.abortListener)
  }

  private setState(state: AgySessionState): void {
    if (this.stateValue === state) return
    this.stateValue = state
    this.spec.onState?.(state)
  }

  private armIdleTimer(): void {
    this.clearIdleTimer()
    const timeout = this.spec.idleTimeoutMs ?? 0
    if (!Number.isSafeInteger(timeout) || timeout <= 0) return
    this.idleTimer = setTimeout(() => { void this.close() }, timeout)
    this.idleTimer.unref()
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== undefined) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }

  private releaseProcess(): void {
    this.reader?.close()
    this.reader = undefined
    this.child?.stdin?.destroy()
    this.child?.stdout?.destroy()
    this.child?.stderr?.destroy()
    this.child = undefined
  }
}

/** Build the exact persistent process argv, including optional cold resume. */
export function persistentSessionArgv(base: readonly string[], conversationId?: string): readonly string[] {
  const argv = [...base, '--input-format', 'stream-json', '--output-format', 'stream-json']
  if (conversationId !== undefined && conversationId.length > 0) argv.push('--conversation', conversationId)
  return argv
}

/** Options for a one-shot headless print run; the process exits with its result. */
export interface OneShotArgvOptions {
  /** Extra workspace directories passed through official `--add-dir`. */
  readonly addDirs?: readonly string[]
  /** JSON schema string enforcing structured output on the final result. */
  readonly jsonSchema?: string
  /** Wait bound for the single turn. */
  readonly printTimeout?: string
}

/**
 * Build the exact one-shot print argv. No `--conversation`: a one-shot worker
 * never resumes prior context; continuity belongs to the persistent mode.
 */
export function oneShotArgv(base: readonly string[], prompt: string, options: OneShotArgvOptions = {}): readonly string[] {
  if (prompt.trim().length === 0) throw new TypeError('one-shot prompt must be non-empty')
  const argv = [...base, '--print', prompt, '--output-format', 'stream-json']
  const dirs = options.addDirs ?? []
  for (const dir of dirs) {
    if (dir.trim().length === 0) throw new TypeError('one-shot add-dir must be non-empty')
    argv.push('--add-dir', dir)
  }
  if (options.jsonSchema !== undefined) argv.push('--json-schema', options.jsonSchema)
  if (options.printTimeout !== undefined) argv.push('--print-timeout', options.printTimeout)
  return argv
}

function readConversationId(event: Record<string, unknown>): string {
  if (typeof event.conversation_id === 'string') return event.conversation_id
  const result = event.result
  if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
    const value = (result as Record<string, unknown>).conversation_id
    if (typeof value === 'string') return value
  }
  const init = event.init
  if (init !== null && typeof init === 'object' && !Array.isArray(init)) {
    const value = (init as Record<string, unknown>).conversation_id
    if (typeof value === 'string') return value
  }
  return ''
}

function writeLine(stream: Writable, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(`${line}\n`, (error) => {
      if (error === null || error === undefined) resolve()
      else reject(error)
    })
  })
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  return new Error('unknown AGY session failure')
}

function abortError(): Error {
  const error = new Error('AGY turn aborted')
  error.name = 'AbortError'
  return error
}
