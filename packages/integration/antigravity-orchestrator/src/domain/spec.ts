/**
 * Durable DomainSpec v1 for the Antigravity integration.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/domain/spec
 */

import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { JobId } from '@deepseek-ai/dsh-jobs'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'
import type {
  AccountId,
  AgySessionId,
  ArtifactId,
  RunEventId,
  RunId,
  SettingsId,
} from '../types.ts'

/** Storage Domain name routed by the DSH profile. */
export const ANTIGRAVITY_DOMAIN_NAME = 'antigravity_orchestrator'
/** Durable layout version. */
export const ANTIGRAVITY_DOMAIN_VERSION = 1
/** Key of the singleton row in the settings table. */
export const ANTIGRAVITY_SETTINGS_ID = 'default' as SettingsId

const nonEmpty = z.string().min(1)
const isoTimestamp = z.iso.datetime({ offset: true })
const accountId = nonEmpty.transform(value => value as AccountId)
const runId = nonEmpty.transform(value => value as RunId)
const runEventId = nonEmpty.transform(value => value as RunEventId)
const agySessionId = nonEmpty.transform(value => value as AgySessionId)
const artifactId = nonEmpty.transform(value => value as ArtifactId)
const sessionId = nonEmpty.transform(SessionId)
const jobId = nonEmpty.transform(JobId)
const credentialReference = nonEmpty.transform(credentialRef)

const healthState = z.enum(['unknown', 'ok', 'degraded', 'unavailable'])

/** Official result usage accounting; display-only, never a routing input. */
export const usageTokens = z.strictObject({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  thinkingTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  totalTokens: z.number().int().nonnegative(),
})

/** Independent account-health dimensions; quota never aliases authentication. */
export const accountHealthRecord = z.strictObject({
  binary: healthState.default('unknown'),
  auth: healthState.default('unknown'),
  network: healthState.default('unknown'),
  model: healthState.default('unknown'),
  quota: healthState.default('unknown'),
  worker: healthState.default('unknown'),
  updatedAt: isoTimestamp.optional(),
})

/** Durable account metadata. Secrets, token paths, and default HOME values are forbidden by omission. */
export const accountRecord = z.strictObject({
  id: accountId,
  label: nonEmpty,
  authMode: z.enum(['keyring-single', 'gemini-api-key', 'external-worker']),
  credentialRef: credentialReference.optional(),
  workerRef: nonEmpty.optional(),
  proxyRef: nonEmpty.optional(),
  enabled: z.boolean(),
  defaultModel: nonEmpty.optional(),
  defaultEffort: z.enum(['low', 'medium', 'high']).optional(),
  health: accountHealthRecord.default({
    binary: 'unknown',
    auth: 'unknown',
    network: 'unknown',
    model: 'unknown',
    quota: 'unknown',
    worker: 'unknown',
  }),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
}).superRefine((account, context) => {
  if (account.authMode === 'gemini-api-key' && account.credentialRef === undefined) {
    context.addIssue({ code: 'custom', path: ['credentialRef'], message: 'gemini-api-key requires credentialRef' })
  }
  if (account.authMode === 'external-worker' && account.workerRef === undefined) {
    context.addIssue({ code: 'custom', path: ['workerRef'], message: 'external-worker requires workerRef' })
  }
  if (account.authMode !== 'gemini-api-key' && account.credentialRef !== undefined) {
    context.addIssue({ code: 'custom', path: ['credentialRef'], message: 'credentialRef belongs only to gemini-api-key' })
  }
  if (account.authMode !== 'external-worker' && account.workerRef !== undefined) {
    context.addIssue({ code: 'custom', path: ['workerRef'], message: 'workerRef belongs only to external-worker' })
  }
})

/** Durable plugin settings held in the fixed `settings/default` row. */
export const settingsRecord = z.strictObject({
  id: z.literal(ANTIGRAVITY_SETTINGS_ID),
  schemaVersion: z.literal(1),
  defaultAccountId: accountId.optional(),
  quotaMode: z.enum(['disabled', 'cli-text']).default('disabled'),
  retentionDays: z.number().int().min(1).max(3_650).default(30),
  maxEventsPerRun: z.number().int().min(100).max(100_000).default(2_000),
  persistPrompts: z.boolean().default(false),
  persistToolPayloads: z.boolean().default(false),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
})

