/**
 * DeepSeek Harness Antigravity orchestrator.
 *
 * Directly drives the official `agy` CLI through DSH subprocess seams. It does
 * not implement a model reverse proxy, OAuth client, private API adapter,
 * device fingerprint, or quota-triggered account failover.
 */
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { NO_START_CAPABILITIES, resolveChildCwd } from '@deepseek-ai/dsh-subagent'
import { StateStore } from './lib/state.js'
import { RunManager } from './lib/runner.js'
import { mountWeb } from './lib/http.js'
import { buildParentDigest, buildParentDigestFingerprint } from './lib/parent-digest.js'
import { startAgyAsJob, startSessionTurnAsJob } from './lib/job-bridge.js'
import {
  defaultStateDir,
  json,
  normalizeRoutePrefix,
  textBlocksToString,
  withoutUndefined,
} from './lib/utils.js'

export const name = 'antigravity-orchestrator'
export const inject = [
  'subagents',
  'subprocess',
  'tools',
  'agents',
  'sandboxPolicy',
  'approval',
]

export const Config = z.object({
  providerName: z.string().min(1).default('antigravity'),
  stateDir: z.string(),
  routePrefix: z.string().default('/agy'),
  defaultProxy: z.string().default(''),
  defaultRotationMode: z.union(['manual', 'round-robin', 'least-recently-used']).default('round-robin'),
  defaultLoginMethod: z.union(['google-oauth', 'google-cloud-project']).default('google-oauth'),
  enableWeb: z.boolean().default(true),
  adminToken: z.string().default(''),
  rejectUnauthenticatedRemote: z.boolean().default(true),
  allowArbitraryCwd: z.boolean().default(false),
  allowedRoots: z.array(z.string()).default([]),
  // Deprecated: retained only for parentless/admin compatibility parsing.
  allowUnsafeSkipPermissions: z.boolean(),
  maxRunMs: z.number().min(60_000).max(2_147_483_647).default(2 * 60 * 60_000),
  watchdogMarginMs: z.number().min(1_000).max(60 * 60_000).default(60_000),
  disposeGraceMs: z.number().min(100).max(120_000).default(5_000),
  loginGraceMs: z.number().min(100).max(120_000).default(5_000),
  probeTimeoutMs: z.number().min(1_000).max(10 * 60_000).default(90_000),
  quotaTimeoutMs: z.number().min(1_000).max(5 * 60_000).default(30_000),
  quotaEndpointBase: z.string().default(''),
  maxEventMemory: z.number().min(50).max(10_000).default(1_000),
  stderrTailChars: z.number().min(4_096).max(2_000_000).default(128_000),
  loginOutputChars: z.number().min(10_000).max(2_000_000).default(500_000),
  defaultModel: z.string().default(''),
  defaultEffort: z.union(['', 'low', 'medium', 'high']).default('high'),
  defaultAgent: z.string().default(''),
  // Deprecated: use parentlessPermissionMode for parentless/admin calls.
  defaultSandbox: z.boolean(),
  parentlessPermissionMode: z.union(['workspace-write', 'danger-full-access']),
  enforceAgyPermissionEcho: z.boolean(),
  readOnlyStrategy: z.union(['reject']),
  defaultSupervision: z.union(['off', 'errors', 'milestones', 'verbose']).default('milestones'),
  defaultWakeParent: z.boolean().default(false),
  notifyEveryToolSteps: z.number().step(1).min(1).max(100).default(5),
  minProgressIntervalMs: z.number().step(1).min(1_000).max(3_600_000).default(60_000),
  minProgressToolSteps: z.number().step(1).min(1).max(1_000).default(10),
  maxConsecutiveWakes: z.number().step(1).min(1).max(100).default(3),
  runCheckpointIntervalMs: z.number().step(1).min(1_000).max(3_600_000).default(15_000),
  maxStatusWaitMs: z.number().step(1).min(1_000).max(3_600_000).default(600_000),
  parentDigestMaxChars: z.number().step(1).min(500).max(16_000).default(4_000),
  injectParentDigest: z.boolean().default(true),
  sessionIdleTimeoutMs: z.number().step(1).min(0).max(86_400_000).default(30 * 60_000),
  printTimeout: z.string().default('30m'),
  taskPreamble: z.string().default(''),
  taskSuffix: z.string().default(''),
  persistPrompts: z.boolean().default(true),
})

