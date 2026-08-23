import { createInterface } from 'node:readline'

const SESSION_TRANSITIONS = new Map([
  ['NEW', new Set(['STARTING', 'FAILED'])],
  ['STARTING', new Set(['IDLE', 'FAILED', 'CLOSING'])],
  ['IDLE', new Set(['BUSY', 'CLOSING', 'FAILED'])],
  ['BUSY', new Set(['IDLE', 'CLOSING', 'FAILED'])],
  ['CLOSING', new Set(['CLOSED', 'FAILED'])],
  ['CLOSED', new Set()],
  ['FAILED', new Set(['CLOSING', 'CLOSED'])],
])

const TURN_TRANSITIONS = new Map([
  ['QUEUED', new Set(['SENT', 'TERMINAL'])],
  ['SENT', new Set(['RUNNING', 'RESULT_RECEIVED', 'TERMINAL'])],
  ['RUNNING', new Set(['RESULT_RECEIVED', 'TERMINAL'])],
  ['RESULT_RECEIVED', new Set(['SETTLING', 'TERMINAL'])],
  ['SETTLING', new Set(['TERMINAL'])],
  ['TERMINAL', new Set()],
])

export class AgySessionBroker {
  constructor(spawn, spec = {}) {
    if (typeof spawn !== 'function') throw new TypeError('AgySessionBroker requires a spawn function')
    this.spawn = spawn
    this.spec = spec
    this.state = 'NEW'
    this.turnState = undefined
    this.child = undefined
    this.reader = undefined
    this.turnCounter = 0
    this.conversationId = spec.conversationId || ''
    this.init = undefined
    this.idleTimer = undefined
    this.termination = undefined
    this.closed = false
    this.events = 0
  }

  start() {
    if (this.state !== 'NEW') return this
    this.transitionSession('STARTING')
    try {
      const child = this.spawn({
        argv: this.spec.argv,
        cwd: this.spec.cwd,
        env: this.spec.env,
        graceMs: this.spec.graceMs,
        signal: this.spec.signal,
        stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
      })
      if (!child?.stdin || !child?.stdout) throw new Error('AGY stream session requires piped stdin/stdout')
      this.child = child
      this.reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      child.stdout.resume?.()
      this.reader.on('line', line => this.consumeLine(line))
      child.stderr?.on('data', chunk => this.spec.onStderr?.(String(chunk)))
      Promise.resolve(child.done).then(
        outcome => this.endFromProcess(outcome),
        error => this.fail(error),
      )
      this.transitionSession('IDLE')
      this.armIdleTimer()
      return this
    } catch (error) {
      this.fail(error)
      throw error
    }
  }

  async ask(content, options = {}) {
    this.start()
    if (this.state !== 'IDLE') throw new Error(`AGY session is not idle (state ${this.state})`)
    if (this.turnState && this.turnState.state !== 'TERMINAL') throw new Error('AGY session already has an active turn')
    const text = String(content).trim()
    if (!text) throw new Error('AGY prompt must be non-empty')
    if (options.signal?.aborted) throw options.signal.reason ?? abortError()
    const turn = {
      id: `${this.spec.sessionId || 'session'}-turn-${++this.turnCounter}`,
      state: 'QUEUED',
      prompt: text,
      startedAt: new Date().toISOString(),
      resolve: undefined,
      reject: undefined,
      abortListener: undefined,
      signal: options.signal,
    }
    const result = new Promise((resolve, reject) => {
      turn.resolve = resolve
      turn.reject = reject
    })
    this.turnState = turn
    this.spec.onTurnCreated?.(turn)
    this.clearIdleTimer()
    this.transitionSession('BUSY')
    this.transitionTurn(turn, 'SENT')
    turn.abortListener = () => { void this.terminate(options.signal.reason ?? abortError()) }
    options.signal?.addEventListener('abort', turn.abortListener, { once: true })
    try {
      this.transitionTurn(turn, 'RUNNING')
      await writeLine(this.child.stdin, JSON.stringify({ event: 'user', message: { content: text } }))
    } catch (error) {
      this.rejectTurn(turn, error)
      await this.terminate(error).catch(() => {})
    }
    return result
  }

  async close() {
    if (this.state === 'CLOSED') return
    if (this.state !== 'CLOSING') this.transitionSession('CLOSING')
    this.closed = true
    this.clearIdleTimer()
    this.turnState && this.turnState.state !== 'TERMINAL' && this.rejectTurn(this.turnState, new Error('AGY session closed'))
    if (this.child?.stdin && !this.child.stdin.destroyed) {
      await new Promise(resolve => this.child.stdin.end(resolve))
    }
    await this.child?.waitForExit?.().catch(() => {})
    await this.child?.done?.catch(() => {})
    this.reader?.close()
    this.child?.stdin?.destroy()
    this.child?.stdout?.destroy()
    this.child?.stderr?.destroy()
    this.reader = undefined
    this.child = undefined
    if (this.state === 'CLOSING') this.transitionSession('CLOSED')
  }

