/**
 * Deterministic run projection replay from authoritative normalized events.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/domain/reducer
 */

import { runRecord, type RunEventRecord, type RunRecord } from './spec.ts'

const TERMINAL = new Set<RunRecord['status']>(['completed', 'failed', 'canceled', 'orphaned'])
const ALLOWED_TRANSITIONS: Readonly<Record<RunRecord['status'], ReadonlySet<RunRecord['status']>>> = {
  starting: new Set(['running', 'failed', 'canceled', 'orphaned']),
  running: new Set(['canceling', 'completed', 'failed', 'canceled', 'orphaned']),
  canceling: new Set(['canceled', 'failed', 'orphaned']),
  completed: new Set(),
  failed: new Set(),
  canceled: new Set(),
  orphaned: new Set(),
}

const IMMUTABLE_FIELDS = [
  'id',
  'ownerSessionId',
  'accountId',
  'taskHash',
  'cwd',
  'startedAt',
] as const satisfies readonly (keyof RunRecord)[]

/** Whether a run state is terminal. */
export function isTerminalRunStatus(status: RunRecord['status']): boolean {
  return TERMINAL.has(status)
}

/**
 * Apply one contiguous event to the current projection.
 *
 * Sequence one carries every required run field in `stateDelta`; later events
 * carry only changed projection fields. Once terminal, status/outcome/endedAt
 * remain first-wins while diagnostic events may still advance the event cursor.
 * @param current - Current projection, absent for sequence one.
 * @param event - Next authoritative event.
 * @returns schema-validated next projection.
 */
export function applyRunEvent(current: RunRecord | undefined, event: RunEventRecord): RunRecord {
  if (current === undefined) {
    if (event.seq !== 1 && event.type !== 'projection-checkpoint') {
      throw new Error(`run ${event.runId} event sequence must start at 1 or a projection checkpoint, got ${event.seq}`)
    }
    const first = runRecord.parse({
      ...event.stateDelta,
      id: event.runId,
      eventSeq: event.seq,
      updatedAt: event.time,
    })
    return first
  }

  const expectedSeq = current.eventSeq + 1
  if (event.seq !== expectedSeq) {
    throw new Error(`run ${event.runId} event sequence mismatch: expected ${expectedSeq}, got ${event.seq}`)
  }

  for (const field of IMMUTABLE_FIELDS) {
    const candidate = event.stateDelta[field]
    if (candidate !== undefined && candidate !== current[field]) {
      throw new Error(`run ${event.runId} event ${event.seq} attempts to change immutable field ${field}`)
    }
  }

  const delta = { ...event.stateDelta }
  const requestedStatus = delta.status
  if (isTerminalRunStatus(current.status)) {
    delete delta.status
    delete delta.outcomeClass
    delete delta.endedAt
  } else if (requestedStatus !== undefined && requestedStatus !== current.status) {
    if (typeof requestedStatus !== 'string' || !(requestedStatus in ALLOWED_TRANSITIONS)) {
      throw new Error(`run ${event.runId} event ${event.seq} has an invalid status value`)
    }
    if (!ALLOWED_TRANSITIONS[current.status].has(requestedStatus as RunRecord['status'])) {
      throw new Error(`invalid Antigravity run transition: ${current.status} -> ${requestedStatus}`)
    }
  }

  return runRecord.parse({
    ...current,
    ...delta,
    id: current.id,
    ownerSessionId: current.ownerSessionId,
    accountId: current.accountId,
    taskHash: current.taskHash,
    cwd: current.cwd,
    startedAt: current.startedAt,
    eventSeq: event.seq,
    updatedAt: event.time,
  })
}

/** Replay a complete ordered stream and reject gaps or mixed run ids. */
export function replayRunEvents(events: readonly RunEventRecord[]): RunRecord | undefined {
  let projection: RunRecord | undefined
  for (const event of events) {
    if (projection !== undefined && projection.id !== event.runId) {
      throw new Error(`event stream mixes run ids ${projection.id} and ${event.runId}`)
    }
    projection = applyRunEvent(projection, event)
  }
  return projection
}
