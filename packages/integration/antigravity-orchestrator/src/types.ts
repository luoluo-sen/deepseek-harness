/**
 * Type-only identifiers and durable vocabulary for the Antigravity integration.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/types
 */

import type { Branded } from '@deepseek-ai/dsh-brand'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import type { JobId } from '@deepseek-ai/dsh-jobs'
import type { SessionId } from '@deepseek-ai/dsh-session'

/** Durable account identifier owned by this package. */
export type AccountId = Branded<'AntigravityAccountId'>
/** Durable run identifier owned by this package. */
export type RunId = Branded<'AntigravityRunId'>
/** Durable normalized-event identifier owned by this package. */
export type RunEventId = Branded<'AntigravityRunEventId'>
/** Durable official AGY process-session identifier owned by this package. */
export type AgySessionId = Branded<'AntigravityAgySessionId'>
/** Durable artifact-reference identifier owned by this package. */
export type ArtifactId = Branded<'AntigravityArtifactId'>
/** Singleton settings row key. */
export type SettingsId = Branded<'AntigravitySettingsId'>

/** Official authentication ownership mode for one account. */
export type AuthMode = 'keyring-single' | 'gemini-api-key' | 'external-worker'
/** Administrator-facing quota mode; neither value authorizes routing decisions. */
export type QuotaMode = 'disabled' | 'cli-text'
/** Run lifecycle state projected from normalized events. */
export type RunStatus = 'starting' | 'running' | 'canceling' | 'completed' | 'failed' | 'canceled' | 'orphaned'
/** Stable run result classification exposed to jobs and parent digests. */
export type OutcomeClass = 'pending' | 'success' | 'failed' | 'failed-with-output' | 'canceled' | 'orphaned'
/** Normalized event kinds eligible for durable storage. */
export type RunEventKind = 'lifecycle' | 'tool-start' | 'tool-end' | 'decision-required' | 'usage' | 'result' | 'diagnostic'

/** Cross-package identifiers retained by durable records. */
export interface ExternalIds {
  readonly ownerSessionId: SessionId
  readonly jobId?: JobId
  readonly credentialRef?: CredentialRef
}
