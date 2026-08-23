#!/usr/bin/env node

import { readFile } from 'node:fs/promises'
import { replayRunMetrics } from '../lib/metrics.js'
import { sanitizeForModel } from '../lib/utils.js'

const path = process.argv[2]
const events = path ? parseLines(await readFile(path, 'utf8')) : fixtureEvents()
const accumulator = replayRunMetrics(events, { startedAt: '2030-01-01T00:00:00.000Z' })
const agyDurationMs = Number(events.findLast(event => event.event === 'result')?.result?.duration_seconds) * 1000
const wallMs = path && Number.isFinite(agyDurationMs) ? agyDurationMs : 12_000
const metrics = accumulator.snapshot({
  startedAt: '2030-01-01T00:00:00.000Z',
  endedAt: new Date(Date.parse('2030-01-01T00:00:00.000Z') + wallMs).toISOString(),
  toolCalls: 2,
})

assert(metrics.accuracy.tokens === 'agy-reported', 'token accuracy is explicit')
assert(metrics.accuracy.instantaneousTps === 'unavailable', 'instantaneous TPS is not fabricated')
const sanitized = sanitizeForModel({ access_token: 'secret', outputTokens: 300, cache_read_tokens: 5000 })
assert(sanitized.access_token === '[redacted]', 'credential-shaped tokens remain redacted')
assert(sanitized.outputTokens === 300 && sanitized.cache_read_tokens === 5000, 'numeric usage counters remain model-visible')

if (!path) {
  assert(metrics.calls.model === 2, 'duplicate DONE observation is deduplicated')
  assert(metrics.usage.inputTokens === 1800, 'final input tokens are authoritative')
  assert(metrics.usage.outputTokens === 300, 'final output tokens are authoritative')
  assert(metrics.usage.thinkingTokens === 70, 'thinking tokens are preserved')
  assert(metrics.usage.nonThinkingOutputTokens === 230, 'non-thinking output is derived')
  assert(metrics.usage.cacheReadTokens === 5000, 'cache-read tokens stay separate')
  assert(metrics.throughput.outputTps === 60, 'output TPS uses summed model-active duration')
  assert(metrics.throughput.nonThinkingOutputTps === 46, 'visible output TPS is derived')
  assert(metrics.reconciliation.status === 'matched', 'step and final usage reconcile')
  assert(metrics.series.length === 2, 'model-call series contains one row per unique step')
} else {
  assert(metrics.calls.model > 0, 'historical log contains model usage')
  assert(metrics.usage.totalTokens > 0, 'historical log exposes final usage')
}

console.log(JSON.stringify({
  ok: true,
  path: path || 'embedded-fixture',
  calls: metrics.calls.model,
  usage: metrics.usage,
  throughput: metrics.throughput,
  reconciliation: metrics.reconciliation.status,
}, null, 2))

function parseLines(text) {
  return text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

function fixtureEvents() {
  return [
    { event: 'init', conversation_id: 'metrics-e2e' },
    { event: 'step_update', step_update: { conversation_id: 'metrics-e2e', step_index: 2, state: 'DONE', step_type: 'agent_response', duration_seconds: 2, usage: { input_tokens: 1000, output_tokens: 100, thinking_tokens: 20, cache_read_tokens: 2000, total_tokens: 1100 } } },
    { event: 'step_update', step_update: { conversation_id: 'metrics-e2e', step_index: 4, state: 'DONE', step_type: 'agent_response', duration_seconds: 3, usage: { input_tokens: 800, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 3000, total_tokens: 1000 } } },
    { event: 'step_update', step_update: { conversation_id: 'metrics-e2e', step_index: 4, state: 'DONE', step_type: 'agent_response', duration_seconds: 3, usage: { input_tokens: 800, output_tokens: 200, thinking_tokens: 50, cache_read_tokens: 3000, total_tokens: 1000 } } },
    { event: 'result', result: { status: 'SUCCESS', duration_seconds: 5, usage: { input_tokens: 1800, output_tokens: 300, thinking_tokens: 70, cache_read_tokens: 5000, total_tokens: 2100 } } },
  ]
}

function assert(condition, message) {
  if (!condition) throw new Error(`metrics replay assertion failed: ${message}`)
}
