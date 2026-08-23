import { errorMessage } from './utils.js'
import { boundContextSummary, createUserMessage } from '@deepseek-ai/dsh-llm'

const DEFAULT_PROGRESS_INTERVAL_MS = 60_000
const DEFAULT_PROGRESS_TOOL_STEPS = 10
const DEFAULT_WAKE_BUDGET = 3

// Keep the helper available from the public supervision module. Older callers
// imported it here before message construction moved to the shared DSH helper.
export function supervisionMessage(text, options = {}) {
  const value = String(text)
  const form = options.form ?? 'notice'
  const source = form === 'snapshot'
    ? {
        kind: 'plugin',
        plugin: 'dsh-antigravity-orchestrator',
        form: 'snapshot',
        sections: [{ name: options.sectionName ?? 'antigravity-runs', text: value }],
      }
    : form === 'notice'
      ? {
          kind: 'plugin',
          plugin: 'dsh-antigravity-orchestrator',
          form: 'notice',
          summary: boundContextSummary(String(options.summary ?? value.split(/\r?\n/, 1)[0])),
        }
      : { kind: 'plugin', plugin: 'dsh-antigravity-orchestrator' }
  return createUserMessage({
    content: [{ type: 'text', text: value }],
    source,
  })
}

/**
 * Serialize parent-facing AGY observations.
 *
 * Progress is a latest-value stream: one pending inbox item per run is
 * replaced until a terminal fact arrives. Terminal delivery is first-wins and
 * always clears that replaceable item before waking/steering the owner.
 */
export class SupervisionBroker {
  constructor(ctx, store, config = {}) {
    this.ctx = ctx
    this.store = store
    this.config = config
    this.states = new Map()
    this.spentWakes = new WeakMap()
    this.disposed = false
    this.claimDisposer = undefined

    if (typeof ctx?.on === 'function') {
      this.claimDisposer = ctx.on('agent/inbox/claimed', payload => {
        this.observeClaim(payload)
      })
    }
    // Fail configuration early. An unbounded or fractional budget would make
    // the automatic wake policy unable to prove a bound on model turns.
    this.wakeBudget()
  }

  /** Record a claimed inbox message; only real user input resets wake debt. */
  observeClaim(payload) {
    const agent = payload?.agent
    const sourceKind = payload?.message?.source?.kind
    if (agent && sourceKind === 'user') this.spentWakes.delete(agent)
  }

  state(run) {
    const runId = String(run?.id ?? '')
    if (!runId) throw new TypeError('supervision requires a run id')
    let state = this.states.get(runId)
    if (state) return state

    const startedAt = new Date(run.startedAt).getTime()
    state = {
      tail: Promise.resolve(),
      pendingProgress: undefined,
      pendingProgressMessageId: undefined,
      progressTimer: undefined,
      lastProgressAt: Number.isFinite(startedAt) ? startedAt : Date.now(),
      lastProgressToolStep: 0,
      terminalDelivered: false,
      inFlight: 0,
      retired: false,
    }
    this.states.set(runId, state)
    return state
  }

  settings() {
    const dynamic = this.store?.getSettings?.() ?? {}
    return {
      minProgressIntervalMs: positiveInteger(
        dynamic.minProgressIntervalMs
          ?? this.config.minProgressIntervalMs
          ?? DEFAULT_PROGRESS_INTERVAL_MS,
        'minProgressIntervalMs',
      ),
      minProgressToolSteps: positiveInteger(
        dynamic.minProgressToolSteps
          ?? this.config.minProgressToolSteps
          ?? DEFAULT_PROGRESS_TOOL_STEPS,
        'minProgressToolSteps',
      ),
      maxConsecutiveWakes: this.wakeBudget(dynamic.maxConsecutiveWakes),
    }
  }

  wakeBudget(value = undefined) {
    const dynamic = value === undefined ? this.config.maxConsecutiveWakes : value
    const budget = dynamic ?? DEFAULT_WAKE_BUDGET
    if (!Number.isSafeInteger(budget) || budget < 1) {
      throw new Error(`maxConsecutiveWakes (${budget}) must be a positive whole number of turns`)
    }
    return budget
  }

  enqueue(run, operation) {
    const state = this.state(run)
    state.inFlight += 1
    const next = state.tail
      .catch(() => {})
      .then(async () => {
        try {
          return await operation()
        } finally {
          state.inFlight = Math.max(0, state.inFlight - 1)
        }
      })
    // Keep the chain settled even when a delivery implementation rejects;
    // future observations must still be serialized after the failed one.
    state.tail = next.catch(error => {
      this.warn(`serialized delivery failed: ${errorMessage(error)}`)
    })
    return state.tail
  }

