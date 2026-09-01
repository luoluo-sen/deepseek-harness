/**
 * Official AGY CLI integration for DeepSeek Harness.
 *
 * DSH owns durable orchestration state through one Storage Domain. Official
 * AGY owns Google OAuth and its OS-keyring session; this plugin does not
 * inspect token files or derive a persistent filesystem root.
 * @module @deepseek-ai/dsh-antigravity-orchestrator
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import z from '@deepseek-ai/schemastery'
import { AGY_DASHBOARD_ROUTE_GLOBAL, normalizeAgyRoutePrefix } from './dashboard-route.ts'
import { AntigravityDomainStore } from './domain/store.ts'
import { AntigravityRuntime } from './runtime.ts'

/** Cordis plugin name. */
export const name = 'antigravity-orchestrator'
/** Mandatory DSH capability seams. Jobs and Web remain optional compositions. */
export const inject = ['subagents', 'subprocess', 'tools', 'agents', 'storageDomain', 'credentials']

/** Host plugin configuration. */
export interface Config {
  /** Subagent provider id. */
  providerName?: string
  /** Optional loopback dashboard path. */
  routePrefix?: string
  /** Optional value used to protect non-loopback dashboard calls. */
  adminToken?: string
  /** Administrator quota display policy; never a routing input. */
  quotaMode?: 'disabled' | 'cli-text'
  /** Completed-run retention window. */
  retentionDays?: number
  /** Maximum normalized events retained per run. */
  maxEventsPerRun?: number
  /** Whether sanitized prompts may be retained. Defaults off. */
  persistPrompts?: boolean
  /** Whether sanitized tool payloads may be retained. Defaults off. */
  persistToolPayloads?: boolean
  /** Default run execution mode; a request may still pick per-run. */
  executionMode?: 'persistent' | 'oneshot' | undefined
  /** Explicit extra workspace directories for one-shot `--add-dir`; empty disables it. */
  oneShotAddDirs?: readonly string[] | undefined
  /** One-shot print wait bound, e.g. `30m`. */
  oneShotPrintTimeout?: string | undefined
}

/** Schemastery validator for Config. */
export const Config: z<Config> = z.object({
  providerName: z.string().min(1).default('antigravity'),
  routePrefix: z.string().default('/agy'),
  adminToken: z.string().default(''),
  quotaMode: z.union(['disabled', 'cli-text'] as const).default('disabled'),
  retentionDays: z.number().step(1).min(1).max(3_650).default(30),
  maxEventsPerRun: z.number().step(1).min(100).max(100_000).default(2_000),
  persistPrompts: z.boolean().default(false),
  persistToolPayloads: z.boolean().default(false),
  executionMode: z.union(['persistent', 'oneshot'] as const).default('persistent'),
  oneShotAddDirs: z.array(z.string().min(1)).default([]),
  oneShotPrintTimeout: z.string().pattern(/^\d+(ms|s|m|h)$/).default('30m'),
}) as z<Config>

export { antigravityDomainSpec } from './domain/spec.ts'
export { AntigravityDomainStore, RunOwnerMismatchError } from './domain/store.ts'
export { AccountId, AgySessionId, ArtifactId, RunId, SettingsId, runEventId } from './domain/ids.ts'
export { AntigravityRuntime } from './runtime.ts'
export { AgySessionBroker, persistentSessionArgv } from './agy-session.ts'
export { OfficialAgyExecutor, runOfficialUsage } from './official-executor.ts'
export { RunManager } from './run-manager.ts'
export { SupervisionBroker } from './supervision.ts'
export { deliverPendingDecisions } from './owner-delivery.ts'
export { createTemporaryExport } from './export.ts'
export { importLegacyBundle, archiveLegacyDirectory, parseLegacyImportBundle } from './legacy-import.ts'
export { readQuotaView } from './quota-policy.ts'
export type * from './types.ts'

/**
 * Mount the domain store and project explicit startup configuration into its
 * single durable settings row.
 * @param ctx - Plugin context carrying mandatory DSH capability seams.
 * @param config - Validated plugin configuration.
 */
export async function apply(ctx: Context, config: Config = {}): Promise<void> {
  const routePrefix = normalizeAgyRoutePrefix(config.routePrefix)
  ctx.on('webserver/index-inject', (table) => {
    table.push({ kind: 'global', name: AGY_DASHBOARD_ROUTE_GLOBAL, value: routePrefix })
  })

  const existingStore = ctx.get('antigravityStore')
  if (existingStore === undefined) {
    const fiber = ctx.plugin(AntigravityDomainStore)
    ctx.effect(() => () => fiber.dispose(), 'antigravity.storeFiber')
    await fiber
  }

  const current = ctx.antigravityStore.settings()
  await ctx.antigravityStore.setSettings({
    ...current,
    quotaMode: config.quotaMode ?? 'disabled',
    retentionDays: config.retentionDays ?? 30,
    maxEventsPerRun: config.maxEventsPerRun ?? 2_000,
    persistPrompts: config.persistPrompts ?? false,
    persistToolPayloads: config.persistToolPayloads ?? false,
    updatedAt: new Date().toISOString(),
  })
  const runtime = new AntigravityRuntime(ctx, {
    providerName: config.providerName ?? 'antigravity',
    routePrefix,
    adminToken: config.adminToken ?? '',
    executionMode: config.executionMode ?? 'persistent',
    oneShotOptions: {
      ...(config.oneShotAddDirs === undefined || config.oneShotAddDirs.length === 0 ? {} : { addDirs: config.oneShotAddDirs }),
      printTimeout: config.oneShotPrintTimeout ?? '30m',
    },
  })
  await runtime.start()
}
