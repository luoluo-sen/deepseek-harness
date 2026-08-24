/**
 * DSH Jobs projection for official AGY runs.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/jobs-bridge
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { JobHooks, JobId, JobOutcome } from '@deepseek-ai/dsh-jobs'
import type { ManagedRun, PrepareRunRequest, RunManager } from './run-manager.ts'
import type { RunRecord } from './domain/spec.ts'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    antigravity: 'antigravity'
  }
}

/** Successfully registered owner-scoped AGY background run. */
export interface StartedRunJob {
  readonly jobId: JobId
  readonly run: ManagedRun
}

/**
 * Prepare without side effects, then let Jobs preflight owner/controller access
 * before `producer.run()` starts AGY. Link the generated id only afterwards.
 */
export async function startRunAsJob(
  ctx: Context,
  manager: RunManager,
  request: PrepareRunRequest,
  owner: Agent,
): Promise<StartedRunJob> {
  const prepared = manager.prepare(request)
  let managed: ManagedRun | undefined
  let linkedResolve!: () => void
  let linkedReject!: (error: unknown) => void
  const linked = new Promise<void>((resolve, reject) => { linkedResolve = resolve; linkedReject = reject })
  const jobRef: { current?: JobId } = {}
  const jobs = ctx.get('jobs')
  if (jobs === undefined) throw new Error('DSH Jobs service is not loaded')
  const jobId = jobs.start({
    kind: 'antigravity',
    label: prepared.taskLabel,
    owner,
    run: (): JobHooks => {
      managed = manager.startPrepared(prepared)
      return runJobHooks(managed, linked, () => jobRef.current)
    },
  })
  jobRef.current = jobId

  if (managed === undefined) throw new Error('Jobs registry returned without starting the Antigravity producer')
  try {
    await managed.linkJob(jobId)
    linkedResolve()
  } catch (error) {
    const linkError = toError(error)
    linkedReject(linkError)
    try {
      await managed.cancel('failed to link DSH JobId')
    } catch (cancelError) {
      throw new AggregateError([linkError, toError(cancelError)], 'failed to link and cancel Antigravity Job')
    }
    throw linkError
  }
  return { jobId, run: managed }
}

function runJobHooks(
  run: ManagedRun,
  linked: Promise<void>,
  getJobId: () => JobId | undefined,
): JobHooks {
  const done = Promise.all([run.done, linked]).then(
    ([record]) => jobOutcome(record, getJobId()),
    (error: unknown) => ({
      status: 'failed' as const,
      detail: 'orchestration-error',
      output: terminalFailure(error),
    }),
  )
  return {
    cancel: (reason) => { void run.cancel(reason) },
    done,
  }
}

/** Map one settled Run projection to the single Jobs terminal outcome. */
export function jobOutcome(run: RunRecord, jobId: JobId | undefined): JobOutcome {
  if (jobId === undefined || run.jobId !== jobId) {
    return {
      status: 'failed',
      detail: 'run-job-disagreement',
      output: terminalNotice(run, 'Run and Job identity disagree; inspect durable run events before retrying.'),
    }
  }
  switch (run.status) {
    case 'completed':
      return { status: 'completed', detail: run.outcomeClass, output: terminalNotice(run, 'No action required.') }
    case 'canceled':
      return { status: 'killed', detail: run.outcomeClass, output: terminalNotice(run, 'Start a new run if the task is still needed.') }
    case 'failed':
    case 'orphaned':
      return {
        status: 'failed',
        detail: run.outcomeClass,
        output: terminalNotice(run, 'Inspect the error, partial output, and artifacts before deciding whether to retry.'),
      }
    case 'starting':
    case 'running':
    case 'canceling':
      return {
        status: 'failed',
        detail: 'run-job-disagreement',
        output: terminalNotice(run, 'Job settled before the Run reached a terminal state.'),
      }
  }
}

function terminalNotice(run: RunRecord, recommendedAction: string): string {
  const artifacts = run.artifactIds.length === 0 ? 'none' : run.artifactIds.join(', ')
  const error = run.errorSummary?.trim() || 'none'
  const partial = run.partialOutputAvailable
    ? run.responsePreview?.trim() || 'partial output is available through the Run record'
    : 'none'
  return [
    `Antigravity run ${run.id}: ${run.status} (${run.outcomeClass}).`,
    `Error: ${error}.`,
    `Partial output: ${partial}.`,
    `Artifacts: ${artifacts}.`,
    `Recommended action: ${recommendedAction}`,
  ].join(' ')
}

function terminalFailure(error: unknown): string {
  const message = toError(error).message
  return `Antigravity Job failed before consistent settlement. Error: ${message}. Partial output: unknown. Artifacts: unknown. Recommended action: inspect durable run events.`
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error
  if (typeof error === 'string') return new Error(error)
  return new Error('unknown Antigravity Job failure')
}
