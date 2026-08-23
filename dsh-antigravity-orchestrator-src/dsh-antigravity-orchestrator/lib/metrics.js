import { withoutUndefined } from './utils.js'

const USAGE_FIELDS = [
  'inputTokens',
  'outputTokens',
  'thinkingTokens',
  'cacheReadTokens',
  'totalTokens',
]
const MAX_SERIES_POINTS = 100

export class RunMetricsAccumulator {
  constructor(options = {}) {
    this.startedAtMs = timestampMs(options.startedAt)
    this.liveIngress = options.liveIngress !== false
    this.processStartedAtMs = null
    this.firstProtocolAtMs = null
    this.firstAgentResponseAtMs = null
    this.firstTextDeltaAtMs = null
    this.agentResponseSteps = new Set()
    this.responseUsage = new Map()
    this.finalUsage = null
    this.agyDurationMs = null
    this.warnings = new Set()
    this.updatedAt = null
  }

  markProcessStarted(value = Date.now()) {
    const time = timestampMs(value)
    if (time !== null && this.processStartedAtMs === null) this.processStartedAtMs = time
  }

  warn(message) {
    if (message) this.warnings.add(String(message))
  }

  observe(event, receivedAt = this.liveIngress ? Date.now() : null) {
    if (!event || typeof event !== 'object') return null
    const receivedAtMs = timestampMs(receivedAt)
    if (receivedAtMs !== null) {
      this.firstProtocolAtMs ??= receivedAtMs
      this.updatedAt = new Date(receivedAtMs).toISOString()
    }
    if (event.event === 'step_update') this.observeStep(event.step_update, event.conversation_id, receivedAtMs)
    if (event.event === 'result') this.observeResult(event.result ?? event, receivedAtMs)
    return telemetryObservation(event, receivedAtMs, this.processStartedAtMs ?? this.startedAtMs)
  }

  observeStep(step, outerConversationId, receivedAtMs) {
    if (!step || typeof step !== 'object' || step.step_type !== 'agent_response') return
    const conversationId = String(step.conversation_id || outerConversationId || 'unknown')
    const stepIndex = Number(step.step_index)
    if (!Number.isSafeInteger(stepIndex) || stepIndex < 0) {
      this.warnings.add('agent_response step did not contain a valid non-negative step_index')
      return
    }
    const key = `${conversationId}:${stepIndex}`
    this.agentResponseSteps.add(key)
    if (receivedAtMs !== null) this.firstAgentResponseAtMs ??= receivedAtMs
    if (step.text_delta && receivedAtMs !== null) this.firstTextDeltaAtMs ??= receivedAtMs
    if (step.state !== 'DONE' || !step.usage) return
    const usage = normalizeUsage(step.usage)
    const durationMs = secondsToMs(step.duration_seconds)
    if (durationMs === null || durationMs <= 0) {
      this.warnings.add(`agent_response ${stepIndex} has usage but no positive duration_seconds`)
    }
    if (usage.thinkingTokens > usage.outputTokens) {
      this.warnings.add(`agent_response ${stepIndex} reports more thinking tokens than output tokens`)
    }
    if (this.responseUsage.has(key)) this.warnings.add(`agent_response ${stepIndex} was observed more than once and the latest DONE value won`)
    this.responseUsage.set(key, {
      key,
      conversationId,
      stepIndex,
      durationMs: durationMs ?? 0,
      usage,
    })
  }

  observeResult(result, receivedAtMs = null) {
    if (!result || typeof result !== 'object') return
    if (result.usage) this.finalUsage = normalizeUsage(result.usage)
    const durationMs = secondsToMs(result.duration_seconds)
    if (durationMs !== null) this.agyDurationMs = durationMs
    if (receivedAtMs !== null) this.updatedAt = new Date(receivedAtMs).toISOString()
  }

