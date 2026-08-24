/**
 * Validated idempotent import of a redacted legacy transformation bundle.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/legacy-import
 */

import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { replayRunEvents } from './domain/reducer.ts'
import {
  accountRecord,
  agySessionRecord,
  artifactRecord,
  runEventRecord,
  runRecord,
  settingsRecord,
  type AccountRecord,
  type AgySessionRecord,
  type ArtifactRecord,
  type RunEventRecord,
  type RunRecord,
  type SettingsRecord,
} from './domain/spec.ts'
import type { AntigravityDomainStore } from './domain/store.ts'

const sourceHash = z.string().regex(/^[a-f0-9]{64}$/)

/** Fully validated value-free migration bundle. */
export interface LegacyImportBundle {
  readonly schemaVersion: 1
  readonly generatedAt: string
  readonly sourceSha256: string
  readonly settings: SettingsRecord
  readonly accounts: readonly AccountRecord[]
  readonly runs: readonly RunRecord[]
  readonly runEvents: readonly RunEventRecord[]
  readonly agySessions: readonly AgySessionRecord[]
  readonly artifacts: readonly ArtifactRecord[]
  readonly warnings: readonly string[]
}

/** Import outcome. A second identical import reports zero mutations. */
export interface LegacyImportResult {
  readonly sourceSha256: string
  readonly mutations: number
  readonly skipped: number
  readonly warnings: readonly string[]
}

/** Explicit filesystem capability used only after a verified import. */
export interface LegacyArchivePort {
  /** Rename the source and apply owner-only read-only permissions when supported. */
  renameReadOnly(source: string, target: string): Promise<void>
}

/** Parse and cross-check all records before the first Store mutation. */
export function parseLegacyImportBundle(value: unknown): LegacyImportBundle {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('legacy import bundle must be an object')
  }
  const raw = value as Record<string, unknown>
  if (raw.schemaVersion !== 1) throw new Error('unsupported legacy import bundle version')
  const bundle: LegacyImportBundle = {
    schemaVersion: 1,
    generatedAt: z.iso.datetime({ offset: true }).parse(raw.generatedAt),
    sourceSha256: sourceHash.parse(raw.sourceSha256),
    settings: settingsRecord.parse(raw.settings),
    accounts: z.array(accountRecord).parse(raw.accounts ?? []),
    runs: z.array(runRecord).parse(raw.runs ?? []),
    runEvents: z.array(runEventRecord).parse(raw.runEvents ?? []),
    agySessions: z.array(agySessionRecord).parse(raw.agySessions ?? []),
    artifacts: z.array(artifactRecord).parse(raw.artifacts ?? []),
    warnings: z.array(z.string()).parse(raw.warnings ?? []),
  }
  assertUnique(bundle.accounts, item => item.id, 'account')
  assertUnique(bundle.runs, item => item.id, 'run')
  assertUnique(bundle.runEvents, item => item.id, 'run event')
  assertUnique(bundle.agySessions, item => item.id, 'AGY session')
  assertUnique(bundle.artifacts, item => item.id, 'artifact')

  const eventsByRun = Map.groupBy(bundle.runEvents, event => event.runId)
  for (const run of bundle.runs) {
    const events = (eventsByRun.get(run.id) ?? []).toSorted((left, right) => left.seq - right.seq)
    const replayed = replayRunEvents(events)
    if (!isDeepStrictEqual(replayed, run)) {
      throw new Error(`legacy run ${run.id} does not equal its authoritative event replay`)
    }
    eventsByRun.delete(run.id)
  }
  if (eventsByRun.size > 0) throw new Error(`legacy bundle contains events for unknown run ${eventsByRun.keys().next().value}`)
  return bundle
}

