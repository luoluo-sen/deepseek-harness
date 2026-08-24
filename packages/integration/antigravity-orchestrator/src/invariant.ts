/**
 * Package-owned runtime invariant for Antigravity run projections.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/invariant
 */

import type { Context } from '@deepseek-ai/cordis'
import type { InvariantInstaller } from '@deepseek-ai/dsh-invariants'
import type { DomainChanged } from '@deepseek-ai/dsh-storage-domain'
import type { RunId } from './types.ts'

const PACKAGE_NAME = '@deepseek-ai/dsh-antigravity-orchestrator'

/** Cordis companion plugin name. */
export const name = 'antigravity-orchestrator-invariant'
/** Services required before the companion can reserve and check package ownership. */
export const inject = ['invariants']

/**
 * Owned relationship: every committed `runs` projection equals replay of its
 * normalized events. An event write may temporarily lead the projection by
 * one operation because event-first recovery is intentional; the subsequent
 * projection write is the commit point checked here.
 */
const install: InvariantInstaller = Object.assign(
  (ctx: Context, fail: (message: string) => never) => {
    ctx.on('domain/changed', (change: DomainChanged) => {
      if (change.domain !== 'antigravity_orchestrator' || change.table !== 'runs') return
      const state = ctx.antigravityStore.projectionInvariant(change.key as RunId)
      if (change.operation === 'put' && state !== 'matched') {
        fail(`run projection '${change.key}' committed with replay state '${state}'`)
      }
      if (change.operation === 'deleted' && state !== 'absent') {
        fail(`run projection '${change.key}' was deleted with replay state '${state}'`)
      }
    })
  },
  { inject: ['antigravityStore'] },
)

/** Register this package's invariant companion. */
export const apply = (ctx: Context): Promise<() => void> =>
  Promise.resolve(ctx.invariants.register(PACKAGE_NAME, install))
