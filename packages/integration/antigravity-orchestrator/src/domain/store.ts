/**
 * Lifecycle-bound Storage Domain owner for Antigravity durable state.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/domain/store
 */

import { isDeepStrictEqual } from 'node:util'
import { Context, Service } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { Domain, KvTable } from '@deepseek-ai/dsh-storage-domain'
import type { AccountId, AgySessionId, ArtifactId, RunEventId, RunId, SettingsId } from '../types.ts'
import { runEventId } from './ids.ts'
import { replayRunEvents } from './reducer.ts'
import { assertNoPersistedSecrets } from '../security.ts'
import {
  ANTIGRAVITY_SETTINGS_ID,
  accountRecord,
  agySessionRecord,
  antigravityDomainSpec,
  artifactRecord,
  runEventRecord,
  runRecord,
  settingsRecord,
  type AccountRecord,
  type AccountHealthRecord,
  type AgySessionRecord,
  type ArtifactRecord,
  type RunEventRecord,
  type RunRecord,
  type SettingsRecord,
} from './spec.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    antigravityStore: AntigravityDomainStore
  }
}

/** A known run was requested through a different owner session. */
export class RunOwnerMismatchError extends Error {
  /** Requested run. */
  readonly runId: RunId
  /** Session attempting the read. */
  readonly ownerSessionId: SessionId

  constructor(runId: RunId, ownerSessionId: SessionId) {
    super(`session ${ownerSessionId} does not own Antigravity run ${runId}`)
    this.name = 'RunOwnerMismatchError'
    this.runId = runId
    this.ownerSessionId = ownerSessionId
  }
}

/** Statistics from one retention and compaction maintenance pass. */
export interface MaintenanceResult {
  readonly dryRun: boolean
  readonly scannedRuns: number
  readonly expiredRuns: number
  readonly skippedActiveRuns: number
  readonly deletedRuns: number
  readonly deletedEvents: number
  readonly deletedArtifacts: number
  readonly compactedRuns: number
  readonly compactedEvents: number
}

/**
 * Domain-backed state owner. Normalized events are authoritative; `runs` rows
 * are rebuildable query projections. Every event/snapshot pair is serialized
 * by this service and remains explicitly non-transactional.
 */
export class AntigravityDomainStore extends Service {
  static inject = ['storageDomain']

  private domain?: Domain<typeof antigravityDomainSpec>
  private accounts?: KvTable<AccountId, AccountRecord>
  private settingsTable?: KvTable<SettingsId, SettingsRecord>
  private runs?: KvTable<RunId, RunRecord>
  private events?: KvTable<RunEventId, RunEventRecord>
  private sessions?: KvTable<AgySessionId, AgySessionRecord>
  private artifacts?: KvTable<ArtifactId, ArtifactRecord>
  private operationTail: Promise<void> = Promise.resolve()
  private acceptingWrites = false

  constructor(ctx: Context) {
    super(ctx, 'antigravityStore')
  }

  /** Open the domain, reconcile projections, and initialize settings. */
  protected async [Service.init](): Promise<void> {
    const domain = await this.ctx.storageDomain.open(antigravityDomainSpec)
    this.domain = domain
    this.accounts = domain.table('accounts')
    this.settingsTable = domain.table('settings')
    this.runs = domain.table('runs')
    this.events = domain.table('run_events')
    this.sessions = domain.table('agy_sessions')
    this.artifacts = domain.table('artifacts')
    await this.reconcileRunProjections()
    await this.ensureSettings()
    this.acceptingWrites = true
    this.ctx.effect(() => () => this.close(), 'antigravity.domainClose')
  }

  /** Drain store operations and close the owned domain. */
  async close(): Promise<void> {
    this.acceptingWrites = false
    await this.operationTail
    await this.domain?.close()
  }

  /** Current settings, initialized on first service start. */
  settings(): SettingsRecord {
    const value = this.requireSettings().get(ANTIGRAVITY_SETTINGS_ID)
    if (value === undefined) throw new Error('Antigravity settings are not initialized')
    return value
  }

  /** Replace durable settings after schema validation. */
  setSettings(next: SettingsRecord): Promise<void> {
    return this.enqueue(async () => {
      const parsed = settingsRecord.parse(next)
      await this.requireSettings().put(ANTIGRAVITY_SETTINGS_ID, parsed)
    })
  }

