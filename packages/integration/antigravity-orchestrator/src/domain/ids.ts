/**
 * Runtime constructors for identifiers owned by the Antigravity integration.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/domain/ids
 */

import type { AccountId as AccountIdType, AgySessionId as AgySessionIdType, ArtifactId as ArtifactIdType, RunEventId as RunEventIdType, RunId as RunIdType, SettingsId as SettingsIdType } from '../types.ts'

function nonEmptyId(kind: string, value: string): string {
  if (value.length === 0) throw new TypeError(`${kind} must be non-empty`)
  return value
}

/** Brand an account id after validating its wire representation. */
export function AccountId(value: string): AccountIdType { return nonEmptyId('account id', value) as AccountIdType }
/** Brand a run id after validating its wire representation. */
export function RunId(value: string): RunIdType { return nonEmptyId('run id', value) as RunIdType }
/** Brand an AGY process-session id after validating its wire representation. */
export function AgySessionId(value: string): AgySessionIdType { return nonEmptyId('AGY session id', value) as AgySessionIdType }
/** Brand an artifact-reference id after validating its wire representation. */
export function ArtifactId(value: string): ArtifactIdType { return nonEmptyId('artifact id', value) as ArtifactIdType }
/** Brand the fixed settings key after validating its wire representation. */
export function SettingsId(value: string): SettingsIdType { return nonEmptyId('settings id', value) as SettingsIdType }

/**
 * Construct the sortable event key `<run-id>:<12 digit seq>`.
 * @param runId - Owning run.
 * @param seq - Positive event sequence.
 * @returns branded durable event key.
 */
export function runEventId(runId: RunIdType, seq: number): RunEventIdType {
  if (!Number.isSafeInteger(seq) || seq <= 0) {
    throw new TypeError(`run event seq must be a positive safe integer, got ${String(seq)}`)
  }
  return `${runId}:${String(seq).padStart(12, '0')}` as RunEventIdType
}