const OBJECT_OUTPUT = {
  schema: { type: 'object', additionalProperties: true, properties: {} },
  render: (_args, value) => [{ type: 'text', text: json(value) }],
}

class AntigravityProvider {
  capabilities = NO_START_CAPABILITIES
  inheritsParentContext = false

  constructor(providerName, manager) {
    this.name = providerName
    this.manager = manager
  }

  async start(request) {
    const parentCwd = request.parent.session.header.cwd
    if (!parentCwd) throw new Error('Antigravity subagent requires a parent session workspace')
    const task = textBlocksToString(request.prompt)
    const cwd = resolveChildCwd('antigravity-orchestrator', undefined, parentCwd)
    const started = await startAgyAsJob(this.manager.ctx, this.manager, {
      source: 'subagent-provider',
      task,
      cwd,
      parentAgent: request.parent,
      lifetimeSignal: request.signal,
    })
    const run = started.run
    return withoutUndefined({
      id: run.id,
      jobId: started.jobId,
      localAgent: undefined,
      result: run.done.then(() => {
        if (run.status === 'completed') {
          return {
            output: [{ type: 'text', text: run.response || 'Antigravity completed without a text response.' }],
            stopReason: 'completed',
          }
        }
        if (run.status === 'canceled') {
          return {
            output: run.response ? [{ type: 'text', text: run.response }] : [],
            stopReason: 'aborted',
          }
        }
        return {
          output: run.response ? [{ type: 'text', text: run.response }] : [],
          stopReason: 'error',
          diagnostic: boundedDiagnostic(run),
        }
      }),
      dispose: async () => {
        if (['starting', 'running', 'canceling'].includes(run.status)) await this.manager.cancel(run.id)
        else await run.done.catch(() => {})
      },
    })
  }
}