  /** List account metadata without credential values. */
  listAccounts(): AccountRecord[] {
    return [...this.requireAccounts().entries()].map(([, account]) => account)
  }

  /** Read one account. */
  getAccount(id: AccountId): AccountRecord | undefined {
    return this.requireAccounts().get(id)
  }

  /** Insert or replace validated account metadata. */
  putAccount(account: AccountRecord): Promise<void> {
    return this.enqueue(async () => {
      const parsed = accountRecord.parse(account)
      await this.requireAccounts().put(parsed.id, parsed)
    })
  }

  /** Atomically update exactly one independent account-health dimension. */
  updateAccountHealth(
    id: AccountId,
    dimension: Exclude<keyof AccountHealthRecord, 'updatedAt'>,
    status: AccountHealthRecord[Exclude<keyof AccountHealthRecord, 'updatedAt'>],
    updatedAt: string,
  ): Promise<AccountRecord> {
    return this.enqueue(() => this.requireAccounts().update(id, current => accountRecord.parse({
      ...current,
      health: { ...current.health, [dimension]: status, updatedAt },
      updatedAt,
    })))
  }

  /** Read one run only through its owning session. */
  getRunForOwner(id: RunId, ownerSessionId: SessionId): RunRecord | undefined {
    const run = this.requireRuns().get(id)
    if (run !== undefined && run.ownerSessionId !== ownerSessionId) {
      throw new RunOwnerMismatchError(id, ownerSessionId)
    }
    return run
  }

  /** Owner-filtered run query in newest-first order. */
  listRunsForOwner(ownerSessionId: SessionId): RunRecord[] {
    return [...this.requireRuns().entries()]
      .map(([, run]) => run)
      .filter(run => run.ownerSessionId === ownerSessionId)
      .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
  }

  /** Package-internal recovery query; never expose this collection to a tool or route. */
  listRunsForRecovery(): RunRecord[] {
    return [...this.requireRuns().entries()].map(([, run]) => run)
  }

  /** Package-internal authoritative event query used by recovery and retention. */
  listEventsForRecovery(id: RunId): RunEventRecord[] {
    return this.listEvents(id)
  }

  /** Owner-filtered event query in sequence order. */
  listEventsForOwner(id: RunId, ownerSessionId: SessionId): RunEventRecord[] {
    const run = this.getRunForOwner(id, ownerSessionId)
    if (run === undefined) return []
    return this.listEvents(id)
  }

  /**
   * Compare one cached run row with authoritative replay for diagnostics.
   * `missing-snapshot` is the allowed event-first crash window; startup repairs it.
   */
  projectionInvariant(id: RunId): 'absent' | 'matched' | 'missing-snapshot' | 'missing-events' | 'mismatch' {
    const events = this.listEvents(id)
    const snapshot = this.requireRuns().get(id)
    if (events.length === 0) return snapshot === undefined ? 'absent' : 'missing-events'
    if (snapshot === undefined) return 'missing-snapshot'
    const rebuilt = replayRunEvents(events)
    return isDeepStrictEqual(snapshot, rebuilt) ? 'matched' : 'mismatch'
  }

  /**
   * Append one event, then update its projection on the same serialized write
   * chain. A crash between writes leaves the event for startup replay.
   */
  appendRunEvent(event: RunEventRecord, nextRun: RunRecord): Promise<void> {
    return this.enqueue(async () => {
      const parsedEvent = runEventRecord.parse(event)
      const parsedRun = runRecord.parse(nextRun)
      assertNoPersistedSecrets(parsedEvent.payload, `run event ${parsedEvent.id} payload`)
      assertNoPersistedSecrets(parsedEvent.stateDelta, `run event ${parsedEvent.id} stateDelta`)
      const key = runEventId(parsedEvent.runId, parsedEvent.seq)
      if (parsedEvent.id !== key) throw new Error(`event id mismatch: expected ${key}, got ${parsedEvent.id}`)
      if (parsedEvent.runId !== parsedRun.id) throw new Error('event/run id mismatch')
      if (parsedEvent.seq !== parsedRun.eventSeq) throw new Error('event/run sequence mismatch')

      const priorEvents = this.listEvents(parsedEvent.runId)
      const priorProjection = replayRunEvents(priorEvents)
      const expected = replayRunEvents([...priorEvents, parsedEvent])
      if (expected === undefined || !isDeepStrictEqual(expected, parsedRun)) {
        throw new Error(`run ${parsedRun.id} projection does not match authoritative event ${parsedEvent.seq}`)
      }
      const snapshot = this.requireRuns().get(parsedRun.id)
      if (snapshot !== undefined && priorProjection !== undefined && !isDeepStrictEqual(snapshot, priorProjection)) {
        throw new Error(`run ${parsedRun.id} snapshot is stale before append; restart reconciliation is required`)
      }

      await this.requireEvents().put(key, parsedEvent)
      await this.requireRuns().put(parsedRun.id, parsedRun)
    })
  }