  snapshot(options = {}) {
    const startedAtMs = timestampMs(options.startedAt) ?? this.startedAtMs
    const endedAtMs = timestampMs(options.endedAt)
    const wallEndMs = endedAtMs ?? timestampMs(options.now) ?? Date.now()
    const wallMs = startedAtMs === null ? null : Math.max(0, wallEndMs - startedAtMs)
    const calls = [...this.responseUsage.values()].sort((left, right) => left.stepIndex - right.stepIndex)
    const accumulatedUsage = sumUsage(calls.map(call => call.usage))
    const usage = this.finalUsage ?? accumulatedUsage
    const hasReportedUsage = this.finalUsage !== null || calls.length > 0
    const modelActiveMs = calls.reduce((total, call) => total + call.durationMs, 0)
    const outputRates = calls
      .filter(call => call.durationMs > 0)
      .map(call => perSecond(call.usage.outputTokens, call.durationMs))
      .filter(Number.isFinite)
      .sort((left, right) => left - right)
    const seriesCalls = calls.slice(-MAX_SERIES_POINTS)
    const series = seriesCalls.map(call => {
      const nonThinkingOutputTokens = Math.max(0, call.usage.outputTokens - call.usage.thinkingTokens)
      return withoutUndefined({
        stepIndex: call.stepIndex,
        durationMs: rounded(call.durationMs, 3),
        inputTokens: call.usage.inputTokens,
        outputTokens: call.usage.outputTokens,
        thinkingTokens: call.usage.thinkingTokens,
        nonThinkingOutputTokens,
        cacheReadTokens: call.usage.cacheReadTokens,
        totalTokens: call.usage.totalTokens,
        outputTps: rateOrNull(call.usage.outputTokens, call.durationMs),
        nonThinkingOutputTps: rateOrNull(nonThinkingOutputTokens, call.durationMs),
      })
    })
    const nonThinkingOutputTokens = Math.max(0, usage.outputTokens - usage.thinkingTokens)
    const reconciliation = reconcileUsage(accumulatedUsage, this.finalUsage, calls.length)
    return withoutUndefined({
      accuracy: {
        tokens: hasReportedUsage ? 'agy-reported' : 'unavailable',
        tps: modelActiveMs > 0 ? 'derived-from-agy-response-duration' : 'unavailable',
        ingressTiming: this.liveIngress ? 'plugin-ingress-measured' : 'unavailable-for-replayed-log',
        instantaneousTps: 'unavailable',
      },
      calls: {
        model: calls.length,
        agentResponses: this.agentResponseSteps.size,
        tool: Math.max(0, Number(options.toolCalls) || 0),
      },
      usage: {
        ...usage,
        nonThinkingOutputTokens,
      },
      timing: {
        wallMs,
        agyMs: this.agyDurationMs,
        modelActiveMs: rounded(modelActiveMs, 3),
        firstProtocolMs: relativeMs(this.firstProtocolAtMs, this.processStartedAtMs ?? startedAtMs),
        firstAgentResponseEventMs: relativeMs(this.firstAgentResponseAtMs, this.processStartedAtMs ?? startedAtMs),
        firstTextDeltaMs: relativeMs(this.firstTextDeltaAtMs, this.processStartedAtMs ?? startedAtMs),
      },
      throughput: {
        outputTps: rateOrNull(accumulatedUsage.outputTokens, modelActiveMs),
        nonThinkingOutputTps: rateOrNull(
          Math.max(0, accumulatedUsage.outputTokens - accumulatedUsage.thinkingTokens),
          modelActiveMs,
        ),
        wallOutputTps: rateOrNull(usage.outputTokens, wallMs),
        perCallP50: quantile(outputRates, 0.5),
        perCallP90: quantile(outputRates, 0.9),
      },
      reconciliation,
      series,
      seriesTruncated: calls.length > series.length,
      warnings: [...this.warnings],
      updatedAt: this.updatedAt,
    })
  }
}

export function replayRunMetrics(events, options = {}) {
  const accumulator = new RunMetricsAccumulator({ ...options, liveIngress: false })
  for (const event of events) accumulator.observe(event, null)
  return accumulator
}

export function normalizeUsage(value) {
  const inputTokens = tokenCount(value?.input_tokens ?? value?.inputTokens)
  const outputTokens = tokenCount(value?.output_tokens ?? value?.outputTokens)
  const thinkingTokens = tokenCount(value?.thinking_tokens ?? value?.thinkingTokens)
  const cacheReadTokens = tokenCount(value?.cache_read_tokens ?? value?.cacheReadTokens)
  const reportedTotal = Number(value?.total_tokens ?? value?.totalTokens)
  const totalTokens = Number.isFinite(reportedTotal) && reportedTotal >= 0
    ? Math.round(reportedTotal)
    : inputTokens + outputTokens
  return { inputTokens, outputTokens, thinkingTokens, cacheReadTokens, totalTokens }
}

export function usageForProtocol(value) {
  const usage = normalizeUsage(value)
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    thinking_tokens: usage.thinkingTokens,
    cache_read_tokens: usage.cacheReadTokens,
    total_tokens: usage.totalTokens,
  }
}

