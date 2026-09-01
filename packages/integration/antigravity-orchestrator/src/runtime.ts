/**
 * Cordis runtime composition for the Antigravity integration.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/runtime
 */

import { Context, Service } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SubagentProvider, SubagentResult, ResolvedSubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { AccountId, RunId as RunIdType } from './types.ts'
import type { RunRecord } from './domain/spec.ts'
import type { AntigravityDomainStore } from './domain/store.ts'
import { RunId } from './domain/ids.ts'
import { OfficialAgyExecutor, runOfficialUsage } from './official-executor.ts'
import { RunManager, type ManagedRun, type RunExecutionUpdate } from './run-manager.ts'
import { startRunAsJob } from './jobs-bridge.ts'
import { publicAccountDto } from './public-dto.ts'
import { publicAuthView } from './auth-policy.ts'
import { readQuotaView } from './quota-policy.ts'
import { buildParentDigest } from './parent-digest.ts'
import { SupervisionBroker } from './supervision.ts'
import { mountHttp } from './http.ts'
import { installParentDigest } from './parent-digest.ts'

declare module '@deepseek-ai/dsh-agent' {}
declare module '@deepseek-ai/cordis' {
  interface Context { antigravityRuntime: AntigravityRuntime }
}

/** Runtime service exposed to the optional HTTP adapter and host tools. */
export class AntigravityRuntime extends Service {
  static inject = ['subprocess', 'credentials', 'storageDomain', 'antigravityStore', 'subagents', 'tools', 'agents']
  readonly supervision = new SupervisionBroker()
  private readonly disposers: Array<() => void> = []
  private managerValue: RunManager | undefined

  /** Durable Store exposed to the HTTP adapter without exposing Cordis context. */
  get store(): AntigravityDomainStore { return this.ctx.antigravityStore }

  /** Active Run manager. Access before runtime start is a composition error. */
  get manager(): RunManager {
    if (this.managerValue === undefined) throw new Error('Antigravity runtime has not started')
    return this.managerValue
  }

  constructor(ctx: Context, private readonly config: {
    providerName: string
    routePrefix: string
    adminToken: string
    executionMode?: 'persistent' | 'oneshot'
    oneShotOptions?: { addDirs?: readonly string[]; printTimeout?: string }
  }) {
    super(ctx, 'antigravityRuntime')
  }

  /** Boot Store-backed Manager, Provider, tools, and optional Web route. */
  async start(): Promise<void> {
    if (this.managerValue !== undefined) throw new Error('Antigravity runtime already started')
    const executor = new OfficialAgyExecutor(this.ctx.subprocess, this.ctx.credentials, this.ctx.antigravityStore, 5_000, {
      ...(this.config.oneShotOptions?.addDirs === undefined ? {} : { addDirs: this.config.oneShotOptions.addDirs }),
      ...(this.config.oneShotOptions?.printTimeout === undefined ? {} : { printTimeout: this.config.oneShotOptions.printTimeout }),
    })
    const manager = await RunManager.open({
      store: this.ctx.antigravityStore,
      executor,
      onUpdate: (runId, update, eventSeq) => { this.observeUpdate(runId, update, eventSeq) },
    })
    this.managerValue = manager
    try {
      const provider: SubagentProvider = {
        name: this.config.providerName,
        capabilities: { agentOptions: false, outputSchema: false, depthLimit: false, toolFilter: false, persona: false },
        inheritsParentContext: false,
        start: request => this.startSubagent(manager, request),
      }
      this.disposers.push(this.ctx.subagents.registerProvider(provider))
      this.disposers.push(this.registerTools(manager))
      this.disposers.push(mountHttp(this.ctx, this, this.config.routePrefix, this.config.adminToken))
      this.disposers.push(installParentDigest(this.ctx, this.ctx.antigravityStore, manager, this.supervision))
      this.ctx.effect(() => () => this.dispose(), 'antigravity.runtimeDispose')
    } catch (error) {
      while (this.disposers.length > 0) {
        const disposer = this.disposers.pop()
        disposer?.()
      }
      this.managerValue = undefined
      await manager.dispose()
      throw error
    }
  }

  /** Start one owned run, using the configured default account and mode. */
  startOwned(task: string, owner: Agent, cwd?: string, executionMode?: 'persistent' | 'oneshot'): ManagedRun {
    const accountId = this.defaultAccountId()
    const request = {
      ownerSessionId: owner.session.id,
      accountId,
      task,
      cwd: cwd ?? owner.session.header.cwd ?? '',
      ...(executionMode === undefined ? {} : { executionMode }),
    }
    if (!request.cwd) throw new Error('Antigravity owner session has no workspace cwd')
    return this.manager.startPrepared(this.manager.prepare({
      ...request,
      executionMode: request.executionMode ?? this.config.executionMode ?? 'persistent',
    }))
  }