export async function apply(ctx, config = {}) {
  const resolved = resolveConfig(config)
  const store = await new StateStore(resolved.stateDir, {
    defaultModel: resolved.defaultModel,
    defaultRotationMode: resolved.defaultRotationMode,
    loginMethod: resolved.defaultLoginMethod,
    defaultEffort: resolved.defaultEffort,
    defaultAgent: resolved.defaultAgent,
    parentlessPermissionMode: resolved.parentlessPermissionMode,
    defaultSandbox: resolved.defaultSandbox,
    defaultSupervision: resolved.defaultSupervision,
    defaultWakeParent: resolved.defaultWakeParent,
    notifyEveryToolSteps: resolved.notifyEveryToolSteps,
    minProgressIntervalMs: resolved.minProgressIntervalMs,
    minProgressToolSteps: resolved.minProgressToolSteps,
    printTimeout: resolved.printTimeout,
    taskPreamble: resolved.taskPreamble,
    taskSuffix: resolved.taskSuffix,
    persistPrompts: resolved.persistPrompts,
  }).init()
  const manager = await new RunManager(ctx, store, resolved).init()
  ctx.effect(() => async () => manager.dispose(), 'antigravity.dispose')

  ctx.subagents.registerProvider(new AntigravityProvider(resolved.providerName, manager))
  registerTools(ctx, manager, store)

  if (resolved.injectParentDigest) {
    const fingerprints = new WeakMap()
    ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      if (decision?.kind !== 'enter' || payload.signal?.aborted) return decision
      const owned = manager.runsForOwner(payload.agent)
      const digest = buildParentDigest(owned, { maxChars: resolved.parentDigestMaxChars })
      if (!digest) return decision
      const fingerprint = buildParentDigestFingerprint(owned, { toolStepBucket: resolved.minProgressToolSteps })
      if (fingerprints.get(payload.agent) === fingerprint) return decision
      fingerprints.set(payload.agent, fingerprint)
      manager.markDigestDelivered(payload.agent)
      return {
        kind: 'enter',
        messages: [
          ...decision.messages,
          createUserMessage({
            content: [{ type: 'text', text: digest }],
            source: { kind: 'plugin', plugin: name, form: 'snapshot', sections: [{ name: 'antigravity-runs', text: digest }] },
          }),
        ],
      }
    }, { prepend: true })
  }

  const promptFiber = ctx.inject(['systemPrompt'], promptCtx => {
    promptCtx.systemPrompt.section({
      name: 'tool:antigravity-orchestrator',
      order: 118,
      text: 'Use antigravity_run to delegate substantial coding work to the official AGY CLI. '
        + 'Set a model slug explicitly when the task requires a particular AGY model. For active supervision, '
        + 'start it in the background, retain the run_id/job_id, and rely on automatic terminal delivery; inspect antigravity_status or antigravity_logs only for telemetry/diagnosis. '
        + 'antigravity_status includes live AGY-reported token usage and derived TPS; antigravity_usage aggregates retained runs by time, account, or model. '
        + 'A quota or rate-limit failure is terminal for that run: this plugin never silently retries or switches accounts.',
    })
  })
  ctx.effect(() => () => promptFiber.dispose(), 'antigravity.optionalSystemPrompt')

  if (resolved.enableWeb) {
    const uiDir = resolve(dirname(fileURLToPath(import.meta.url)), 'ui')
    const webFiber = ctx.inject(['webServer'], webCtx => mountWeb(webCtx, manager, store, resolved, uiDir))
    ctx.effect(() => () => webFiber.dispose(), 'antigravity.optionalWeb')
  }
}