  async progress(run, text) {
    if (this.disposed || !run?.parentAgent || run.supervision === 'off' || run.supervision === 'errors') return
    if (isTerminalStatus(run.status)) return
    const state = this.state(run)
    if (state.terminalDelivered) return
    const pending = {
      text: String(text),
      toolStepCount: safeCount(run.toolStepCount),
      eventSeq: safeCount(run.eventSeq),
    }
    // Replacing this value before scheduling is the coalescing boundary: a
    // 100-step run can retain only its latest pending progress observation.
    state.pendingProgress = pending
    if (this.progressDue(state, pending)) return this.flushProgress(run)
    this.scheduleProgress(run)
  }

  /** Compatibility entrypoint for managers that route lifecycle kinds here. */
  async notify(run, text, kind) {
    if (kind === 'progress') return this.progress(run, text)
    if (kind === 'decision') return this.decision(run, text)
    if (kind === 'error') return this.error(run, text)
    if (kind === 'terminal' || kind === 'final') return this.terminal(run, text)
    // Starts are intentionally not delivered: parent pre-step snapshots and
    // terminal facts are the durable model-visible observations.
  }

  progressDue(state, pending) {
    const settings = this.settings()
    return Date.now() - state.lastProgressAt >= settings.minProgressIntervalMs
      || pending.toolStepCount - state.lastProgressToolStep >= settings.minProgressToolSteps
  }

  scheduleProgress(run) {
    const state = this.state(run)
    if (state.progressTimer || state.terminalDelivered || !state.pendingProgress || this.disposed) return
    const wait = Math.max(1, this.settings().minProgressIntervalMs - (Date.now() - state.lastProgressAt))
    state.progressTimer = setTimeout(() => {
      state.progressTimer = undefined
      void this.flushProgress(run)
    }, wait)
    state.progressTimer.unref?.()
  }

  async flushProgress(run) {
    const state = this.state(run)
    const pending = state.pendingProgress
    if (!pending || state.terminalDelivered || this.disposed || !run.parentAgent) return
    if (!this.progressDue(state, pending)) {
      this.scheduleProgress(run)
      return
    }

    state.pendingProgress = undefined
    state.lastProgressAt = Date.now()
    state.lastProgressToolStep = pending.toolStepCount
    const message = supervisionMessage(pending.text, {
      form: 'notice',
      summary: `AGY ${String(run.id).slice(0, 8)}: ${pending.toolStepCount} tool steps`,
    })
    return this.enqueue(run, async () => {
      if (this.disposed || state.retired || state.terminalDelivered || !run.parentAgent) return
      const agent = run.parentAgent
      const previousId = state.pendingProgressMessageId
      if (previousId && agent.inbox?.replace) {
        try {
          const replaced = await Promise.resolve(agent.inbox.replace(previousId, message))
          if (replaced !== false) {
            state.pendingProgressMessageId = message.id
            return
          }
        } catch {
          // The previous item may have been claimed or discarded. Fall through
          // to remove-and-insert so a single latest item remains visible.
        }
      }
      if (previousId && agent.inbox?.remove) {
        try { await Promise.resolve(agent.inbox.remove(previousId)) } catch {}
      }
      try {
        await Promise.resolve(agent.inject(message))
        state.pendingProgressMessageId = message.id
      } catch (error) {
        this.warn(`progress delivery failed: ${errorMessage(error)}`)
      }
    })
  }

  async decision(run, text) {
    if (this.disposed || !run?.parentAgent || run.supervision === 'off') return
    const state = this.state(run)
    state.pendingProgress = undefined
    this.cancelProgressTimer(state)
    const message = supervisionMessage(text, {
      form: 'notice',
      summary: `AGY ${String(run.id).slice(0, 8)} needs a decision`,
    })
    return this.enqueue(run, async () => {
      if (this.disposed || state.retired) return
      await this.clearPendingProgress(run, state)
      await this.deliverWaking(run.parentAgent, message, 'decision', { bypassBudget: true })
    })
  }

  async error(run, text, options = {}) {
    if (this.disposed || !run?.parentAgent || run.supervision === 'off') return
    if (options.requiresDecision) return this.decision(run, text)
    const message = supervisionMessage(text, {
      form: 'notice',
      summary: `AGY ${String(run.id).slice(0, 8)} reported an error`,
    })
    return this.enqueue(run, async () => {
      if (this.disposed || state.retired || !run.parentAgent) return
      try {
        await Promise.resolve(run.parentAgent.inject(message))
      } catch (error) {
        this.warn(`error delivery failed: ${errorMessage(error)}`)
      }
    })
  }