  /** Start a dashboard-owned run after explicit owner-session validation. */
  startForOwner(task: string, ownerSessionId: string, cwd: string): ManagedRun {
    if (task.trim().length === 0) throw new Error('Antigravity task must be non-empty')
    if (cwd.trim().length === 0) throw new Error('Antigravity cwd must be non-empty')
    return this.manager.startPrepared(this.manager.prepare({
      ownerSessionId: SessionId(ownerSessionId),
      accountId: this.defaultAccountId(),
      task,
      cwd,
    }))
  }

  /** Value-free account list for UI/API. */
  async publicAccounts() {
    const accounts = this.ctx.antigravityStore.listAccounts()
    return Promise.all(accounts.map(async account => publicAccountDto(account, await publicAuthView(account, this.ctx.credentials))))
  }

  /** Value-free owned Run list. */
  publicRuns(ownerSessionId: string) {
    return this.ctx.antigravityStore.listRunsForOwner(SessionId(ownerSessionId)).map(publicRunDto)
  }

  /** Build one owner digest without mutating it. */
  digest(ownerSessionId: string, maxChars = 4_000) {
    return buildParentDigest(this.ctx.antigravityStore, SessionId(ownerSessionId), maxChars)
  }

  /** Display-only quota view. */
  quota(administrator = false) {
    const mode = this.ctx.antigravityStore.settings().quotaMode
    return readQuotaView(mode, {
      administrator,
      ...(mode === 'cli-text' ? {
        runner: {
          runUsage: () => runOfficialUsage(
            this.ctx.subprocess,
            this.ctx.credentials,
            this.ctx.antigravityStore,
            this.defaultAccountId(),
          ),
        },
      } : {}),
    })
  }

  /** Dispose Manager, provider, tools, and supervision resources in order. */
  async dispose(): Promise<void> {
    this.supervision.clear()
    while (this.disposers.length > 0) {
      const disposer = this.disposers.pop()
      disposer?.()
    }
    const manager = this.managerValue
    this.managerValue = undefined
    await manager?.dispose()
  }

  private defaultAccountId(): AccountId {
    const accounts = this.ctx.antigravityStore.listAccounts().filter(account => account.enabled)
    const selected = this.ctx.antigravityStore.settings().defaultAccountId
    const account = accounts.find(item => item.id === selected) ?? accounts[0]
    if (account === undefined) throw new Error('no enabled Antigravity account is configured')
    return account.id
  }

  private observeUpdate(runId: RunIdType, update: RunExecutionUpdate, eventSeq: number): void {
    if (update.decisionRequired !== undefined) {
      this.supervision.requireDecision({ runId, eventSeq, text: update.decisionRequired })
    }
    const delta = update.stateDelta ?? {}
    const toolStepCount = typeof delta.toolStepCount === 'number' ? delta.toolStepCount : 0
    const lastToolName = typeof delta.lastToolName === 'string' ? delta.lastToolName : undefined
    const responsePreview = typeof delta.responsePreview === 'string' ? delta.responsePreview : update.responsePreview
    if (toolStepCount > 0 || lastToolName !== undefined || responsePreview !== undefined) {
      this.supervision.updateProgress({
        runId,
        eventSeq,
        toolStepCount,
        ...(lastToolName === undefined ? {} : { lastToolName }),
        ...(responsePreview === undefined ? {} : { responsePreview }),
      })
    }
  }

  private startSubagent(manager: RunManager, request: ResolvedSubagentStartRequest) {
    const task = contentToText(request.prompt)
    const accountId = this.defaultAccountId()
    const cwd = request.parent.session.header.cwd
    if (!cwd) throw new Error('parent session has no workspace cwd')
    const managed = manager.startPrepared(manager.prepare({
      ownerSessionId: request.parent.session.id,
      accountId,
      task,
      cwd,
      taskLabel: request.label ?? task.slice(0, 160),
    }))
    return Promise.resolve({
      id: SessionId(managed.id),
      localAgent: undefined,
      result: managed.done.then(run => runResult(run)),
      dispose: async () => { await managed.cancel('subagent disposed'); await managed.done.catch(() => {}) },
    })
  }

