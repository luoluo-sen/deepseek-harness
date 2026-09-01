/**
 * Non-terminal AGY supervision policy. DSH Jobs exclusively owns completion notices.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/supervision
 */

import type { RunId } from './types.ts'

/** Latest replaceable progress summary for one Run. */
export interface ProgressSnapshot {
  readonly runId: RunId
  readonly eventSeq: number
  readonly toolStepCount: number
  readonly lastToolName?: string
  readonly responsePreview?: string
}

/** Immediate owner steering request for an AGY decision. */
export interface DecisionNotice {
  readonly runId: RunId
  readonly eventSeq: number
  readonly text: string
}/**
 * Coalesces progress and emits only decision-required notices. It has no
 * terminal operation; Jobs completion delivery cannot be duplicated here.
 */
export class SupervisionBroker {
  private readonly progress = new Map<RunId, ProgressSnapshot>()
  private readonly decisions: DecisionNotice[] = []

  /** Replace the pending progress snapshot for a Run. */
  updateProgress(snapshot: ProgressSnapshot): void {
    const current = this.progress.get(snapshot.runId)
    if (current !== undefined && snapshot.eventSeq <= current.eventSeq) return
    this.progress.set(snapshot.runId, Object.freeze({ ...snapshot }))
  }

  /** Queue one immediate decision notice in arrival order. */
  requireDecision(notice: DecisionNotice): void {
    this.decisions.push(Object.freeze({ ...notice }))
  }

  /**
   * Withdraw pending decisions for runs that are no longer active. AGY's
   * stream-json input has no answer event, so a decision can only steer or
   * cancel the run — never both.
   */
  dropDecisionsForRuns(inactive: ReadonlySet<RunId>): void {
    for (let index = this.decisions.length - 1; index >= 0; index -= 1) {
      if (inactive.has(this.decisions[index]!.runId)) this.decisions.splice(index, 1)
    }
  }

  /** Consume all immediate decisions; progress remains for the next pre-step digest. */
  takeDecisions(): readonly DecisionNotice[] {
    return this.decisions.splice(0, this.decisions.length)
  }

  /** Read at most one current progress snapshot per Run without consuming it. */
  progressSnapshots(): readonly ProgressSnapshot[] {
    return [...this.progress.values()]
  }

  /** Remove progress once the owner digest has acknowledged that Run. */
  acknowledgeProgress(runId: RunId, eventSeq: number): void {
    const current = this.progress.get(runId)
    if (current !== undefined && current.eventSeq <= eventSeq) this.progress.delete(runId)
  }

  /** Release all non-terminal supervision state during HMR. */
  clear(): void {
    this.progress.clear()
    this.decisions.length = 0
  }

  /** Diagnostics for tests and HMR gates. */
  counts(): { progress: number; decisions: number } {
    return { progress: this.progress.size, decisions: this.decisions.length }
  }
}