  async terminal(run, text) {
    if (this.disposed || !run?.parentAgent) return
    const state = this.state(run)
    if (state.terminalDelivered) return
    // Claim before queueing: concurrent terminal sources collapse to one
    // message even when their delivery operations race.
    state.terminalDelivered = true
    state.pendingProgress = undefined
    this.cancelProgressTimer(state)
    const message = supervisionMessage(text, {
      form: 'notice',
      summary: `AGY ${String(run.id).slice(0, 8)} ${run.status}`,
    })
    return this.enqueue(run, async () => {
      if (this.disposed || state.retired) return
      await this.clearPendingProgress(run, state)
      await this.deliverWaking(run.parentAgent, message, 'terminal')
    })
  }

  cancelProgressTimer(state) {
    if (state.progressTimer) clearTimeout(state.progressTimer)
    state.progressTimer = undefined
  }

  async clearPendingProgress(run, state = this.state(run)) {
    const id = state.pendingProgressMessageId
    state.pendingProgressMessageId = undefined
    if (!id || !run.parentAgent?.inbox?.remove) return
    try { await Promise.resolve(run.parentAgent.inbox.remove(id)) } catch {}
  }

  async deliverWaking(agent, message, kind, options = {}) {
    if (!agent) return
    try {
      if (agent.status === 'idle' && typeof agent.followup === 'function') {
        const spent = this.spentWakes.get(agent) ?? 0
        const budget = this.settings().maxConsecutiveWakes
        if (options.bypassBudget || spent < budget) {
          if (!options.bypassBudget) this.spentWakes.set(agent, spent + 1)
          await Promise.resolve(agent.followup(message))
          return
        }
        // Preserve the terminal fact without opening another automatic turn.
        await Promise.resolve(agent.inject(message))
        return
      }
      if (typeof agent.steer === 'function') {
        await Promise.resolve(agent.steer(message))
      } else if (typeof agent.send === 'function') {
        await Promise.resolve(agent.send(message, 'next-step', true))
      } else if (typeof agent.inject === 'function') {
        await Promise.resolve(agent.inject(message))
      }
    } catch (error) {
      this.warn(`${kind} delivery failed: ${errorMessage(error)}`)
    }
  }

  /** Forget one run after its owner no longer needs delivery state. */
  forget(runId) {
    const id = String(runId)
    const state = this.states.get(id)
    if (!state) return
    state.retired = true
    this.cancelProgressTimer(state)
    this.states.delete(id)
  }

  /** Wait for all currently queued operations to settle without reopening work. */
  async drain() {
    while (true) {
      const entries = [...this.states.entries()]
      if (!entries.length) return
      await Promise.all(entries.map(([, state]) => state.tail))
      const stable = entries.every(([id, state]) => this.states.get(id)?.tail === state.tail)
      if (stable) return
    }
  }

  /** Clear queued delivery state for one run, waiting for already-started work. */
  async drainRun(runId) {
    const id = String(runId)
    const state = this.states.get(id)
    if (!state) return
    state.retired = true
    this.cancelProgressTimer(state)
    state.pendingProgress = undefined
    await state.tail
    this.states.delete(id)
  }

  async dispose() {
    if (this.disposed) return this.drain()
    this.disposed = true
    for (const state of this.states.values()) {
      this.cancelProgressTimer(state)
      state.pendingProgress = undefined
    }
    if (typeof this.claimDisposer === 'function') {
      try { this.claimDisposer() } catch (error) { this.warn(`claim listener cleanup failed: ${errorMessage(error)}`) }
      this.claimDisposer = undefined
    }
    await this.drain()
    this.states.clear()
  }

  resourceCounts() {
    let timers = 0
    let queued = 0
    for (const state of this.states.values()) {
      if (state.progressTimer) timers += 1
      queued += state.inFlight
    }
    return { runs: this.states.size, timers, tails: queued }
  }

  warn(message) {
    this.ctx?.logger?.warn?.(`Antigravity supervision: ${message}`)
  }
}

function isTerminalStatus(status) {
  return status === 'completed' || status === 'failed' || status === 'canceled' || status === 'orphaned'
}

function safeCount(value) {
  const count = Number(value ?? 0)
  return Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 0
}

function positiveInteger(value, name) {
  const number = Number(value)
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${name} (${value}) must be a positive whole number`)
  }
  return number
}