/** Import validated records with conflict detection and deterministic ordering. */
export async function importLegacyBundle(
  store: AntigravityDomainStore,
  value: unknown,
): Promise<LegacyImportResult> {
  const bundle = parseLegacyImportBundle(value)
  let mutations = 0
  let skipped = 0

  const currentSettings = store.settings()
  if (isDeepStrictEqual(currentSettings, bundle.settings)) skipped += 1
  else if (isDefaultSettings(currentSettings)) {
    await store.setSettings(bundle.settings)
    mutations += 1
  } else {
    throw new Error('legacy settings conflict with existing non-default settings')
  }

  for (const account of bundle.accounts.toSorted((left, right) => left.id.localeCompare(right.id))) {
    const result = await putIdempotent(store.getAccount(account.id), account, () => store.putAccount(account), 'account')
    mutations += result.mutations
    skipped += result.skipped
  }

  const eventsByRun = Map.groupBy(bundle.runEvents, event => event.runId)
  for (const run of bundle.runs.toSorted((left, right) => left.id.localeCompare(right.id))) {
    const existing = store.listEventsForRecovery(run.id)
    const incoming = (eventsByRun.get(run.id) ?? []).toSorted((left, right) => left.seq - right.seq)
    if (existing.length > 0) {
      if (!isDeepStrictEqual(existing, incoming) || !isDeepStrictEqual(store.listRunsForRecovery().find(item => item.id === run.id), run)) {
        throw new Error(`legacy run ${run.id} conflicts with existing durable data`)
      }
      skipped += incoming.length + 1
      continue
    }
    const firstEvent = incoming[0]
    if (firstEvent === undefined) throw new Error(`legacy run ${run.id} has no replay events`)
    let projection: RunRecord | undefined
    for (const event of incoming) {
      projection = replayRunEvents(incoming.slice(0, event.seq - firstEvent.seq + 1))
      if (projection === undefined) throw new Error(`legacy run ${run.id} produced no projection at event ${event.seq}`)
      await store.appendRunEvent(event, projection)
      // appendRunEvent durably writes the event and its rebuildable run projection.
      mutations += 2
    }
  }

  for (const session of bundle.agySessions.toSorted((left, right) => left.id.localeCompare(right.id))) {
    const result = await putIdempotent(
      store.getAgySessionForImport(session.id),
      session,
      () => store.putAgySession(session),
      'AGY session',
    )
    mutations += result.mutations
    skipped += result.skipped
  }
  for (const artifact of bundle.artifacts.toSorted((left, right) => left.id.localeCompare(right.id))) {
    const result = await putIdempotent(
      store.getArtifactForImport(artifact.id),
      artifact,
      () => store.putArtifact(artifact),
      'artifact',
    )
    mutations += result.mutations
    skipped += result.skipped
  }

  return {
    sourceSha256: bundle.sourceSha256,
    mutations,
    skipped,
    warnings: bundle.warnings,
  }
}

/** Rename a verified legacy source for one rollback period; no delete operation exists. */
export async function archiveLegacyDirectory(options: {
  readonly source: string
  readonly verifiedSourceSha256: string
  readonly importResult: LegacyImportResult
  readonly archive: LegacyArchivePort
  readonly now?: Date
}): Promise<string> {
  const source = options.source.trim().replace(/[\\/]+$/, '')
  if (source.length === 0) throw new TypeError('legacy source path must be non-empty')
  if (options.verifiedSourceSha256 !== options.importResult.sourceSha256) {
    throw new Error('legacy source hash changed after transformation or does not match the imported bundle')
  }
  const now = options.now ?? new Date()
  if (Number.isNaN(now.getTime())) throw new TypeError('legacy archive timestamp must be a valid Date')
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
  const target = source + '.legacy-readonly.' + stamp
  await options.archive.renameReadOnly(source, target)
  return target
}

async function putIdempotent<T>(
  existing: T | undefined,
  incoming: T,
  put: () => Promise<void>,
  kind: string,
): Promise<{ mutations: number; skipped: number }> {
  if (existing !== undefined) {
    if (!isDeepStrictEqual(existing, incoming)) throw new Error(`legacy ${kind} conflicts with existing durable data`)
    return { mutations: 0, skipped: 1 }
  }
  await put()
  return { mutations: 1, skipped: 0 }
}

function assertUnique<T>(items: readonly T[], key: (item: T) => string, kind: string): void {
  const seen = new Set<string>()
  for (const item of items) {
    const value = key(item)
    if (seen.has(value)) throw new Error(`legacy bundle contains duplicate ${kind} id ${value}`)
    seen.add(value)
  }
}

function isDefaultSettings(settings: SettingsRecord): boolean {
  return settings.quotaMode === 'disabled'
    && settings.retentionDays === 30
    && settings.maxEventsPerRun === 2_000
    && ! settings.persistPrompts
    && ! settings.persistToolPayloads
    && settings.defaultAccountId === undefined
}