  /** Insert or replace one AGY session mapping. */
  putAgySession(session: AgySessionRecord): Promise<void> {
    return this.enqueue(async () => {
      const parsed = agySessionRecord.parse(session)
      await this.requireSessions().put(parsed.id, parsed)
    })
  }

  /** Package-internal lookup for idempotent legacy import. */
  getAgySessionForImport(id: AgySessionId): AgySessionRecord | undefined {
    return this.requireSessions().get(id)
  }

  /** Package-internal session recovery query; never exposed to HTTP or tools. */
  listAgySessionsForRecovery(): AgySessionRecord[] {
    return [...this.requireSessions().entries()].map(([, session]) => session)
  }

  /** Insert or replace one workspace artifact reference. */
  putArtifact(artifact: ArtifactRecord): Promise<void> {
    return this.enqueue(async () => {
      const parsed = artifactRecord.parse(artifact)
      await this.requireArtifacts().put(parsed.id, parsed)
    })
  }

  /** Package-internal lookup for idempotent legacy import. */
  getArtifactForImport(id: ArtifactId): ArtifactRecord | undefined {
    return this.requireArtifacts().get(id)
  }

  /**
   * Apply configured retention and event-count bounds. Expired terminal runs
   * delete artifacts first, then events newest-first, then the run row. Other
   * oversized streams receive a replay checkpoint before older events leave.
   */
  maintain(options: { readonly dryRun?: boolean; readonly now?: Date } = {}): Promise<MaintenanceResult> {
    return this.enqueue(async () => {
      const dryRun = options.dryRun ?? false
      const now = options.now ?? new Date()
      if (Number.isNaN(now.getTime())) throw new TypeError('maintenance now must be a valid Date')
      const settings = this.settings()
      const cutoff = now.getTime() - settings.retentionDays * 86_400_000
      const counters = {
        dryRun,
        scannedRuns: 0,
        expiredRuns: 0,
        skippedActiveRuns: 0,
        deletedRuns: 0,
        deletedEvents: 0,
        deletedArtifacts: 0,
        compactedRuns: 0,
        compactedEvents: 0,
      }

      for (const run of this.listRunsForRecovery()) {
        counters.scannedRuns += 1
        const terminal = ['completed', 'failed', 'canceled', 'orphaned'].includes(run.status)
        if (!terminal) counters.skippedActiveRuns += 1
        const terminalAt = Date.parse(run.endedAt ?? run.updatedAt)
        if (terminal && terminalAt < cutoff) {
          counters.expiredRuns += 1
          if (!dryRun) await this.deleteRunData(run.id, counters)
          continue
        }
        await this.compactRunEvents(run.id, settings.maxEventsPerRun, counters, dryRun)
      }

      return Object.freeze({ ...counters })
    })
  }

  private listEvents(runId: RunId): RunEventRecord[] {
    const prefix = `${runId}:`
    return [...this.requireEvents().entries()]
      .filter(([key, event]) => key.startsWith(prefix) && event.runId === runId)
      .map(([, event]) => event)
      .sort((left, right) => left.seq - right.seq)
  }

  private async reconcileRunProjections(): Promise<void> {
    const grouped = new Map<RunId, RunEventRecord[]>()
    for (const [key, event] of this.requireEvents().entries()) {
      const expectedKey = runEventId(event.runId, event.seq)
      if (key !== expectedKey || event.id !== expectedKey) {
        throw new Error(`invalid Antigravity event key ${key}; expected ${expectedKey}`)
      }
      const events = grouped.get(event.runId) ?? []
      events.push(event)
      grouped.set(event.runId, events)
    }

    for (const [runId, events] of grouped) {
      events.sort((left, right) => left.seq - right.seq)
      const rebuilt = replayRunEvents(events)
      if (rebuilt === undefined) continue
      const snapshot = this.requireRuns().get(runId)
      if (!isDeepStrictEqual(snapshot, rebuilt)) {
        await this.requireRuns().put(runId, rebuilt)
      }
    }

    for (const runId of this.requireRuns().keys()) {
      if (!grouped.has(runId)) await this.requireRuns().delete(runId)
    }
  }