/** Current run projection; normalized events remain authoritative. */
export const runRecord = z.strictObject({
  id: runId,
  ownerSessionId: sessionId,
  accountId,
  taskLabel: z.string(),
  taskHash: z.string().regex(/^[a-f0-9]{64}$/),
  cwd: nonEmpty,
  status: z.enum(['starting', 'running', 'canceling', 'completed', 'failed', 'canceled', 'orphaned']),
  outcomeClass: z.enum(['pending', 'success', 'failed', 'failed-with-output', 'canceled', 'orphaned']),
  eventSeq: z.number().int().nonnegative(),
  conversationId: nonEmpty.optional(),
  jobId: jobId.optional(),
  toolStepCount: z.number().int().nonnegative(),
  lastToolName: nonEmpty.optional(),
  subagentCount: z.number().int().nonnegative(),
  usageTokens: usageTokens.optional(),
  responsePreview: z.string().optional(),
  errorSummary: z.string().optional(),
  partialOutputAvailable: z.boolean(),
  artifactIds: z.array(artifactId).readonly(),
  terminalObservedByParent: z.boolean(),
  startedAt: isoTimestamp,
  endedAt: isoTimestamp.optional(),
  updatedAt: isoTimestamp,
})

/** One sanitized normalized event. Token deltas and arbitrary child environments have no schema slot. */
export const runEventRecord = z.strictObject({
  id: runEventId,
  runId,
  seq: z.number().int().positive(),
  time: isoTimestamp,
  kind: z.enum(['lifecycle', 'tool-start', 'tool-end', 'decision-required', 'usage', 'result', 'diagnostic']),
  type: nonEmpty,
  payload: z.record(z.string(), z.unknown()),
  stateDelta: z.record(z.string(), z.unknown()),
})

/** Durable mapping for one official persistent AGY process. */
export const agySessionRecord = z.strictObject({
  id: agySessionId,
  ownerSessionId: sessionId,
  accountId,
  conversationId: nonEmpty.optional(),
  status: z.enum(['new', 'starting', 'idle', 'busy', 'closing', 'closed', 'failed']),
  activeRunId: runId.optional(),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
})

/** Reference to an explicitly authorized workspace artifact; the domain does not copy its content. */
export const artifactRecord = z.strictObject({
  id: artifactId,
  runId,
  path: nonEmpty,
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  size: z.number().int().nonnegative(),
  mediaType: nonEmpty.optional(),
  status: z.enum(['referenced', 'verified', 'missing', 'rejected']),
  createdAt: isoTimestamp,
  updatedAt: isoTimestamp,
})

/** Parsed durable account record. */
export type AccountRecord = z.infer<typeof accountRecord>
/** Parsed independent account-health projection. */
export type AccountHealthRecord = z.infer<typeof accountHealthRecord>
/** Parsed durable settings record. */
export type SettingsRecord = z.infer<typeof settingsRecord>
/** Parsed durable run projection. */
export type RunRecord = z.infer<typeof runRecord>
/** Official usage-token accounting embedded in run projections. */
export type UsageTokens = z.infer<typeof usageTokens>
/** Parsed normalized run event. */
export type RunEventRecord = z.infer<typeof runEventRecord>
/** Parsed official AGY process-session record. */
export type AgySessionRecord = z.infer<typeof agySessionRecord>
/** Parsed artifact reference. */
export type ArtifactRecord = z.infer<typeof artifactRecord>

/**
 * Six-table DomainSpec v1. The profile selects the physical backend; this package never resolves a path.
 */
export const antigravityDomainSpec = defineDomain({
  name: ANTIGRAVITY_DOMAIN_NAME,
  version: ANTIGRAVITY_DOMAIN_VERSION,
  tables: {
    accounts: domainTable<AccountId, AccountRecord>(accountRecord),
    settings: domainTable<SettingsId, SettingsRecord>(settingsRecord),
    runs: domainTable<RunId, RunRecord>(runRecord),
    run_events: domainTable<RunEventId, RunEventRecord>(runEventRecord),
    agy_sessions: domainTable<AgySessionId, AgySessionRecord>(agySessionRecord),
    artifacts: domainTable<ArtifactId, ArtifactRecord>(artifactRecord),
  },
})
