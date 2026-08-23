/**
 * Project an Antigravity RunManager run onto the host DSH Jobs service.
 *
 * The bridge deliberately keeps the publication boundary in `ctx.jobs.start`:
 * `manager.prepare()` must not allocate a process, while `startPrepared()` is
 * called synchronously from the Job producer after Jobs has completed its
 * owner/controller preflight.  RunManager remains the only lifecycle source
 * of truth; the Job is a projection used for cancellation, output reads, and
 * completion delivery.
 */

const JOB_KIND = 'antigravity'
const JOB_OUTPUT_LIMIT_BYTES = 16_384

/**
 * Prepare a run without publishing execution resources.
 *
 * This tiny wrapper is intentionally kept separate so callers can assert the
 * prepare/start boundary (and so a future host integration can preflight more
 * than one producer without accidentally spawning AGY).
 */
export async function prepareAgyAsJob(manager, request) {
  if (typeof manager?.prepare !== 'function') {
    throw new TypeError('RunManager.prepare() is required for the Jobs bridge')
  }
  return manager.prepare(request)
}

/**
 * Start an AGY run as a native DSH background job.
 *
 * When the Jobs capability is not loaded, the AGY run still starts through the
 * manager directly.  The returned `jobsAvailable: false` marker is explicit so
 * callers can select `antigravity_status(wait=true)` supervision instead of
 * assuming that a Job completion notice will arrive.
 */
export async function startAgyAsJob(ctx, manager, request) {
  const jobs = resolveJobs(ctx)
  const owner = request?.parentAgent ?? request?.owner

  if (!jobs) {
    if (typeof manager?.start !== 'function') {
      throw new TypeError('RunManager.start() is required when DSH Jobs is unavailable')
    }
    const run = await manager.start(request)
    return { jobId: null, jobsAvailable: false, run }
  }

  const prepared = await prepareAgyAsJob(manager, { ...request, jobsExpected: true })
  let run
  const jobId = jobs.start({
    kind: JOB_KIND,
    label: taskLabel(prepared, request),
    owner,
    outputLimitBytes: JOB_OUTPUT_LIMIT_BYTES,
    run: () => {
      // `jobs.start()` invokes this only after owner/controller preflight.  A
      // synchronous return is required by JobHooks; process creation belongs
      // exclusively to RunManager.startPrepared().
      run = manager.startPrepared(prepared)
      if (!run || typeof run !== 'object' || !run.id) {
        throw new TypeError('RunManager.startPrepared() must return a run with an id')
      }
      return {
        cancel: () => {
          // Jobs requires a synchronous, idempotent cancellation request. The
          // manager owns the actual process termination and terminal claim.
          void manager.cancel(run.id, owner)
        },
        done: Promise.resolve(run.done).then(
          summary => toJobOutcome(summary),
          error => ({ status: 'failed', detail: errorDetail(error) }),
        ),
        readOutput: () => readRunOutput(manager, run.id, owner),
      }
    },
  })

  // The registry mints its JobId only after producer.run() returns.  Linking
  // inside that callback would observe an uninitialized outer variable.
  await manager.linkJob?.(run.id, jobId, owner)
  return { jobId, jobsAvailable: true, run }
}

/** Project one persistent-session turn onto a native Job. */
export async function startSessionTurnAsJob(ctx, manager, request) {
  const jobs = resolveJobs(ctx)
  const owner = request?.owner ?? request?.parentAgent
  if (!jobs) {
    const prepared = await manager.prepareSessionTurn(request.sessionId, request.task, owner)
    const run = manager.startSessionTurnPrepared(prepared, request.options)
    return { jobId: null, jobsAvailable: false, run }
  }
  const prepared = await manager.prepareSessionTurn(request.sessionId, request.task, owner)
  let run
  const jobId = jobs.start({
    kind: JOB_KIND,
    label: String(request.task).split(/\r?\n/, 1)[0],
    owner,
    outputLimitBytes: JOB_OUTPUT_LIMIT_BYTES,
    run: () => {
      run = manager.startSessionTurnPrepared(prepared, request.options)
      return {
        cancel: () => { void manager.cancel(run.id, owner) },
        done: Promise.resolve(run.done).then(summary => toJobOutcome(summary), error => ({ status: 'failed', detail: errorDetail(error) })),
        readOutput: () => readRunOutput(manager, run.id, owner),
      }
    },
  })
  await manager.linkJob?.(run.id, jobId, owner)
  return { jobId, jobsAvailable: true, run }
}

/** Map the authoritative RunManager status onto the Jobs lifecycle. */
export function mapRunStatus(status) {
  if (status === 'completed') return 'completed'
  if (status === 'canceled' || status === 'orphaned') return 'killed'
  return 'failed'
}

/** Render one bounded, producer-owned terminal detail string for Job tools. */
export function completionDetail(summary) {
  const state = summary && typeof summary === 'object' ? summary : {}
  const outcome = String(state.outcomeClass ?? state.status ?? 'failed')
  const steps = Number.isFinite(Number(state.toolStepCount)) ? Number(state.toolStepCount) : 0
  const suffix = state.partialOutputAvailable ? ', partial output available' : ''
  return `${outcome}, ${steps} tool steps${suffix}`
}

function resolveJobs(ctx) {
  if (typeof ctx?.get !== 'function') return undefined
  return ctx.get('jobs')
}

function taskLabel(prepared, request) {
  const value = String(prepared?.taskLabel ?? request?.task ?? '').trim()
  return value.split(/\r?\n/, 1)[0].trim()
}

function toJobOutcome(summary) {
  return {
    status: mapRunStatus(summary?.status),
    detail: completionDetail(summary),
  }
}

function errorDetail(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function readRunOutput(manager, runId, owner) {
  if (typeof manager?.readProgress !== 'function') {
    throw new TypeError('RunManager.readProgress() is required for Job output reads')
  }
  return String(manager.readProgress(runId, owner) ?? '')
}