export function aggregateRunMetrics(runs, options = {}) {
  const sinceMs = Number(options.sinceMs)
  const filtered = runs.filter(run => {
    if (options.accountId && run.accountId !== options.accountId) return false
    if (options.model && run.model !== options.model) return false
    if (Number.isFinite(sinceMs) && timestampMs(run.startedAt) < sinceMs) return false
    return run.metrics?.accuracy?.tokens === 'agy-reported'
  })
  const usage = sumUsage(filtered.map(run => run.metrics.usage))
  const modelActiveMs = filtered.reduce((total, run) => total + finite(run.metrics?.timing?.modelActiveMs), 0)
  const wallMs = filtered.reduce((total, run) => total + finite(run.metrics?.timing?.wallMs), 0)
  const nonThinkingOutputTokens = Math.max(0, usage.outputTokens - usage.thinkingTokens)
  return withoutUndefined({
    filters: {
      accountId: options.accountId || null,
      model: options.model || null,
      since: Number.isFinite(sinceMs) ? new Date(sinceMs).toISOString() : null,
    },
    runs: {
      total: filtered.length,
      completed: filtered.filter(run => run.status === 'completed').length,
      failed: filtered.filter(run => run.status === 'failed').length,
      canceled: filtered.filter(run => run.status === 'canceled').length,
      active: filtered.filter(run => ['starting', 'running', 'canceling'].includes(run.status)).length,
    },
    usage: { ...usage, nonThinkingOutputTokens },
    timing: { modelActiveMs: rounded(modelActiveMs, 3), wallMs: rounded(wallMs, 3) },
    throughput: {
      outputTps: rateOrNull(usage.outputTokens, modelActiveMs),
      nonThinkingOutputTps: rateOrNull(nonThinkingOutputTokens, modelActiveMs),
      wallOutputTps: rateOrNull(usage.outputTokens, wallMs),
    },
  })
}

export function formatMetricsBrief(metrics) {
  if (!metrics?.usage || metrics.accuracy?.tokens !== 'agy-reported') return 'usage unavailable'
  const usage = metrics.usage
  const tps = metrics.throughput?.outputTps
  return [
    `tokens in ${compactNumber(usage.inputTokens)}`,
    `out ${compactNumber(usage.outputTokens)}`,
    `thinking ${compactNumber(usage.thinkingTokens)}`,
    `cache ${compactNumber(usage.cacheReadTokens)}`,
    Number.isFinite(tps) ? `AGY output ${tps.toFixed(2)} tok/s` : '',
  ].filter(Boolean).join('; ')
}

function telemetryObservation(event, receivedAtMs, originMs) {
  const step = event.step_update
  return withoutUndefined({
    receivedAt: receivedAtMs === null ? null : new Date(receivedAtMs).toISOString(),
    elapsedMs: relativeMs(receivedAtMs, originMs),
    event: event.event || null,
    conversationId: event.conversation_id || step?.conversation_id || event.result?.conversation_id || null,
    stepIndex: Number.isSafeInteger(Number(step?.step_index)) ? Number(step.step_index) : null,
    stepType: step?.step_type || null,
    state: step?.state || null,
    textDeltaChars: typeof step?.text_delta === 'string' ? step.text_delta.length : null,
    hasUsage: Boolean(step?.usage || event.result?.usage),
  })
}

function reconcileUsage(accumulated, finalUsage, modelCalls) {
  if (!finalUsage) return { status: 'pending', authoritative: modelCalls ? 'step-usage' : 'none', delta: zeroUsage() }
  if (!modelCalls) return { status: 'final-only', authoritative: 'final-result', delta: { ...finalUsage } }
  const delta = {}
  for (const field of USAGE_FIELDS) delta[field] = finalUsage[field] - accumulated[field]
  return {
    status: USAGE_FIELDS.every(field => delta[field] === 0) ? 'matched' : 'mismatch',
    authoritative: 'final-result',
    delta,
  }
}

function sumUsage(values) {
  const total = zeroUsage()
  for (const value of values) {
    const normalized = normalizeUsage(value)
    for (const field of USAGE_FIELDS) total[field] += normalized[field]
  }
  return total
}

function zeroUsage() {
  return { inputTokens: 0, outputTokens: 0, thinkingTokens: 0, cacheReadTokens: 0, totalTokens: 0 }
}

function tokenCount(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.round(number) : 0
}

function secondsToMs(value) {
  const seconds = Number(value)
  return Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : null
}

function timestampMs(value) {
  if (value === null || value === undefined || value === '') return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  const parsed = new Date(value).getTime()
  return Number.isFinite(parsed) ? parsed : null
}

function relativeMs(value, origin) {
  if (!Number.isFinite(value) || !Number.isFinite(origin)) return null
  return rounded(Math.max(0, value - origin), 3)
}

function finite(value) {
  const number = Number(value)
  return Number.isFinite(number) ? number : 0
}

function perSecond(tokens, durationMs) {
  return durationMs > 0 ? tokens / (durationMs / 1000) : Number.NaN
}

function rateOrNull(tokens, durationMs) {
  const rate = perSecond(tokens, durationMs)
  return Number.isFinite(rate) ? rounded(rate, 2) : null
}

function quantile(sorted, probability) {
  if (!sorted.length) return null
  const index = Math.floor((sorted.length - 1) * probability)
  return rounded(sorted[index], 2)
}

function rounded(value, digits) {
  if (!Number.isFinite(value)) return null
  const scale = 10 ** digits
  return Math.round(value * scale) / scale
}

function compactNumber(value) {
  const number = finite(value)
  if (number >= 1_000_000) return `${(number / 1_000_000).toFixed(1)}m`
  if (number >= 1_000) return `${(number / 1_000).toFixed(1)}k`
  return String(number)
}