function registerTools(ctx, manager, store) {
  ctx.tools.register(defineTool({
    name: 'antigravity_run',
    description: 'Delegate a coding or analysis task to the official Antigravity CLI. The run inherits the delegating DSH permission snapshot; select an account and AGY model per call. Background mode returns immediately so the parent agent can supervise progress with status/log tools.',
    parameters: {
      task: { type: 'string', required: true, description: 'Self-contained task for Antigravity.' },
      account_id: { type: 'string', description: 'Configured account profile id. Omit to use the configured routing policy.' },
      model: { type: 'string', description: 'AGY model slug from `agy models`. Omit for account/global/CLI default.' },
      effort: { type: 'string', enum: ['low', 'medium', 'high'], description: 'Reasoning effort override.' },
      agent: { type: 'string', description: 'AGY agent name from `agy agents`.' },
      cwd: { type: 'string', description: 'Working directory. Defaults to the parent DSH session workspace.' },
      print_timeout: { type: 'string', description: 'AGY duration such as 15m or 1h.' },
      background: { type: 'boolean', description: 'Defaults to true. Return a run id immediately for supervised work.' },
      supervision: { type: 'string', enum: ['off', 'errors', 'milestones', 'verbose'], description: 'How much progress is delivered to the parent Agent.' },
      wake_parent: { type: 'boolean', description: 'Deprecated compatibility flag. Terminal delivery is always automatic; ordinary progress is coalesced.' },
      output_path: { type: 'string', description: 'Optional authorized workspace path for a structured final artifact.' },
    },
    output: OBJECT_OUTPUT,
    async execute(args, exec) {
      validateTask(args.task)
      const background = args.background !== false
      if (exec.signal.aborted) throw abortError()
      const request = {
        source: 'model-tool',
        task: args.task,
        accountId: args.account_id,
        model: args.model,
        effort: args.effort,
        agent: args.agent,
        cwd: args.cwd,
        printTimeout: args.print_timeout,
        supervision: args.supervision,
        wakeParent: args.wake_parent,
        outputPath: args.output_path,
        parentAgent: exec.agent,
        lifetimeSignal: background ? undefined : exec.signal,
      }
      const started = background
        ? await startAgyAsJob(ctx, manager, request)
        : { run: await manager.start(request), jobId: null, jobsAvailable: false }
      const run = started.run
      if (background) return withoutUndefined({
        kind: 'background',
        runId: run.id,
        jobId: started.jobId,
        jobsAvailable: started.jobsAvailable,
        status: run.status,
        accountId: run.accountId,
        model: run.model || 'CLI default',
        dashboardUrl: manager.runSummary(run).dashboardUrl,
        eventSeq: run.eventSeq,
        next: started.jobsAvailable
          ? 'Use job_output for Job completion/output; antigravity_status/logs remain the AGY telemetry view.'
          : 'Terminal delivery is automatic. Use antigravity_status(wait=true, since_event=eventSeq) only when blocked; cancel with antigravity_cancel.',
      })
      await run.done
      return withoutUndefined({ kind: 'foreground', ...manager.runSummary(run), response: run.response })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_followup',
    description: 'Continue a specific official AGY conversation in a new process using its conversation id; the new delegation inherits the current parent DSH permission snapshot.',
    parameters: {
      conversation_id: { type: 'string', required: true, description: 'Conversation id returned by a previous AGY result.' },
      task: { type: 'string', required: true, description: 'Follow-up turn.' },
      account_id: { type: 'string', description: 'Normally use the same account as the original conversation.' },
      model: { type: 'string', description: 'Optional model override.' },
      effort: { type: 'string', enum: ['low', 'medium', 'high'] },
      cwd: { type: 'string' },
      background: { type: 'boolean', description: 'Defaults to true.' },
      supervision: { type: 'string', enum: ['off', 'errors', 'milestones', 'verbose'] },
      wake_parent: { type: 'boolean', description: 'Deprecated compatibility flag. Terminal delivery is automatic.' },
      output_path: { type: 'string', description: 'Optional authorized structured artifact path.' },
    },
    output: OBJECT_OUTPUT,
    async execute(args, exec) {
      validateTask(args.task)
      if (!args.conversation_id?.trim()) throw new Error('conversation_id is required')
      const known = store.snapshot().conversations[args.conversation_id]
      const background = args.background !== false
      const request = {
        source: 'model-followup',
        task: args.task,
        conversationId: args.conversation_id,
        accountId: args.account_id || known?.accountId,
        model: args.model,
        effort: args.effort,
        cwd: args.cwd || known?.cwd,
        supervision: args.supervision,
        wakeParent: args.wake_parent,
        outputPath: args.output_path,
        parentAgent: exec.agent,
        lifetimeSignal: background ? undefined : exec.signal,
      }
      const started = background
        ? await startAgyAsJob(ctx, manager, request)
        : { run: await manager.start(request), jobId: null, jobsAvailable: false }
      const run = started.run
      if (background) return withoutUndefined({ kind: 'background', runId: run.id, jobId: started.jobId, jobsAvailable: started.jobsAvailable, conversationId: args.conversation_id, accountId: run.accountId, status: run.status })
      await run.done
      return withoutUndefined({ kind: 'foreground', ...manager.runSummary(run), response: run.response })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_session_start',
    description: 'Start a long-lived official AGY stream-json session. The process inherits the delegating DSH permission snapshot, stays open for serialized antigravity_send turns, and is owner-scoped.',
    parameters: {
      account_id: { type: 'string' },
      model: { type: 'string' },
      effort: { type: 'string', enum: ['low', 'medium', 'high'] },
      agent: { type: 'string' },
      cwd: { type: 'string' },
      conversation_id: { type: 'string', description: 'Conversation id for cold resume.' },
      idle_timeout_ms: { type: 'number', description: 'Close the idle session after this many milliseconds.' },
    },
    output: OBJECT_OUTPUT,
    async execute(args, exec) {
      return withoutUndefined({ session: await manager.startSession({
        source: 'model-session',
        task: 'persistent AGY session',
        accountId: args.account_id,
        model: args.model,
        effort: args.effort,
        agent: args.agent,
        cwd: args.cwd,
        conversationId: args.conversation_id,
        idleTimeoutMs: args.idle_timeout_ms,
        parentAgent: exec.agent,
      }) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_send',
    description: 'Send one serialized turn to an existing AGY session. A second turn is rejected until the official result for the current turn arrives.',
    parameters: {
      session_id: { type: 'string', required: true },
      task: { type: 'string', required: true },
      background: { type: 'boolean', description: 'Return a turn/run id immediately; defaults to true.' },
    },
    output: OBJECT_OUTPUT,
    async execute(args, exec) {
      validateTask(args.task)
      const started = args.background !== false
        ? await startSessionTurnAsJob(ctx, manager, { sessionId: args.session_id, task: args.task, owner: exec.agent, options: {} })
        : { run: await manager.sendSession(args.session_id, args.task, exec.agent, { signal: exec.signal }), jobId: null, jobsAvailable: false }
      const run = started.run
      if (args.background !== false) return withoutUndefined({ kind: 'background', sessionId: args.session_id, runId: run.id, turnId: run.turnId, jobId: started.jobId, jobsAvailable: started.jobsAvailable })
      await run.done
      return withoutUndefined({ kind: 'foreground', sessionId: args.session_id, ...manager.runSummary(run), response: run.response })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_session_status',
    description: 'Read owner-scoped persistent AGY session state and current turn identity.',
    parameters: { session_id: { type: 'string' } },
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => args.session_id
      ? withoutUndefined({ session: manager.expectSessionOwned(args.session_id, exec.agent) && manager.sessionSummary(manager.expectSessionOwned(args.session_id, exec.agent)) })
      : withoutUndefined({ sessions: manager.listSessionsForOwner(exec.agent) }),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_session_close',
    description: 'Gracefully close an owner-scoped AGY session by ending stdin and awaiting the process tree.',
    parameters: { session_id: { type: 'string', required: true } },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => withoutUndefined({ session: await manager.closeSession(args.session_id, exec.agent) }),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_cancel_turn',
    description: 'Cancel the active turn and terminate the session; the official protocol has no safe mid-turn control frame.',
    parameters: { session_id: { type: 'string', required: true } },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => withoutUndefined({ session: await manager.cancelSessionTurn(args.session_id, exec.agent) }),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_status',
    description: 'Inspect owned Antigravity runs. With wait=true, wait for a newer event, terminal state, timeout, or abort using the event cursor.',
    parameters: {
      run_id: { type: 'string' },
      wait: { type: 'boolean', description: 'Wait for eventSeq to advance or terminal state.' },
      timeout_ms: { type: 'number', description: 'Positive wait bound, capped by plugin configuration.' },
      since_event: { type: 'integer', description: 'Last eventSeq already observed.' },
    },
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      if (!args.run_id) return withoutUndefined({ runs: manager.listRunsForOwner(exec.agent) })
      if (args.wait === true) {
        await manager.waitStatus(args.run_id, {
          sinceEvent: args.since_event,
          timeoutMs: args.timeout_ms,
          signal: exec.signal,
          owner: exec.agent,
        })
      }
      return withoutUndefined({ run: manager.runSummary(manager.expectRunOwned(args.run_id, exec.agent)) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_usage',
    description: 'Aggregate persisted Antigravity usage and derived throughput by time window, account, or model. Token totals are AGY-reported; cache-read tokens remain separate and TPS is derived from AGY response durations.',
    parameters: {
      hours: { type: 'number', description: 'Positive lookback window in hours. Defaults to 24; omit all_time=false for the default.' },
      all_time: { type: 'boolean', description: 'Use every retained run and ignore hours.' },
      account_id: { type: 'string', description: 'Optional account filter.' },
      model: { type: 'string', description: 'Optional exact model filter.' },
    },
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async args => {
      const hours = Number(args.hours ?? 24)
      if (!args.all_time && (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365)) {
        throw new Error('hours must be a positive number no greater than 8760')
      }
      return withoutUndefined(manager.usageSummary({
        sinceMs: args.all_time ? undefined : Date.now() - hours * 60 * 60_000,
        accountId: args.account_id,
        model: args.model,
      }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_logs',
    description: 'Read a bounded, sanitized tail of AGY lifecycle and stream events for supervision. Tool parameters and outputs are hidden by default.',
    parameters: {
      run_id: { type: 'string', required: true },
      limit: { type: 'integer', description: '1-200 events; defaults to 50.' },
      include_tool_payloads: { type: 'boolean', description: 'Expose tool parameters/output to the parent model; may contain source or secrets.' },
    },
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => withoutUndefined(await manager.logs(args.run_id, { limit: args.limit, includeToolPayloads: args.include_tool_payloads === true, owner: exec.agent })),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_cancel',
    description: 'Cancel one active Antigravity process tree and wait for it to reach quiescence.',
    parameters: { run_id: { type: 'string', required: true } },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => withoutUndefined({ run: await manager.cancel(args.run_id, exec.agent) }),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_accounts',
    description: 'List configured Antigravity account profiles, model catalogs, official model quota observations, proxy-presence flags, and health. Secrets are never returned. Set refresh=true to refresh every enabled account before returning.',
    parameters: { refresh: { type: 'boolean', description: 'Refresh official quota for every enabled account before returning.' } },
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async args => {
      if (args.refresh === true) {
        for (const account of manager.publicState().accounts.filter(item => item.enabled)) await manager.refreshQuota(account.id)
      }
      const state = manager.publicState()
      return withoutUndefined({ accounts: state.accounts, routing: state.settings.rotationMode })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_quota',
    description: 'Read or refresh one account’s official Antigravity/Cloud Code model quota, including remaining percentages, reset times, tier, and explicit authentication/API errors. No OAuth tokens are returned.',
    parameters: {
      account_id: { type: 'string', description: 'Configured account profile id. Omit to use the configured default account.' },
      refresh: { type: 'boolean', description: 'Refresh from the official endpoint. Defaults to true.' },
    },
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async args => {
      const accountId = args.account_id || manager.store.getSettings().defaultAccountId
      if (!accountId) throw new Error('no default Antigravity account configured')
      const result = args.refresh === false ? manager.getAccountQuota(accountId) : await manager.refreshQuota(accountId)
      return withoutUndefined(result)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_probe',
    description: 'Run official `agy models` and `agy agents` for one account profile to verify CLI resolution, authentication, proxy reachability, and discover selectable models.',
    parameters: { account_id: { type: 'string', required: true } },
    output: OBJECT_OUTPUT,
    execute: async args => withoutUndefined(await manager.probeAccount(args.account_id)),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_login',
    description: 'Start an official AGY login owned by the web dashboard. The plugin automatically selects the configured login method, exposes authorization URLs, and accepts a pasted callback code without requiring a second terminal.',
    parameters: { account_id: { type: 'string', required: true } },
    output: OBJECT_OUTPUT,
    execute: async args => withoutUndefined({ login: await manager.startLogin(args.account_id), dashboardUrl: manager.dashboardUrl() }),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_export',
    description: 'Create a complete ZIP archive for one run containing metadata, prompt when enabled, raw AGY NDJSON, stderr, and final result. The archive can contain sensitive project data.',
    parameters: { run_id: { type: 'string', required: true } },
    output: OBJECT_OUTPUT,
    execute: async (args, exec) => withoutUndefined(await manager.createExport(args.run_id, exec.agent)),
  }))

  ctx.tools.register(defineTool({
    name: 'antigravity_dashboard',
    description: 'Return the local Antigravity account, model, login, run-monitoring, and log-export dashboard URL.',
    parameters: {},
    output: OBJECT_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async () => withoutUndefined({ url: manager.dashboardUrl(), route: manager.config.routePrefix }),
  }))
}

function resolveConfig(config) {
  const routePrefix = normalizeRoutePrefix(config.routePrefix ?? '/agy')
  const stateDir = resolve(config.stateDir?.trim() || defaultStateDir())
  const allowedRoots = (config.allowedRoots?.length ? config.allowedRoots : [process.cwd()]).map(root => resolve(root))
  return {
    providerName: config.providerName ?? 'antigravity',
    stateDir,
    routePrefix,
    enableWeb: config.enableWeb ?? true,
    defaultProxy: config.defaultProxy?.trim() ?? '',
    defaultRotationMode: config.defaultRotationMode ?? 'round-robin',
    defaultLoginMethod: config.defaultLoginMethod ?? 'google-oauth',
    adminToken: config.adminToken ?? '',
    rejectUnauthenticatedRemote: config.rejectUnauthenticatedRemote ?? true,
    allowArbitraryCwd: config.allowArbitraryCwd ?? false,
    allowedRoots,
    allowUnsafeSkipPermissions: config.allowUnsafeSkipPermissions ?? false,
    maxRunMs: config.maxRunMs ?? 2 * 60 * 60_000,
    watchdogMarginMs: config.watchdogMarginMs ?? 60_000,
    disposeGraceMs: config.disposeGraceMs ?? 5_000,
    loginGraceMs: config.loginGraceMs ?? 5_000,
  probeTimeoutMs: config.probeTimeoutMs ?? 90_000,
    quotaTimeoutMs: config.quotaTimeoutMs ?? 30_000,
    quotaEndpointBase: config.quotaEndpointBase?.trim() ?? '',
    maxEventMemory: config.maxEventMemory ?? 1_000,
    stderrTailChars: config.stderrTailChars ?? 128_000,
    loginOutputChars: config.loginOutputChars ?? 500_000,
    defaultModel: config.defaultModel ?? '',
    defaultEffort: config.defaultEffort ?? 'high',
    defaultAgent: config.defaultAgent ?? '',
    defaultSandbox: config.defaultSandbox,
    parentlessPermissionMode: config.parentlessPermissionMode
      ?? (config.defaultSandbox === false ? 'danger-full-access' : 'workspace-write'),
    enforceAgyPermissionEcho: config.enforceAgyPermissionEcho ?? true,
    readOnlyStrategy: config.readOnlyStrategy ?? 'reject',
    defaultSupervision: config.defaultSupervision ?? 'milestones',
    defaultWakeParent: config.defaultWakeParent ?? false,
    notifyEveryToolSteps: config.notifyEveryToolSteps ?? 5,
    minProgressIntervalMs: config.minProgressIntervalMs ?? 60_000,
    minProgressToolSteps: config.minProgressToolSteps ?? 10,
    maxConsecutiveWakes: config.maxConsecutiveWakes ?? 3,
    runCheckpointIntervalMs: config.runCheckpointIntervalMs ?? 15_000,
    maxStatusWaitMs: config.maxStatusWaitMs ?? 600_000,
    parentDigestMaxChars: config.parentDigestMaxChars ?? 4_000,
    injectParentDigest: config.injectParentDigest ?? true,
    sessionIdleTimeoutMs: config.sessionIdleTimeoutMs ?? 30 * 60_000,
    printTimeout: config.printTimeout ?? '30m',
    taskPreamble: config.taskPreamble ?? '',
    taskSuffix: config.taskSuffix ?? '',
    persistPrompts: config.persistPrompts ?? true,
  }
}

function validateTask(value) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('task must be a non-empty string')
}

function boundedDiagnostic(run) {
  const flags = [run.authRequired ? 'authentication-required' : '', run.quotaLimited ? 'quota-limited-without-failover' : ''].filter(Boolean)
  const text = `${run.error || 'Antigravity run failed'}${flags.length ? ` [${flags.join(', ')}]` : ''}`
  return Buffer.from(text).subarray(0, 4096).toString('utf8')
}

function abortError() {
  const error = new Error('tool call aborted before Antigravity startup')
  error.name = 'AbortError'
  return error
}