  async terminate(reason = new Error('AGY session terminated')) {
    if (this.termination) return this.termination
    this.termination = (async () => {
      this.closed = true
      this.clearIdleTimer()
      if (this.state !== 'CLOSING' && this.state !== 'CLOSED') this.transitionSession('CLOSING')
      if (this.turnState && this.turnState.state !== 'TERMINAL') this.rejectTurn(this.turnState, reason)
      this.child?.terminate?.()
      await this.child?.waitForExit?.().catch(() => {})
      await this.child?.done?.catch(() => {})
      this.reader?.close()
      this.child?.stdin?.destroy()
      this.child?.stdout?.destroy()
      this.child?.stderr?.destroy()
      this.reader = undefined
      this.child = undefined
      if (this.state === 'CLOSING') this.transitionSession('CLOSED')
    })()
    return this.termination
  }

  snapshot() {
    return {
      sessionId: this.spec.sessionId,
      state: this.state,
      conversationId: this.conversationId || null,
      turnId: this.turnState?.id || null,
      turnState: this.turnState?.state || null,
      turns: this.turnCounter,
      events: this.events,
    }
  }

  resourceCounts() {
    return {
      reader: this.reader ? 1 : 0,
      idleTimer: this.idleTimer ? 1 : 0,
      activeTurn: this.turnState && this.turnState.state !== 'TERMINAL' ? 1 : 0,
    }
  }

  consumeLine(line) {
    let event
    try { event = JSON.parse(line) } catch (error) {
      this.spec.onProtocolError?.(new Error(`invalid AGY stream-json line: ${String(line).slice(0, 200)}`, { cause: error }))
      return
    }
    this.events += 1
    this.spec.onEvent?.(event, this.turnState)
    if (event.event === 'init') {
      this.init = event.init ?? event
      this.conversationId = event.conversation_id || event.init?.conversation_id || this.conversationId
      return
    }
    if (event.event !== 'result') return
    const turn = this.turnState
    if (!turn || turn.state === 'TERMINAL') {
      this.spec.onProtocolError?.(new Error('AGY emitted a result without an active turn'))
      return
    }
    this.conversationId = event.result?.conversation_id || event.conversation_id || this.conversationId
    this.transitionTurn(turn, 'RESULT_RECEIVED')
    this.transitionTurn(turn, 'SETTLING')
    const receipt = {
      sessionId: this.spec.sessionId,
      turnId: turn.id,
      conversationId: this.conversationId || null,
      result: event.result ?? event,
    }
    this.transitionTurn(turn, 'TERMINAL')
    this.turnState = turn
    turn.resolve?.(receipt)
    this.spec.onTurnResult?.(receipt, turn)
    if (!this.closed) {
      this.transitionSession('IDLE')
      this.armIdleTimer()
    }
  }

  endFromProcess(outcome) {
    if (this.state === 'CLOSED') return
    const error = new Error(`AGY session exited (${outcome?.exitCode ?? outcome?.signal ?? 'unknown'})`)
    if (this.turnState && this.turnState.state !== 'TERMINAL') this.rejectTurn(this.turnState, error)
    if (this.state !== 'CLOSING') this.fail(error)
    else this.transitionSession('CLOSED')
  }

  fail(error) {
    this.clearIdleTimer()
    if (this.turnState && this.turnState.state !== 'TERMINAL') this.rejectTurn(this.turnState, error)
    if (this.state !== 'FAILED' && this.state !== 'CLOSED') {
      if (SESSION_TRANSITIONS.get(this.state)?.has('FAILED')) this.transitionSession('FAILED')
      else this.state = 'FAILED'
    }
    this.spec.onError?.(error instanceof Error ? error : new Error(String(error)))
  }

  rejectTurn(turn, error) {
    if (turn.state === 'TERMINAL') return
    if (turn.abortListener && turn.signal) turn.signal.removeEventListener('abort', turn.abortListener)
    if (TURN_TRANSITIONS.get(turn.state)?.has('TERMINAL')) this.transitionTurn(turn, 'TERMINAL')
    else turn.state = 'TERMINAL'
    turn.reject?.(error instanceof Error ? error : new Error(String(error)))
  }

  transitionSession(next) {
    if (this.state === next) return
    if (!SESSION_TRANSITIONS.get(this.state)?.has(next)) throw new Error(`invalid AGY session transition: ${this.state} -> ${next}`)
    this.state = next
    this.spec.onState?.(this.state, this.snapshot())
  }

  transitionTurn(turn, next) {
    if (turn.state === next) return
    if (!TURN_TRANSITIONS.get(turn.state)?.has(next)) throw new Error(`invalid AGY turn transition: ${turn.state} -> ${next}`)
    turn.state = next
    this.spec.onTurnState?.(turn, next)
  }

  armIdleTimer() {
    this.clearIdleTimer()
    const timeout = Number(this.spec.idleTimeoutMs)
    if (!Number.isFinite(timeout) || timeout <= 0) return
    this.idleTimer = setTimeout(() => { void this.close() }, timeout)
    this.idleTimer.unref?.()
  }

  clearIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }
}

function writeLine(stream, line) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve()
    }
    const accepted = stream.write(`${line}\n`, finish)
    if (accepted) queueMicrotask(() => finish())
  })
}

function abortError() {
  const error = new Error('AGY turn aborted')
  error.name = 'AbortError'
  return error
}