  private async deleteRunData(
    runId: RunId,
    counters: { deletedRuns: number; deletedEvents: number; deletedArtifacts: number },
  ): Promise<void> {
    const artifacts = [...this.requireArtifacts().entries()]
      .filter(([, artifact]) => artifact.runId === runId)
    for (const [artifactId] of artifacts) {
      if (await this.requireArtifacts().delete(artifactId)) counters.deletedArtifacts += 1
    }

    const events = this.listEvents(runId).sort((left, right) => right.seq - left.seq)
    for (const event of events) {
      if (await this.requireEvents().delete(event.id)) counters.deletedEvents += 1
    }
    if (await this.requireRuns().delete(runId)) counters.deletedRuns += 1
  }

  private async compactRunEvents(
    runId: RunId,
    maxEvents: number,
    counters: { compactedRuns: number; compactedEvents: number },
    dryRun: boolean,
  ): Promise<void> {
    const events = this.listEvents(runId)
    const removeCount = events.length - maxEvents
    if (removeCount <= 0) return
    counters.compactedRuns += 1
    if (dryRun) return

    const checkpointSource = events[removeCount]
    if (checkpointSource === undefined) throw new Error(`run ${runId} has no checkpoint source`)
    const checkpointProjection = replayRunEvents(events.slice(0, removeCount + 1))
    if (checkpointProjection === undefined) throw new Error(`run ${runId} cannot build a compaction checkpoint`)
    const { id: _id, eventSeq: _eventSeq, updatedAt: _updatedAt, ...stateDelta } = checkpointProjection
    const checkpoint = runEventRecord.parse({
      id: checkpointSource.id,
      runId,
      seq: checkpointSource.seq,
      time: checkpointSource.time,
      kind: 'lifecycle',
      type: 'projection-checkpoint',
      payload: { compactedThroughSeq: checkpointSource.seq, removedEvents: removeCount },
      stateDelta,
    })

    await this.requireEvents().put(checkpoint.id, checkpoint)
    for (const event of events.slice(0, removeCount).reverse()) {
      if (await this.requireEvents().delete(event.id)) counters.compactedEvents += 1
    }
  }

  private async ensureSettings(): Promise<void> {
    if (this.requireSettings().get(ANTIGRAVITY_SETTINGS_ID) !== undefined) return
    const now = new Date().toISOString()
    await this.requireSettings().put(ANTIGRAVITY_SETTINGS_ID, settingsRecord.parse({
      id: ANTIGRAVITY_SETTINGS_ID,
      schemaVersion: 1,
      createdAt: now,
      updatedAt: now,
    }))
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    if (!this.acceptingWrites) return Promise.reject(new Error('Antigravity store is not accepting writes'))
    const result = this.operationTail.then(operation)
    this.operationTail = result.then(() => {}, () => {})
    return result
  }

  private requireAccounts(): KvTable<AccountId, AccountRecord> {
    if (this.accounts === undefined) throw new Error('Antigravity accounts table is unavailable')
    return this.accounts
  }

  private requireSettings(): KvTable<SettingsId, SettingsRecord> {
    if (this.settingsTable === undefined) throw new Error('Antigravity settings table is unavailable')
    return this.settingsTable
  }

  private requireRuns(): KvTable<RunId, RunRecord> {
    if (this.runs === undefined) throw new Error('Antigravity runs table is unavailable')
    return this.runs
  }

  private requireEvents(): KvTable<RunEventId, RunEventRecord> {
    if (this.events === undefined) throw new Error('Antigravity run_events table is unavailable')
    return this.events
  }

  private requireSessions(): KvTable<AgySessionId, AgySessionRecord> {
    if (this.sessions === undefined) throw new Error('Antigravity agy_sessions table is unavailable')
    return this.sessions
  }

  private requireArtifacts(): KvTable<ArtifactId, ArtifactRecord> {
    if (this.artifacts === undefined) throw new Error('Antigravity artifacts table is unavailable')
    return this.artifacts
  }
}

export default AntigravityDomainStore
