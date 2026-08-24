import { performance } from 'node:perf_hooks'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { Inbox, type Agent } from '@deepseek-ai/dsh-agent'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { JobId } from '@deepseek-ai/dsh-jobs'

function owner(ctx: Context): { agent: Agent; dispose: () => Promise<void> } {
  const fiber = ctx.plugin(() => {})
  const session = Session.create(SessionId('idle-owner'))
  const agent = {
    id: session.id, options: {}, session, inbox: new Inbox(session, { inserted: () => {}, discarded: () => {}, claimed: () => {} }),
    status: 'idle' as const, ctx: fiber.ctx, send: () => {}, followup: () => {},
    steer: () => ({ outcome: Promise.resolve({ status: 'rejected' as const }) }), inject: () => {}, cancel() {},
    runMaintenance: <T>(job: (signal: AbortSignal) => Promise<T>) => job(new AbortController().signal),
    whenIdle: () => Promise.resolve(),
  } as Agent
  return { agent, dispose: () => fiber.dispose() }
}

describe('idle Owner terminal awareness latency', () => {
  it('keeps p95 completion-listener delivery below five seconds across 100 jobs', async () => {
    const ctx = new Context()
    const agents = await ctx.plugin(AgentRegistry)
    const jobs = await ctx.plugin(LocalJobRegistry, { maxConcurrentJobsPerOwner: 100 })
    const owned = owner(ctx)
    const unregister = ctx.agents.register(owned.agent)
    const detach = ctx.jobs.attachController('idle-latency')
    const samples: number[] = []
    const pending = new Map<JobId, number>()
    const done = new Promise<void>((resolve) => {
      let received = 0
      ctx.jobs.onJobDone((snapshot, recipient) => {
        if (recipient !== owned.agent) return
        const started = pending.get(snapshot.id)
        if (started === undefined) return
        samples.push(performance.now() - started)
        pending.delete(snapshot.id)
        received += 1
        if (received === 100) resolve()
      })
    })
    const settlements: Array<(outcome: { status: 'completed' }) => void> = []
    for (let index = 0; index < 100; index += 1) {
      const id = ctx.jobs.start({
        kind: 'antigravity',
        label: `latency-${index}`,
        owner: owned.agent,
        run: () => ({
          cancel: () => {},
          done: new Promise((resolve) => { settlements.push(resolve) }),
        }),
      })
      pending.set(id, performance.now())
    }
    settlements.forEach((resolve) => { resolve({ status: 'completed' }) })
    await done
    const sorted = [...samples].sort((left, right) => left - right)
    const p95 = sorted[Math.ceil(sorted.length * 0.95) - 1] ?? Number.POSITIVE_INFINITY
    console.log(`idle_terminal_awareness_p95_ms=${p95.toFixed(3)}`)
    expect(samples).toHaveLength(100)
    expect(p95).toBeLessThanOrEqual(5_000)
    detach()
    unregister()
    await owned.dispose()
    await jobs.dispose()
    await agents.dispose()
  }, 15_000)
})