  private registerTools(manager: RunManager): () => void {
    const runTool = this.ctx.tools.register(defineTool({
      name: 'antigravity_run',
      description: 'Run a task through the official Antigravity CLI. Background runs are owned by the current DSH Agent and complete through DSH Jobs.',
      parameters: {
        task: { type: 'string', required: true, description: 'Self-contained coding task.' },
        cwd: { type: 'string', description: 'Optional workspace directory.' },
        background: { type: 'boolean', description: 'Use DSH Jobs and return immediately. Defaults true.' },
        execution_mode: { type: 'string', description: "'persistent' keeps a conversational process; 'oneshot' runs one headless turn that exits. Defaults to the deployment mode." },
      },
      output: {
        schema: { type: 'object', additionalProperties: false, properties: { runId: { type: 'string', required: true }, jobId: { type: 'string' }, status: { type: 'string', required: true } } },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      execute: async (args, exec) => {
        if (!exec.agent) throw new Error('antigravity_run requires an Agent owner')
        const background = args.background !== false
        const executionMode = args.execution_mode === 'oneshot' || args.execution_mode === 'persistent'
          ? args.execution_mode
          : undefined
        if (background && this.ctx.get('jobs') !== undefined) {
          const started = await startRunAsJob(this.ctx, manager, {
            ownerSessionId: exec.agent.session.id,
            accountId: this.defaultAccountId(),
            task: args.task,
            cwd: args.cwd ?? exec.agent.session.header.cwd ?? '',
            ...(executionMode === undefined ? {} : { executionMode }),
          }, exec.agent)
          return { runId: started.run.id, jobId: started.jobId, status: started.run.snapshot()?.status ?? 'starting' }
        }
        const run = this.startOwned(args.task, exec.agent, args.cwd, executionMode)
        if (background) return { runId: run.id, status: run.snapshot()?.status ?? 'starting' }
        const final = await run.done
        return { runId: final.id, status: final.status, responsePreview: final.responsePreview ?? '' }
      },
    }))
    const statusTool = this.ctx.tools.register(defineTool({
      name: 'antigravity_status',
      description: 'Inspect owned Antigravity runs by the current event-sourced Store projection.',
      parameters: { run_id: { type: 'string', description: 'Optional owned run id.' } },
      output: { schema: { type: 'object', additionalProperties: true, properties: {} }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      isConcurrencySafe: () => true,
      execute: (args, exec) => {
        if (!exec.agent) throw new Error('antigravity_status requires an Agent owner')
        if (!args.run_id) return Promise.resolve({ runs: this.publicRuns(exec.agent.session.id) })
        const run = this.ctx.antigravityStore.getRunForOwner(RunId(args.run_id), exec.agent.session.id)
        return Promise.resolve({ run: run === undefined ? null : publicRunDto(run) })
      },
    }))
    const cancelTool = this.ctx.tools.register(defineTool({
      name: 'antigravity_cancel',
      description: 'Cancel an owned Antigravity run and await process-tree cleanup.',
      parameters: { run_id: { type: 'string', required: true } },
      output: { schema: { type: 'object', additionalProperties: false, properties: { canceled: { type: 'boolean', required: true } } }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      execute: async (args, exec) => {
        if (!exec.agent) throw new Error('antigravity_cancel requires an Agent owner')
        this.ctx.antigravityStore.getRunForOwner(RunId(args.run_id), exec.agent.session.id)
        await manager.cancel(RunId(args.run_id), 'canceled by model')
        return { canceled: true }
      },
    }))
    return () => { runTool(); statusTool(); cancelTool() }
  }
}

function contentToText(content: readonly ContentBlock[]): string {
  return content.map(block => block.type === 'text' ? block.text : '').join('').trim()
}

function runResult(run: RunRecord): SubagentResult {
  const output = run.responsePreview ? [{ type: 'text' as const, text: run.responsePreview }] : []
  return {
    output,
    stopReason: run.status === 'completed' ? 'completed' : run.status === 'canceled' ? 'aborted' : 'error',
    ...(run.errorSummary === undefined ? {} : { diagnostic: run.errorSummary }),
  }
}

function publicRunDto(run: RunRecord): { [key: string]: JsonValue } {
  return {
    id: run.id,
    ownerSessionId: run.ownerSessionId,
    accountId: run.accountId,
    taskLabel: run.taskLabel,
    cwd: run.cwd,
    status: run.status,
    outcomeClass: run.outcomeClass,
    eventSeq: run.eventSeq,
    conversationId: run.conversationId ?? null,
    jobId: run.jobId ?? null,
    toolStepCount: run.toolStepCount,
    lastToolName: run.lastToolName ?? null,
    subagentCount: run.subagentCount,
    usageTokens: run.usageTokens === undefined ? null : {
      inputTokens: run.usageTokens.inputTokens,
      outputTokens: run.usageTokens.outputTokens,
      thinkingTokens: run.usageTokens.thinkingTokens,
      cacheReadTokens: run.usageTokens.cacheReadTokens,
      totalTokens: run.usageTokens.totalTokens,
    },
    responsePreview: run.responsePreview ?? null,
    errorSummary: run.errorSummary ?? null,
    partialOutputAvailable: run.partialOutputAvailable,
    artifactIds: [...run.artifactIds],
    terminalObservedByParent: run.terminalObservedByParent,
    startedAt: run.startedAt,
    endedAt: run.endedAt ?? null,
    updatedAt: run.updatedAt,
  }
}
