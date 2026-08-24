import { randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, promises as fs, writeFileSync } from 'node:fs'
import net from 'node:net'
import { dirname, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import {
  accountEnvironment,
  assertAllowedCwd,
  boundedText,
  errorMessage,
  effectiveProxy,
  json,
  nowIso,
  normalizeAuthorizationInput,
  parseDurationMs,
  publicAccount,
  publicProxyProfile,
  proxyProfileUrl,
  redactProxy,
  sanitizeForModel,
  stripAnsi,
  textBlocksToString,
  withoutUndefined,
  urlSafeRunId,
} from './utils.js'
import { fetchAccountQuota } from './quota.js'
import {
  aggregateRunMetrics,
  formatMetricsBrief,
  replayRunMetrics,
  RunMetricsAccumulator,
  usageForProtocol,
} from './metrics.js'
import { createZipArchive } from './zip.js'
import { RunLedger, replayRunLedger } from './run-ledger.js'
import { hasUsableOutput, isTerminalRunStatus, outcomeClass } from './run-state.js'
import { deliverStructuredArtifact, prepareArtifactDelivery } from './artifact-delivery.js'
import { SupervisionBroker } from './supervision.js'
import { AgySessionBroker } from './agy-session.js'
import {
  appendAgyPermissionFlags,
  assertNoParentPermissionOverride,
  captureParentPermission,
  parentlessPermission,
  translateParentPermission,
  UnsupportedDelegatedPermissionError,
  verifyAgyPermissionEcho,
} from './dsh-permission-policy.js'

const AUTH_PATTERN = /(authentication required|not authenticated|login required|sign[ -]?in required|please authenticate)/i
const QUOTA_PATTERN = /(^|\D)(429)(\D|$)|quota|rate[ -]?limit|resource[_ -]?exhausted|credits? exhausted|usage limit/i
const TERMINAL_SUCCESS = new Set(['SUCCESS'])
const TERMINAL_CANCEL = new Set(['CANCELED', 'INTERRUPTED'])

export class RunManager {
  constructor(ctx, store, config) {
    this.ctx = ctx
    this.store = store
    this.config = config
    this.runs = new Map()
    this.logins = new Map()
    this.sessions = new Map()
    this.disposed = false
    this.supervision = new SupervisionBroker(ctx, store, config)
    this.archiveHydration = this.hydrateArchivedRuns()
  }

  async init() {
    await this.archiveHydration
    await this.reconcileArchivedRuns()
    return this
  }

  async hydrateArchivedRuns() {
    for (const summary of this.store.snapshot().recentRuns ?? []) {
      if (!summary?.id || !summary.logDir || this.runs.has(summary.id)) continue
      const logDir = summary.logDir
      const files = {
        events: resolve(logDir, 'events.ndjson'),
        ledger: resolve(logDir, 'run-ledger.ndjson'),
        stderr: resolve(logDir, 'stderr.log'),
        telemetry: resolve(logDir, 'telemetry.ndjson'),
        prompt: resolve(logDir, 'prompt.txt'),
        meta: resolve(logDir, 'meta.json'),
        final: resolve(logDir, 'final.json'),
        export: resolve(logDir, `antigravity-run-${summary.id}.zip`),
      }
      const summaryState = ledgerStateFromSummary(summary)
      const replayed = await replayRunLedger(files.ledger, {
        optional: true,
        runId: summary.id,
        initialState: {
          ...summaryState,
          status: 'starting',
          statusDetail: undefined,
          terminalSource: undefined,
          terminalAt: undefined,
          terminalClaimStatus: '',
          terminalClaimSource: '',
          terminalClaimAt: undefined,
          eventSeq: 0,
          lastEventAt: undefined,
        },
      })
      const ledger = new RunLedger({
        runId: summary.id,
        path: files.ledger,
        maxEvents: this.config.maxEventMemory,
        maxWaitTimeoutMs: this.config.maxStatusWaitMs,
        initialState: replayed?.state ?? summaryState,
        initialEvents: replayed?.events ?? [],
        onWriteError: error => this.handleLedgerFailure(summary.id, error),
      })
      const run = {
        ...summary,
        permission: summary.permission ?? { source: 'legacy-unknown' },
        source: summary.source || 'archived',
        accountLabel: summary.accountLabel || summary.accountId,
        response: summary.responsePreview || '',
        responseStream: '',
        response: summary.responsePreview || '',
        responseStream: '',
        resultEnvelope: undefined,
        subscribers: new Map(),
        logDir,
        files,
        exportPath: summary.exportPath,
        ledger,
        checkpointTail: Promise.resolve(),
        lastCheckpointAt: 0,
        finalizePromise: undefined,
        abortKind: '',
        archived: true,
      }
      attachLedgerProjection(run)
      run.done = Promise.resolve(this.runSummary(run))
      if (!run.metrics) {
        run.metrics = await replayMetricsFile(files.events, run)
        if (run.metrics) await this.store.patchRunSummary?.(run.id, { metrics: run.metrics }).catch(() => {})
      }
      this.runs.set(summary.id, run)
    }
  }

  async reconcileArchivedRuns() {
    for (const run of this.runs.values()) {
      if (!run.archived || !['starting', 'running', 'canceling'].includes(run.status)) continue
      this.transition(run, 'orphaned', {
        source: 'restart-reconciliation',
        detail: 'host lost process ownership before a terminal record was persisted',
        stateDelta: {
          error: run.error || 'DSH restarted or hot-reloaded before this AGY process reached a recorded terminal state.',
          partialOutputAvailable: hasUsableOutput(run),
        },
      })
      await run.ledger.flush()
      await this.store.rememberRun(this.runSummary(run))
      run.done = Promise.resolve(this.runSummary(run))
    }
  }

  ownerSessionId(agent) {
    return agent?.session?.id ?? agent?.session?.header?.id ?? agent?.id
  }

  runsForOwner(agent) {
    const ownerSessionId = this.ownerSessionId(agent)
    if (!ownerSessionId) return []
    return [...this.runs.values()].filter(run => run.ownerSessionId === ownerSessionId)
  }

  listRunsForOwner(agent) {
    return this.runsForOwner(agent)
      .map(run => this.runSummary(run))
      .sort((left, right) => String(right.startedAt).localeCompare(String(left.startedAt)))
      .slice(0, 200)
  }

  markDigestDelivered(agent) {
    for (const run of this.runsForOwner(agent)) {
      if (!isTerminalRunStatus(run.status) || run.terminalObservedByParent) continue
      this.emit(run, { kind: 'parent-digest-observed', time: nowIso() }, { terminalObservedByParent: true })
    }
  }

  async linkJob(id, jobId, owner) {
    const run = owner ? this.expectRunOwned(id, owner) : this.expectRun(id)
    if (typeof jobId !== 'string' || !jobId.trim()) throw new Error('jobId must be a non-empty string')
    if (run.jobId && run.jobId !== jobId) throw new Error(`Antigravity run ${id} is already linked to Job ${run.jobId}`)
    if (!run.jobId) {
      this.emit(run, { kind: 'job-link', jobId, time: nowIso() }, { jobId })
      await run.ledger.flush()
      await this.store.rememberRun(this.runSummary(run))
    }
    return this.runSummary(run)
  }

  readProgress(id, owner) {
    const run = owner ? this.expectRunOwned(id, owner) : this.expectRun(id)
    const metrics = this.metricsFor(run)
    const lines = [
      `run ${run.id} ${run.status}`,
      `${run.toolStepCount} tool steps`,
      run.lastToolName ? `last tool: ${run.lastToolName}` : '',
      run.response ? `response: ${boundedText(run.response, 1_000)}` : '',
      metrics ? `metrics: ${formatMetricsBrief(metrics)}` : '',
    ].filter(Boolean)
    return lines.join('\n')
  }

  expectRunOwned(id, owner) {
    const run = this.expectRun(id)
    const caller = this.ownerSessionId(owner)
    if (!run.ownerSessionId) {
      throw new Error(`Antigravity run ${id} predates owner binding and is unavailable to model tools`)
    }
    if (!caller || run.ownerSessionId !== caller) {
      throw new Error(`Antigravity run ${id} belongs to another parent session`)
    }
    return run
  }

  dashboardUrl() {
    const web = this.ctx.get?.('webServer')
    if (!web?.port) return undefined
    const host = web.host === '0.0.0.0' ? '127.0.0.1' : web.host
    return `http://${host}:${web.port}${this.config.routePrefix}/`
  }

  activeCounts() {
    const counts = new Map()
    for (const run of this.runs.values()) {
      if (!['starting', 'running'].includes(run.status)) continue
      counts.set(run.accountId, (counts.get(run.accountId) ?? 0) + 1)
    }
    return counts
  }

  environmentFor(account) {
    const settings = this.store.getSettings()
    return accountEnvironment(
      account,
      this.config.defaultProxy,
      this.store.listProxyProfiles(),
      settings.defaultProxyProfileId,
    )
  }

  accountView(account) {
    const settings = this.store.getSettings()
    return publicAccount(
      account,
      this.activeCounts().get(account.id) ?? 0,
      this.config.defaultProxy,
      this.store.listProxyProfiles(),
      settings.defaultProxyProfileId,
    )
  }

  publicState() {
    const settings = this.store.getSettings()
    const defaultProfile = settings.defaultProxyProfileId ? this.store.getProxyProfile(settings.defaultProxyProfileId) : undefined
    const runtimeProxy = proxyProfileUrl(defaultProfile) || this.config.defaultProxy
    const snapshot = this.store.publicSnapshot(this.activeCounts(), this.config.defaultProxy)
    return withoutUndefined({
      ...snapshot,
      recentRuns: this.listRuns().slice(0, 100),
      dashboardUrl: this.dashboardUrl(),
      runtime: {
        activeRuns: [...this.runs.values()].filter(run => ['starting', 'running'].includes(run.status)).length,
        loginSessions: [...this.logins.values()].filter(item => ['starting', 'running'].includes(item.status)).length,
        tosMode: 'official-cli-only',
        quotaFailover: false,
        proxy: runtimeProxy ? { configured: true, value: redactProxy(runtimeProxy) } : { configured: false },
      },
    })
  }

  listRuns() {
    const live = [...this.runs.values()].map(run => this.runSummary(run))
    const ids = new Set(live.map(item => item.id))
    return [...live, ...this.store.snapshot().recentRuns.filter(item => !ids.has(item.id))]
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
      .slice(0, 200)
  }

  usageSummary(options = {}) {
    return aggregateRunMetrics(this.listRuns(), options)
  }

  expectRun(id) {
    const run = this.runs.get(urlSafeRunId(id))
    if (!run) throw new Error(`unknown live Antigravity run: ${id}`)
    return run
  }

  runSummary(run) {
    const state = run.ledger?.snapshot?.() ?? ledgerStateFromSummary(run)
    return withoutUndefined({
      id: run.id,
      status: state.status,
      outcomeClass: outcomeClass({ ...run, ...state }),
      source: run.source,
      accountId: run.accountId,
      accountLabel: run.accountLabel,
      cwd: run.cwd,
      model: run.model,
      effort: run.effort,
      agent: run.agent,
      permission: run.permission ?? { source: 'legacy-unknown' },
      ownerSessionId: state.ownerSessionId,
      ownerAgentId: state.ownerAgentId,
      taskLabel: state.taskLabel,
      supervision: run.supervision,
      wakeParent: Boolean(run.wakeParent),
      conversationId: state.conversationId || null,
      resumedConversationId: run.resumedConversationId || null,
      startedAt: run.startedAt,
      endedAt: state.terminalAt,
      durationMs: state.terminalAt ? new Date(state.terminalAt).getTime() - new Date(run.startedAt).getTime() : Date.now() - new Date(run.startedAt).getTime(),
      stepCount: state.stepCount,
      toolStepCount: state.toolStepCount,
      eventSeq: state.eventSeq,
      lastEventAt: state.lastEventAt,
      lastToolName: state.lastToolName || null,
      partialOutputAvailable: Boolean(state.partialOutputAvailable),
      artifacts: state.artifacts,
      outputPath: state.outputPath || null,
      partialArtifactPath: state.partialArtifactPath || null,
      jobId: state.jobId || null,
      terminalObservedByParent: Boolean(state.terminalObservedByParent),
      responsePreview: boundedText(run.response || state.responsePreview || '', 800),
      error: state.error || null,
      authRequired: state.authRequired,
      quotaLimited: state.quotaLimited,
      usage: state.usage ?? (run.metrics?.usage ? usageForProtocol(run.metrics.usage) : null),
      metrics: this.metricsFor(run),
      logDir: run.logDir,
      exportPath: run.exportPath ?? null,
      dashboardUrl: this.dashboardUrl() ? `${this.dashboardUrl()}#run=${encodeURIComponent(run.id)}` : null,
    })
  }

  metricsFor(run) {
    if (run.metricsAccumulator) {
      return run.metricsAccumulator.snapshot({
        startedAt: run.startedAt,
        endedAt: run.endedAt,
        toolCalls: run.toolStepCount,
      })
    }
    return run.metrics ?? null
  }

  async prepare(options) {
    const delegatedSnapshot = options.parentAgent
      ? captureParentPermission(this.ctx, options.parentAgent)
      : undefined
    assertNoParentPermissionOverride(delegatedSnapshot, {
      sandbox: options.sandbox,
      unsafeSkipPermissions: options.unsafeSkipPermissions,
    })
    const delegatedPermission = delegatedSnapshot
      ? translateParentPermission(delegatedSnapshot)
      : undefined

    await this.archiveHydration
    if (this.disposed) throw new Error('Antigravity orchestrator is disposing')
    if (!options.task?.trim()) throw new Error('Antigravity task must be non-empty')
    const account = this.store.previewAccount
      ? this.store.previewAccount(options.accountId)
      : await this.store.selectAccount(options.accountId)
    const parentCwd = options.parentAgent?.session?.header?.cwd
    const cwd = assertAllowedCwd(options.cwd, parentCwd, this.config)
    const settings = this.store.getSettings()
    const model = String(options.model ?? account.defaultModel ?? settings.defaultModel ?? '').trim()
    const effort = String(options.effort ?? account.defaultEffort ?? settings.defaultEffort ?? '').trim()
    const agent = String(options.agent ?? account.defaultAgent ?? settings.defaultAgent ?? '').trim()
    const printTimeout = String(options.printTimeout ?? settings.printTimeout ?? '30m').trim()
    const supervision = options.supervision ?? settings.defaultSupervision ?? 'milestones'
    const wakeParent = options.wakeParent ?? settings.defaultWakeParent ?? false
    const permission = delegatedPermission ?? resolveParentlessPermission({
      options,
      settings,
      config: this.config,
      cwd,
    })
    const sandbox = permission.agySandbox
    const unsafeSkipPermissions = permission.agySkipPermissions
    if (!['', 'low', 'medium', 'high'].includes(effort)) throw new Error('effort must be low, medium, high, or blank')
    if (!['off', 'errors', 'milestones', 'verbose'].includes(supervision)) throw new Error('invalid supervision mode')
    const artifactDelivery = prepareArtifactDelivery({ outputPath: options.outputPath, parentCwd, config: this.config })
    const effectiveTask = [settings.taskPreamble, options.task.trim(), artifactDelivery?.prompt, settings.taskSuffix]
      .filter(Boolean).join('\n\n')
    const id = randomUUID()
    const logDir = this.store.runDir(id)
    const files = {
      events: resolve(logDir, 'events.ndjson'),
      ledger: resolve(logDir, 'run-ledger.ndjson'),
      stderr: resolve(logDir, 'stderr.log'),
      telemetry: resolve(logDir, 'telemetry.ndjson'),
      prompt: resolve(logDir, 'prompt.txt'),
      meta: resolve(logDir, 'meta.json'),
      final: resolve(logDir, 'final.json'),
      partialArtifact: resolve(logDir, 'partial-artifact.txt'),
      export: resolve(logDir, `antigravity-run-${id}.zip`),
    }
    const env = this.environmentFor(account)
    const executable = await this.ctx.subprocess.resolveExecutable(account.command || 'agy', env, options.lifetimeSignal)
    const argv = this.buildRunArgv(executable, account, {
      conversationId: options.conversationId,
      model,
      effort,
      agent,
      printTimeout,
      permission,
      jsonSchema: artifactDelivery?.resultSchemaJson,
    })
    return Object.freeze({
      id,
      source: options.source || 'tool',
      account,
      explicitAccount: options.accountId !== undefined,
      accountId: account.id,
      accountLabel: account.label,
      cwd,
      parentCwd,
      model,
      effort,
      agent,
      printTimeout,
      permission,
      sandbox,
      unsafeSkipPermissions,
      supervision,
      wakeParent,
      parentAgent: options.parentAgent,
      jobsExpected: options.jobsExpected === true,
      lifetimeSignal: options.lifetimeSignal,
      resumedConversationId: options.conversationId || '',
      conversationId: options.conversationId || '',
      task: effectiveTask,
      taskLabel: boundedText(options.task.trim().split(/\r?\n/, 1)[0], 160),
      artifactDelivery,
      outputPath: artifactDelivery?.outputPath || '',
      logDir,
      files,
      env,
      argv,
      inputData: this.buildRunInput(effectiveTask),
      persistPrompts: settings.persistPrompts !== false,
      accountView: this.accountView(account),
    })
  }

  async start(options) {
    return this.startPrepared(await this.prepare(options))
  }

  startPrepared(prepared) {
    if (!prepared?.id || !prepared.argv || !prepared.files) throw new TypeError('invalid prepared Antigravity run')
    const abortController = new AbortController()
    const lifetimeSignal = prepared.lifetimeSignal
      ? AbortSignal.any([abortController.signal, prepared.lifetimeSignal])
      : abortController.signal
    const startedAt = nowIso()
    const ledger = new RunLedger({
      runId: prepared.id,
      path: prepared.files.ledger,
      maxEvents: this.config.maxEventMemory,
      maxWaitTimeoutMs: this.config.maxStatusWaitMs,
      onWriteError: error => this.handleLedgerFailure(prepared.id, error),
    })
    const run = {
      id: prepared.id,
      source: prepared.source,
      accountId: prepared.accountId,
      accountLabel: prepared.accountLabel,
      cwd: prepared.cwd,
      model: prepared.model,
      effort: prepared.effort,
      agent: prepared.agent,
      printTimeout: prepared.printTimeout,
      permission: prepared.permission,
      sandbox: prepared.sandbox,
      unsafeSkipPermissions: prepared.unsafeSkipPermissions,
      supervision: prepared.supervision,
      wakeParent: prepared.wakeParent,
      parentAgent: prepared.parentAgent,
      jobsExpected: prepared.jobsExpected === true,
      resumedConversationId: prepared.resumedConversationId,
      startedAt,
      response: '',
      responseStream: '',
      resultEnvelope: undefined,
      structuredOutput: undefined,
      metricsAccumulator: new RunMetricsAccumulator({ startedAt }),
      observedToolSteps: new Set(),
      lastNotifiedToolStep: 0,
      subscribers: new Map(),
      logDir: prepared.logDir,
      files: prepared.files,
      exportPath: undefined,
      abortController,
      metaExtra: { argv: redactArgv(prepared.argv), account: prepared.accountView },
      process: undefined,
      done: undefined,
      ledger,
      checkpointTail: Promise.resolve(),
      lastCheckpointAt: 0,
      finalizePromise: undefined,
      terminalSettlement: undefined,
      abortKind: '',
      setupPromise: undefined,
    }
    attachLedgerProjection(run)
    this.runs.set(run.id, run)
    const selectionCommit = this.store.commitAccountSelection?.(prepared.accountId, !prepared.explicitAccount)
    if (selectionCommit) void selectionCommit.catch(error => {
      this.ctx.logger?.warn?.(`Antigravity account selection commit failed for ${run.id}: ${errorMessage(error)}`)
    })
    mkdirSync(run.logDir, { recursive: true, mode: 0o700 })
    if (prepared.persistPrompts) writeFileSync(run.files.prompt, prepared.task, { mode: 0o600 })
    this.emit(run, { kind: 'lifecycle', status: 'starting', source: 'run-created', time: startedAt }, {
      ownerSessionId: this.ownerSessionId(prepared.parentAgent),
      ownerAgentId: prepared.parentAgent?.id,
      parentCwd: prepared.parentCwd,
      allowedRoots: allowedRootsSnapshot(prepared.parentCwd, this.config),
      taskLabel: prepared.taskLabel,
      outputPath: prepared.outputPath,
      conversationId: prepared.conversationId,
    })
    run.setupPromise = (async () => {
      await run.ledger.flush()
      await this.writeMeta(run)
      await this.store.rememberRun(this.runSummary(run))
    })().catch(error => {
      this.handleLedgerFailure(run.id, error)
      throw error
    })

    let child
    try {
      child = this.ctx.subprocess.spawn({
        argv: prepared.argv,
        cwd: prepared.cwd,
        stdio: { stdin: { data: prepared.inputData }, stdout: 'pipe', stderr: 'pipe' },
        graceMs: this.config.disposeGraceMs,
        signal: lifetimeSignal,
        env: prepared.env,
      })
      run.process = child
      run.metricsAccumulator.markProcessStarted()
      this.transition(run, 'running', { source: 'process-spawn', event: { pid: child.pid } })
    } catch (error) {
      const source = 'process-spawn'
      this.claimTerminal(run, 'failed', { source })
      run.done = Promise.resolve(this.settleTerminalClaim(run, source, 'failed', { error: errorMessage(error) }))
        .then(() => this.finalizeRun(run))
        .then(() => this.runSummary(run))
      throw error
    }

    const eventsStream = createWriteStream(prepared.files.events, { flags: 'a', mode: 0o600 })
    const stderrStream = createWriteStream(prepared.files.stderr, { flags: 'a', mode: 0o600 })
    const telemetryStream = createWriteStream(prepared.files.telemetry, { flags: 'a', mode: 0o600 })
    eventsStream.on('error', error => this.handleRawLogFailure(run, 'events', error))
    stderrStream.on('error', error => this.handleRawLogFailure(run, 'stderr', error))
    telemetryStream.on('error', error => this.handleRawLogFailure(run, 'telemetry', error))
    let stderrTail = ''
    const lineReader = child.stdout ? createInterface({ input: child.stdout, crlfDelay: Infinity }) : undefined
    lineReader?.on('line', line => {
      eventsStream.write(`${line}\n`)
      this.consumeLine(run, line, telemetryStream)
    })
    child.stderr?.on('data', chunk => {
      const text = stripAnsi(chunk.toString())
      stderrStream.write(text)
      stderrTail = boundedTail(stderrTail + text, this.config.stderrTailChars)
      this.emit(run, { kind: 'stderr', text: boundedText(text, 4000), time: nowIso() }, {
        authRequired: run.authRequired || AUTH_PATTERN.test(text),
        quotaLimited: run.quotaLimited || QUOTA_PATTERN.test(text),
      })
    })

    const watchdogMs = Math.min(this.config.maxRunMs, parseDurationMs(prepared.printTimeout, this.config.maxRunMs) + this.config.watchdogMarginMs)
    const watchdog = setTimeout(() => {
      if (!['starting', 'running'].includes(run.status) || run.terminalClaimSource) return
      const message = `orchestrator watchdog exceeded ${watchdogMs}ms`
      const claim = this.claimTerminal(run, 'failed', { source: 'watchdog' })
      if (!claim.changed) return
      run.abortKind = 'watchdog'
      this.emit(run, { kind: 'watchdog', message, time: nowIso() }, { error: message })
      run.abortController.abort(new Error(message))
      run.process?.terminate()
    }, watchdogMs)
    watchdog.unref?.()

    run.done = (async () => {
      let outcome
      let processError
      try {
        outcome = await child.done
      } catch (error) {
        processError = error
      } finally {
        clearTimeout(watchdog)
        lineReader?.close()
        await Promise.all([closeWritable(eventsStream), closeWritable(stderrStream), closeWritable(telemetryStream)])
        const treeExited = await child.waitForExit?.()
        if (treeExited === false) throw new Error(`Antigravity process tree ${child.pid} did not reach quiescence`)
      }
      if (!run.terminalClaimSource && !isTerminalRunStatus(run.status)) {
        if (processError) {
          this.claimTerminal(run, 'failed', { source: 'process-error' })
        } else if (lifetimeSignal.aborted || run.abortController.signal.aborted) {
          const status = run.abortKind === 'watchdog' ? 'failed' : 'canceled'
          this.claimTerminal(run, status, { source: run.abortKind || 'abort-signal' })
        } else {
          const classified = this.classifyTerminal(run, outcome, stderrTail)
          this.claimTerminal(run, classified.status, { source: 'process-close' })
        }
      }
      if (!run.terminalSettlement) {
        const source = run.terminalClaimSource || 'process-close'
        const classified = processError
          ? { status: 'failed', error: errorMessage(processError) }
          : lifetimeSignal.aborted || run.abortController.signal.aborted
            ? {
                status: run.terminalClaimStatus || (run.abortKind === 'watchdog' ? 'failed' : 'canceled'),
                error: run.error || (run.abortKind === 'watchdog' ? 'Run exceeded its watchdog deadline' : 'Run canceled'),
              }
            : this.classifyTerminal(run, outcome, stderrTail)
        run.terminalSettlement = this.settleTerminalClaim(run, source, classified.status, classified)
      }
      await run.setupPromise
      await run.terminalSettlement
      await this.finalizeRun(run)
      return this.runSummary(run)
    })()

    return run
  }

  async startSession(options) {
    if (!options?.parentAgent) throw new Error('persistent AGY session requires an owner agent')
    const prepared = await this.prepare({ ...options, task: options.task || 'persistent AGY session', jobsExpected: false })
    const sessionId = randomUUID()
    let resolvePermission
    let rejectPermission
    const permissionReady = new Promise((resolve, reject) => {
      resolvePermission = resolve
      rejectPermission = reject
    })
    permissionReady.catch(() => {})
    const session = {
      id: sessionId,
      ownerSessionId: this.ownerSessionId(options.parentAgent),
      ownerAgent: options.parentAgent,
      accountId: prepared.accountId,
      accountLabel: prepared.accountLabel,
      cwd: prepared.cwd,
      model: prepared.model,
      agent: prepared.agent,
      createdAt: nowIso(),
      turnRuns: new Map(),
      broker: undefined,
      prepared,
      permission: prepared.permission,
      permissionReady,
      resolvePermission,
      rejectPermission,
      permissionError: undefined,
    }
    const broker = new AgySessionBroker(spec => this.ctx.subprocess.spawn(spec), {
      sessionId,
      argv: prepared.argv,
      cwd: prepared.cwd,
      env: prepared.env,
      graceMs: this.config.disposeGraceMs,
      idleTimeoutMs: options.idleTimeoutMs ?? this.config.sessionIdleTimeoutMs,
      conversationId: options.conversationId,
      onEvent: (event, turn) => this.consumeSessionEvent(session, event, turn),
      onTurnCreated: turn => session.onTurnCreated?.(turn),
      onStderr: text => this.consumeSessionStderr(session, text),
      onError: error => this.ctx.logger?.warn?.(`AGY session ${sessionId} failed: ${errorMessage(error)}`),
    })
    session.broker = broker
    broker.start()
    this.sessions.set(sessionId, session)
    await this.waitForSessionPermission(session)
    return this.sessionSummary(session)
  }

  async waitForSessionPermission(session) {
    const timeoutMs = Math.max(1_000, Number(this.config.maxStatusWaitMs) || 600_000)
    let timer
    try {
      await Promise.race([
        session.permissionReady,
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error('AGY session did not report init permission_mode before the startup deadline')
            error.code = 'AGY_PERMISSION_ECHO_TIMEOUT'
            reject(error)
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
    } catch (error) {
      session.permissionError = error
      await session.broker?.terminate(error).catch(() => {})
      this.sessions.delete(session.id)
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  async prepareSessionTurn(sessionId, task, owner) {
    const session = this.expectSessionOwned(sessionId, owner)
    await session.permissionReady
    if (!String(task).trim()) throw new Error('AGY session task must be non-empty')
    return Object.freeze({ session, sessionId: String(sessionId), task: String(task), owner })
  }

  startSessionTurnPrepared(prepared, options = {}) {
    const { session, task } = prepared
    let run
    session.onTurnCreated = turn => {
      run = this.createSessionTurnRun(session, turn.id, task)
      session.turnRuns.set(turn.id, run)
    }
    const turnPromise = session.broker.ask(task, options)
    session.onTurnCreated = undefined
    if (!run) throw new Error('AGY session did not publish a turn id')
    run.done = turnPromise.then(async receipt => {
      if (!run.terminalSettlement) {
        const facts = this.classifyTerminal(run, { exitCode: 0 }, '')
        this.claimTerminal(run, facts.status, { source: 'agy-session-result' })
        run.terminalSettlement = this.settleTerminalClaim(run, 'agy-session-result', facts.status, facts)
      }
      await run.setupPromise
      await run.rawEventTail?.catch(() => {})
      await run.terminalSettlement
      await this.finalizeRun(run)
      return this.runSummary(run)
    }, async error => {
      const status = options.signal?.aborted ? 'canceled' : 'failed'
      if (!run.terminalClaimSource) this.claimTerminal(run, status, { source: 'agy-session-error' })
      run.terminalSettlement = this.settleTerminalClaim(run, 'agy-session-error', status, { error: errorMessage(error) })
      await run.setupPromise
      await run.rawEventTail?.catch(() => {})
      await run.terminalSettlement
      await this.finalizeRun(run)
      return this.runSummary(run)
    })
    return run
  }

  async sendSession(sessionId, task, owner, options = {}) {
    const prepared = await this.prepareSessionTurn(sessionId, task, owner)
    return this.startSessionTurnPrepared(prepared, options)
  }

  async closeSession(sessionId, owner) {
    const session = this.expectSessionOwned(sessionId, owner)
    await session.broker.close()
    return this.sessionSummary(session)
  }

  async cancelSessionTurn(sessionId, owner) {
    const session = this.expectSessionOwned(sessionId, owner)
    await session.broker.terminate(new Error('AGY turn canceled'))
    await Promise.all([...session.turnRuns.values()].map(run => run.done?.catch(() => {})))
    return this.sessionSummary(session)
  }

  listSessionsForOwner(owner) {
    const ownerSessionId = this.ownerSessionId(owner)
    return [...this.sessions.values()]
      .filter(session => session.ownerSessionId === ownerSessionId)
      .map(session => this.sessionSummary(session))
  }

  expectSessionOwned(id, owner) {
    const session = this.sessions.get(String(id))
    if (!session) throw new Error(`unknown Antigravity session: ${id}`)
    if (!owner || session.ownerSessionId !== this.ownerSessionId(owner)) {
      throw new Error(`Antigravity session ${id} belongs to another parent session`)
    }
    return session
  }

  sessionSummary(session) {
    return {
      sessionId: session.id,
      ownerSessionId: session.ownerSessionId,
      accountId: session.accountId,
      accountLabel: session.accountLabel,
      cwd: session.cwd,
      model: session.model,
      effort: session.effort,
      agent: session.agent,
      permission: session.permission ?? { source: 'legacy-unknown' },
      permissionError: session.permissionError
        ? {
            code: session.permissionError.code,
            message: boundedText(session.permissionError.message, 500),
          }
        : undefined,
      conversationId: session.broker.conversationId || null,
      state: session.broker.state,
      turnId: session.broker.turnState?.id || null,
      turnState: session.broker.turnState?.state || null,
      turns: session.broker.turnCounter,
      createdAt: session.createdAt,
    }
  }

  createSessionTurnRun(session, turnId, task) {
    const id = randomUUID()
    const logDir = this.store.runDir(id)
    const files = {
      events: resolve(logDir, 'events.ndjson'),
      ledger: resolve(logDir, 'run-ledger.ndjson'),
      stderr: resolve(logDir, 'stderr.log'),
      telemetry: resolve(logDir, 'telemetry.ndjson'),
      prompt: resolve(logDir, 'prompt.txt'),
      meta: resolve(logDir, 'meta.json'),
      final: resolve(logDir, 'final.json'),
      partialArtifact: resolve(logDir, 'partial-artifact.txt'),
      export: resolve(logDir, `antigravity-run-${id}.zip`),
    }
    const startedAt = nowIso()
    const run = {
      id,
      source: 'session-turn',
      accountId: session.accountId,
      accountLabel: session.accountLabel,
      cwd: session.cwd,
      model: session.model,
      effort: session.effort,
      agent: session.agent,
      printTimeout: session.prepared.printTimeout,
      permission: session.permission ?? session.prepared.permission,
      sandbox: (session.permission ?? session.prepared.permission).agySandbox,
      unsafeSkipPermissions: (session.permission ?? session.prepared.permission).agySkipPermissions,
      supervision: session.prepared.supervision,
      wakeParent: false,
      parentAgent: session.ownerAgent,
      resumedConversationId: session.broker.conversationId,
      startedAt,
      response: '',
      responseStream: '',
      resultEnvelope: undefined,
      structuredOutput: undefined,
      metricsAccumulator: new RunMetricsAccumulator({ startedAt }),
      observedToolSteps: new Set(),
      lastNotifiedToolStep: 0,
      subscribers: new Map(),
      logDir,
      files,
      exportPath: undefined,
      abortController: new AbortController(),
      metaExtra: { sessionId: session.id, turnId, taskLabel: boundedText(String(task), 160) },
      process: undefined,
      done: undefined,
      ledger: new RunLedger({
        runId: id,
        path: files.ledger,
        maxEvents: this.config.maxEventMemory,
        maxWaitTimeoutMs: this.config.maxStatusWaitMs,
        onWriteError: error => this.handleLedgerFailure(id, error),
      }),
      checkpointTail: Promise.resolve(),
      lastCheckpointAt: 0,
      finalizePromise: undefined,
      terminalSettlement: undefined,
      abortKind: '',
      setupPromise: undefined,
      sessionId: session.id,
      turnId,
      rawEventTail: Promise.resolve(),
    }
    attachLedgerProjection(run)
    this.runs.set(id, run)
    mkdirSync(logDir, { recursive: true, mode: 0o700 })
    writeFileSync(files.prompt, String(task), { mode: 0o600 })
    this.emit(run, { kind: 'lifecycle', status: 'starting', source: 'session-turn-created', time: startedAt }, {
      ownerSessionId: session.ownerSessionId,
      ownerAgentId: session.ownerAgent?.id,
      parentCwd: session.cwd,
      allowedRoots: allowedRootsSnapshot(session.cwd, this.config),
      taskLabel: boundedText(String(task), 160),
      conversationId: session.broker.conversationId || '',
    })
    this.transition(run, 'running', { source: 'session-turn-sent', event: { sessionId: session.id, turnId } })
    run.setupPromise = (async () => {
      await run.ledger.flush()
      await this.writeMeta(run)
      await this.store.rememberRun(this.runSummary(run))
    })()
    return run
  }

  consumeSessionEvent(session, event, turn) {
    const run = turn?.id ? session.turnRuns.get(turn.id) : undefined
    if (event.event === 'init' && !session.permission?.agyPermissionMode) {
      try {
        session.permission = verifyAgyPermissionEcho(session.permission, event)
        session.resolvePermission(session.permission)
      } catch (error) {
        session.permissionError = error
        session.rejectPermission(error)
        if (run) this.failPermissionEcho(run, error)
        else void session.broker?.terminate(error)
        return
      }
    }
    if (!run) return
    run.rawEventTail = (run.rawEventTail ?? Promise.resolve())
      .then(() => fs.mkdir(run.logDir, { recursive: true, mode: 0o700 }))
      .then(() => fs.appendFile(run.files.events, `${JSON.stringify(event)}\n`, { mode: 0o600 }))
      .catch(error => {
        this.ctx.logger?.warn?.(`Antigravity raw session event write failed for ${run.id}: ${errorMessage(error)}`)
      })
    this.consumeLine(run, JSON.stringify(event))
    if (event.event === 'init' || event.event === 'result') {
      void this.store.rememberConversation(session.broker.conversationId, {
        accountId: session.accountId,
        cwd: session.cwd,
        runId: run.id,
        sessionId: session.id,
        status: session.broker.state,
      }).catch(() => {})
    }
  }

  consumeSessionStderr(session, text) {
    const run = session.broker.turnState?.id ? session.turnRuns.get(session.broker.turnState.id) : undefined
    if (run) this.emit(run, { kind: 'stderr', text: boundedText(text, 4_000), time: nowIso() })
  }

  buildRunArgv(executable, account, options) {
    const argv = [
      executable,
      ...(account.commandArgs ?? []),
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ]
    if (options.printTimeout) argv.push('--print-timeout', options.printTimeout)
    if (options.conversationId) argv.push('--conversation', options.conversationId)
    if (options.model) argv.push('--model', options.model)
    if (options.effort) argv.push('--effort', options.effort)
    if (options.agent) argv.push('--agent', options.agent)
    if (options.jsonSchema) argv.push('--json-schema', options.jsonSchema)
    const accountArgs = [...(account.runArgs ?? [])]
    for (const arg of [...(account.commandArgs ?? []), ...accountArgs]) {
      if (permissionFlagName(arg)) {
        throw new UnsupportedDelegatedPermissionError(
          `AGY permission flags are owned by the DSH permission translator: ${permissionFlagName(arg)}`,
          'AGY_PERMISSION_FLAG_DUPLICATE',
        )
      }
    }
    return [...appendAgyPermissionFlags(argv, options.permission), ...accountArgs]
  }

  buildRunInput(task) {
    return `${JSON.stringify({ event: 'user', message: { content: String(task) } })}\n`
  }

  failPermissionEcho(run, error) {
    const detail = `${error.code || 'AGY_PERMISSION_ECHO_INVALID'}: ${errorMessage(error)}`
    const claim = this.claimTerminal(run, 'failed', { source: 'permission-echo' })
    if (claim.changed) {
      run.terminalSettlement = this.settleTerminalClaim(run, 'permission-echo', 'failed', {
        error: detail,
        detail: 'AGY permission echo verification failed',
      })
    }
    run.abortKind = 'permission-echo'
    run.process?.terminate()
  }

  consumeLine(run, line, telemetryStream) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      this.emit(run, { kind: 'unparsed', text: boundedText(stripAnsi(line), 4000), time: nowIso() })
      return
    }
    const observation = run.metricsAccumulator.observe(event)
    if (observation && telemetryStream) telemetryStream.write(`${JSON.stringify(observation)}\n`)
    const stateDelta = {}
    let terminalProposal
    if (event.event === 'init') {
      try {
        run.permission = verifyAgyPermissionEcho(run.permission, event)
      } catch (error) {
        this.failPermissionEcho(run, error)
        return
      }
      stateDelta.conversationId = event.conversation_id || event.init?.conversation_id || run.conversationId
    } else if (event.event === 'step_update') {
      const step = event.step_update ?? {}
      stateDelta.stepCount = Math.max(run.stepCount, Number(step.step_index ?? -1) + 1)
      if (step.text_delta) {
        run.responseStream += String(step.text_delta)
        stateDelta.responsePreview = boundedText(run.responseStream, 800)
      }
      if (step.step_type === 'tool' && step.state === 'DONE') {
        const key = `${event.conversation_id || run.conversationId}:${String(step.step_index ?? run.eventSeq)}`
        if (!run.observedToolSteps.has(key)) {
          run.observedToolSteps.add(key)
          stateDelta.toolStepCount = run.toolStepCount + 1
        }
        stateDelta.lastToolName = step.tool_name || step.tool_info?.name || 'unknown'
        const nextToolCount = stateDelta.toolStepCount ?? run.toolStepCount
        if (step.tool_info?.error) {
          void this.notify(run, `Antigravity tool ${step.tool_name || step.tool_info?.name || 'unknown'} failed: ${boundedText(step.tool_info.error.message || json(step.tool_info.error), 1000)}`, 'error')
        } else if (run.supervision === 'verbose') {
          void this.notify(run, `Antigravity completed tool step ${nextToolCount}: ${step.tool_name || step.tool_info?.name || 'tool'}.`, 'progress')
        } else if (run.supervision === 'milestones') {
          const every = this.store.getSettings().notifyEveryToolSteps ?? 5
          if (nextToolCount - run.lastNotifiedToolStep >= every) {
            run.lastNotifiedToolStep = nextToolCount
            const metrics = this.metricsFor(run)
            void this.notify(run, `Antigravity progress: ${nextToolCount} tool steps completed; latest tool is ${step.tool_name || step.tool_info?.name || 'unknown'}; ${formatMetricsBrief(metrics)}. Inspect with antigravity_status/logs using run ${run.id}.`, 'progress')
          }
        }
      }
    } else if (event.event === 'result') {
      run.resultEnvelope = event.result ?? event
      run.response = String(run.resultEnvelope.response ?? run.responseStream ?? '')
      run.structuredOutput = run.resultEnvelope.structured_output
      if (typeof run.structuredOutput?.summary === 'string' && run.structuredOutput.summary) {
        run.response = run.structuredOutput.summary
      }
      stateDelta.conversationId = run.resultEnvelope.conversation_id || run.conversationId
      stateDelta.responsePreview = boundedText(run.response, 800)
      stateDelta.error = String(run.resultEnvelope.error ?? run.error ?? '')
      stateDelta.usage = run.resultEnvelope.usage
      stateDelta.partialOutputAvailable = Boolean(run.response.trim() || run.structuredOutput?.artifact_content)
      terminalProposal = this.classifyTerminal(run, undefined, '')
    }
    this.emit(run, { kind: 'agy', event: sanitizeForModel(event, { includeToolPayloads: false, maxString: 4000 }), time: nowIso() }, stateDelta)
    if (terminalProposal) {
      const source = 'agy-result'
      const claim = this.claimTerminal(run, terminalProposal.status, { source })
      if (claim.changed) {
        run.terminalSettlement = this.settleTerminalClaim(run, source, terminalProposal.status, terminalProposal)
      }
    }
    const step = event.step_update
    if (event.event === 'step_update' && step?.step_type === 'agent_response' && step.state === 'DONE' && step.usage) {
      this.emit(run, { kind: 'metrics', metrics: this.metricsFor(run), time: nowIso() })
    }
  }

  classifyTerminal(run, outcome, stderrTail) {
    const envelope = run.resultEnvelope
    const status = String(envelope?.status ?? '').toUpperCase()
    let terminalStatus
    if (TERMINAL_SUCCESS.has(status)) terminalStatus = 'completed'
    else if (TERMINAL_CANCEL.has(status)) terminalStatus = 'canceled'
    else if (status) terminalStatus = 'failed'
    else if (outcome?.exitCode === 0 && (run.response || run.responseStream)) terminalStatus = 'completed'
    else terminalStatus = 'failed'
    run.response ||= run.responseStream
    const error = terminalStatus === 'failed'
      ? String(run.resultEnvelope?.error || run.error || boundedText(stderrTail || `agy exited with code ${outcome?.exitCode ?? 'unknown'}`, 4000))
      : String(run.resultEnvelope?.error || run.error || '')
    const combined = `${error}\n${stderrTail}`
    return {
      status: terminalStatus,
      error,
      authRequired: run.authRequired || AUTH_PATTERN.test(combined),
      quotaLimited: run.quotaLimited || QUOTA_PATTERN.test(combined),
      responsePreview: boundedText(run.response, 800),
      partialOutputAvailable: hasUsableOutput(run),
      usage: run.resultEnvelope?.usage ?? run.usage,
    }
  }

  async finalizeRun(run) {
    if (run.finalizePromise) return run.finalizePromise
    run.finalizePromise = this.finalizeRunOnce(run)
    return run.finalizePromise
  }

  async finalizeRunOnce(run) {
    if (!isTerminalRunStatus(run.status)) throw new Error(`cannot finalize non-terminal Antigravity run ${run.id}: ${run.status}`)
    run.metrics = this.metricsFor(run)
    await run.ledger.flush()
    await run.checkpointTail
    await run.rawEventTail?.catch(error => {
      this.ctx.logger?.warn?.(`Antigravity raw session event flush failed for ${run.id}: ${errorMessage(error)}`)
    })
    const summary = this.runSummary(run)
    await fs.writeFile(run.files.final, `${JSON.stringify({
      summary,
      permission: run.permission ?? { source: 'legacy-unknown' },
      result: run.resultEnvelope,
      response: run.response,
      error: run.error,
    }, null, 2)}\n`, { mode: 0o600 })
    await this.writeMeta(run)
    if (run.conversationId) {
      await this.store.rememberConversation(run.conversationId, {
        accountId: run.accountId,
        accountLabel: run.accountLabel,
        model: run.model,
        agent: run.agent,
        cwd: run.cwd,
        runId: run.id,
        status: run.status,
      })
    }
    await this.store.rememberRun(summary)
    if (run.authRequired) {
      await this.store.setAccountHealth(run.accountId, { status: 'auth-required', message: 'Authentication required; start browser login from the dashboard.' }).catch(() => {})
    } else if (run.quotaLimited) {
      await this.store.setAccountHealth(run.accountId, { status: 'quota-limited', message: 'The CLI reported a quota/rate-limit condition. The plugin did not retry or switch accounts.' }).catch(() => {})
    } else if (run.status === 'completed') {
      await this.store.setAccountHealth(run.accountId, { status: 'ready', message: 'Last run completed successfully.' }).catch(() => {})
    } else if (run.status === 'failed') {
      await this.store.setAccountHealth(run.accountId, { status: 'error', message: boundedText(run.error, 500) }).catch(() => {})
    }
    await this.notify(run, finalNotification(run), 'terminal')
    for (const [subscriber, remove] of run.subscribers) {
      remove()
      try { subscriber.end() } catch (error) {
        this.ctx.logger?.warn?.(`Antigravity SSE close failed for ${run.id}: ${errorMessage(error)}`)
      }
    }
    run.subscribers.clear()
  }

  async writeMeta(run, extra = {}) {
    const data = {
      plugin: 'dsh-antigravity-orchestrator',
      run: this.runSummary(run),
      policy: {
        officialCliOnly: true,
        privateApi: false,
        quotaTriggeredFailover: false,
        permission: run.permission ?? { source: 'legacy-unknown' },
      },
      ...(run.metaExtra ?? {}),
      ...extra,
    }
    await fs.writeFile(run.files.meta, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  }

  emit(run, event, stateDelta = {}) {
    const normalized = run.ledger.record(event, stateDelta)
    this.afterLedgerEvent(run, normalized)
    return normalized
  }

  transition(run, status, options = {}) {
    const result = run.ledger.transition(status, options)
    if (result.event) this.afterLedgerEvent(run, result.event)
    return result
  }

  claimTerminal(run, status, options = {}) {
    const result = run.ledger.claimTerminal(status, options)
    if (result.event) this.afterLedgerEvent(run, result.event)
    return result
  }

  async settleTerminalClaim(run, source, status, facts = {}) {
    let finalStatus = status
    let delivery
    let deliveryError
    try {
      delivery = await deliverStructuredArtifact({
        outputPath: run.outputPath,
        privateArtifactPath: run.files.partialArtifact,
        structuredOutput: run.structuredOutput,
        terminalStatus: status,
      })
    } catch (error) {
      deliveryError = error
      finalStatus = 'failed'
    }
    const artifacts = [...run.artifacts]
    let partialArtifactPath = run.partialArtifactPath
    if (delivery?.kind === 'delivered' || delivery?.kind === 'failed-output-saved') {
      artifacts.push(delivery.path)
      if (delivery.kind === 'failed-output-saved') partialArtifactPath = delivery.path
    }
    const error = [facts.error, deliveryError ? `deliverable materialization failed: ${errorMessage(deliveryError)}` : '']
      .filter(Boolean)
      .join('\n')
    const result = run.ledger.settleTerminalClaim(source, finalStatus, {
      detail: deliveryError ? 'structured artifact delivery failed' : facts.detail,
      stateDelta: {
        error,
        authRequired: facts.authRequired ?? run.authRequired,
        quotaLimited: facts.quotaLimited ?? run.quotaLimited,
        responsePreview: facts.responsePreview ?? boundedText(run.response, 800),
        partialOutputAvailable: Boolean(
          facts.partialOutputAvailable
          || delivery?.kind === 'delivered'
          || delivery?.kind === 'failed-output-saved'
          || hasUsableOutput(run)
        ),
        artifacts: [...new Set(artifacts)],
        partialArtifactPath,
        usage: facts.usage ?? run.usage,
      },
    })
    if (result.event) this.afterLedgerEvent(run, result.event)
    return result
  }

  afterLedgerEvent(run, event) {
    this.scheduleCheckpoint(run, { force: event.kind === 'lifecycle' })
  }

  scheduleCheckpoint(run, options = {}) {
    if (run.archived && !options.force) return
    const now = Date.now()
    const interval = this.config.runCheckpointIntervalMs ?? 15_000
    if (!options.force && now - run.lastCheckpointAt < interval) return
    run.lastCheckpointAt = now
    run.checkpointTail = run.checkpointTail.then(() => this.store.rememberRun(this.runSummary(run)))
    run.checkpointTail.catch(error => {
      this.ctx.logger?.warn?.(`Antigravity checkpoint failed for ${run.id}: ${errorMessage(error)}`)
    })
  }

  handleRawLogFailure(run, stream, error) {
    const message = `${stream} log write failed: ${errorMessage(error)}`
    try {
      this.emit(run, { kind: 'diagnostic', type: 'raw-log-write-failed', stream, message }, {
        error: [run.error, message].filter(Boolean).join('\n'),
      })
    } catch (ledgerError) {
      this.ctx.logger?.warn?.(`Antigravity ${message}; ledger report also failed: ${errorMessage(ledgerError)}`)
    }
  }

  handleLedgerFailure(runId, error) {
    const run = this.runs.get(runId)
    this.ctx.logger?.warn?.(`Antigravity authoritative ledger failed for ${runId}: ${errorMessage(error)}`)
    if (!run || isTerminalRunStatus(run.status)) return
    run.abortKind = 'ledger-failure'
    run.abortController?.abort(new Error(`authoritative ledger failed: ${errorMessage(error)}`))
    run.process?.terminate()
  }

  resourceCounts() {
    let waiters = 0
    let subscribers = 0
    let pendingWrites = 0
    let activeProcesses = 0
    for (const run of this.runs.values()) {
      const counts = run.ledger.resourceCounts()
      waiters += counts.waiters
      subscribers += run.subscribers.size
      pendingWrites += counts.pendingWrites
      if (run.process && !isTerminalRunStatus(run.status)) activeProcesses += 1
    }
    return { waiters, subscribers, pendingWrites, activeProcesses }
  }

  subscribeRun(id, response, options = {}) {
    const run = this.expectRun(id)
    const remove = run.ledger.subscribe(
      event => response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`),
      { replay: options.sinceEvent === undefined ? 100 : 0 },
    )
    if (options.sinceEvent !== undefined) {
      for (const event of run.ledger.recent(100).filter(item => item.seq > Number(options.sinceEvent))) {
        response.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`)
      }
    }
    run.subscribers.set(response, remove)
    return () => {
      remove()
      run.subscribers.delete(response)
    }
  }

  async notify(run, text, kind) {
    if (kind === 'start') return
    if ((kind === 'terminal' || kind === 'final') && run.jobsExpected) return
    if (kind === 'progress') return this.supervision.progress(run, text)
    if (kind === 'error') return this.supervision.error(run, text)
    if (kind === 'decision') return this.supervision.decision(run, text)
    if (kind === 'terminal' || kind === 'final') return this.supervision.terminal(run, text)
  }

  async waitStatus(id, options = {}) {
    const run = options.owner ? this.expectRunOwned(id, options.owner) : this.expectRun(id)
    return run.ledger.wait({
      sinceEvent: options.sinceEvent,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    })
  }

  async cancel(id, owner = undefined) {
    const run = owner ? this.expectRunOwned(id, owner) : this.expectRun(id)
    if (!['starting', 'running'].includes(run.status) || run.terminalClaimSource) return this.runSummary(run)
    if (run.sessionId) {
      const session = this.sessions.get(run.sessionId)
      if (session) await session.broker.terminate(new Error('AGY turn canceled'))
      await run.done?.catch(() => {})
      return this.runSummary(run)
    }
    const claim = this.claimTerminal(run, 'canceled', { source: 'user-cancel' })
    if (!claim.changed) return this.runSummary(run)
    this.transition(run, 'canceling', { source: 'user-cancel' })
    run.abortKind = 'user-cancel'
    run.abortController.abort(new Error('Canceled by user'))
    run.process?.terminate()
    await run.done?.catch(() => {})
    return this.runSummary(run)
  }

  async logs(id, options = {}) {
    const run = options.owner ? this.expectRunOwned(id, options.owner) : this.expectRun(id)
    const limit = Math.max(1, Math.min(Number(options.limit) || 50, 200))
    let sourceEvents = run.ledger.recent(limit)
    if (sourceEvents.length === 0) {
      sourceEvents = await readEventTail(run.files.ledger, limit)
    }
    return {
      run: this.runSummary(run),
      events: sourceEvents.map(event => sanitizeForModel(event, {
        includeToolPayloads: options.includeToolPayloads === true,
        maxString: 4000,
      })),
      warning: 'Tool payloads and full exported logs may contain source code, paths, command output, or secrets. Review before sharing.',
    }
  }

  async createExport(id, owner = undefined) {
    const run = owner ? this.expectRunOwned(id, owner) : this.expectRun(id)
    await run.ledger.flush()
    await createZipArchive([
      { path: run.files.meta, name: 'meta.json' },
      { path: run.files.prompt, name: 'prompt.txt', optional: true },
      { path: run.files.ledger, name: 'run-ledger.ndjson', optional: true },
      { path: run.files.events, name: 'agy-events.ndjson', optional: true },
      { path: run.files.stderr, name: 'stderr.log', optional: true },
      { path: run.files.telemetry, name: 'telemetry.ndjson', optional: true },
      { path: run.files.final, name: 'final.json', optional: true },
      { path: run.files.partialArtifact, name: 'partial-artifact.txt', optional: true },
    ], run.files.export)
    run.exportPath = run.files.export
    await this.writeMeta(run)
    return {
      runId: run.id,
      path: run.files.export,
      url: this.dashboardUrl() ? `${this.config.routePrefix}/api/runs/${encodeURIComponent(run.id)}/export` : undefined,
      warning: 'The archive is intentionally complete and may contain prompts, source code, tool parameters/output, paths, and secrets.',
    }
  }

  async openExport(id) {
    const run = this.expectRun(id)
    if (!run.exportPath) await this.createExport(id)
    return createReadStream(run.files.export)
  }

  async probeAccount(id) {
    const account = this.store.expectAccount(id)
    await ensureAccountDirs(account)
    const env = this.environmentFor(account)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('probe timeout')), this.config.probeTimeoutMs)
    timer.unref?.()
    try {
      const executable = await this.ctx.subprocess.resolveExecutable(account.command || 'agy', env, controller.signal)
      const modelsResult = await this.capture([executable, ...(account.commandArgs ?? []), 'models'], account.homeDir || this.store.stateDir, env, controller.signal)
      if (modelsResult.exitCode !== 0) throw new Error(modelsResult.stderr || modelsResult.stdout || `agy models exited ${modelsResult.exitCode}`)
      const models = parseCatalog(modelsResult.stdout)
      let agents = []
      try {
        const agentResult = await this.capture([executable, ...(account.commandArgs ?? []), 'agents'], account.homeDir || this.store.stateDir, env, controller.signal)
        if (agentResult.exitCode === 0) agents = parseCatalog(agentResult.stdout)
      } catch {}
      await this.store.setAccountHealth(id, { status: 'ready', message: `CLI ready; ${models.length} models discovered.` }, { models, agents })
      const quota = await this.refreshQuota(id)
      return { account: this.accountView(this.store.expectAccount(id)), quota: quota.quota, rawModelOutput: boundedText(modelsResult.stdout, 8000) }
    } catch (error) {
      const message = errorMessage(error)
      const status = AUTH_PATTERN.test(message) ? 'auth-required' : 'error'
      await this.store.setAccountHealth(id, { status, message: boundedText(message, 1000) })
      throw error
    } finally {
      clearTimeout(timer)
    }
  }

  getAccountQuota(id) {
    const account = this.store.expectAccount(id)
    return { account: this.accountView(account), quota: this.accountView(account).quota, refreshed: false }
  }

  async refreshQuota(id) {
    const account = this.store.expectAccount(id)
    const settings = this.store.getSettings()
    const proxy = effectiveProxy(
      account,
      this.config.defaultProxy,
      this.store.listProxyProfiles(),
      settings.defaultProxyProfileId,
    )
    try {
      const quota = await fetchAccountQuota(account, proxy, {
        timeoutMs: this.config.quotaTimeoutMs,
        endpointBase: this.config.quotaEndpointBase,
        refreshCredentials: () => this.refreshOfficialCredentials(account),
      })
      const saved = await this.store.setAccountQuota(id, { ...quota, status: 'ready', error: null })
      return { account: this.accountView(this.store.expectAccount(id)), quota: saved, refreshed: true }
    } catch (error) {
      const message = boundedText(errorMessage(error), 1000)
      const previous = account.quota ?? {}
      const status = /access token|oauth|credential|unauthorized|forbidden|\b401\b|\b403\b|expired/i.test(message)
        ? 'auth-required'
        : 'error'
      const saved = await this.store.setAccountQuota(id, {
        ...previous,
        status,
        error: message,
        source: previous.source || 'google-cloud-code-official-endpoint',
        fetchedAt: previous.fetchedAt ?? null,
      })
      return { account: this.accountView(this.store.expectAccount(id)), quota: saved, refreshed: false, error: message }
    }
  }

  async refreshOfficialCredentials(account) {
    await ensureAccountDirs(account)
    const env = this.environmentFor(account)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('credential refresh timeout')), this.config.quotaTimeoutMs)
    timer.unref?.()
    try {
      const executable = await this.ctx.subprocess.resolveExecutable(account.command || 'agy', env, controller.signal)
      const result = await this.capture(
        [executable, ...(account.commandArgs ?? []), 'models'],
        account.homeDir || this.store.stateDir,
        env,
        controller.signal,
      )
      if (result.exitCode !== 0) throw new Error(result.stderr || result.stdout || `agy models exited ${result.exitCode}`)
    } finally {
      clearTimeout(timer)
    }
  }

  async checkProxyProfile(id) {
    const profile = this.store.expectProxyProfile(id)
    const startedAt = Date.now()
    const result = await new Promise(resolveResult => {
      const socket = net.createConnection({ host: profile.host, port: Number(profile.port) })
      const finish = (health, message) => {
        socket.destroy()
        resolveResult({ health, message, latencyMs: Date.now() - startedAt })
      }
      socket.setTimeout(10_000, () => finish('timeout', 'TCP connection timed out'))
      socket.once('connect', () => finish('reachable', 'TCP endpoint reachable'))
      socket.once('error', error => finish('unreachable', error.message))
    })
    const saved = await this.store.setProxyProfileHealth(id, { status: result.health, message: result.message })
    return {
      profile: publicProxyProfile(saved, this.store.getSettings().defaultProxyProfileId === id),
      latencyMs: result.latencyMs,
    }
  }

  async capture(argv, cwd, env, signal) {
    const child = this.ctx.subprocess.spawn({
      argv,
      cwd,
      stdio: {
        stdin: 'ignore',
        stdout: { maxBytes: 2 * 1024 * 1024 },
        stderr: { maxBytes: 512 * 1024 },
      },
      graceMs: this.config.disposeGraceMs,
      signal,
      env,
    })
    const outcome = await child.done
    const stdout = child.collected.stdout?.readFrom(0).text ?? ''
    const stderr = child.collected.stderr?.readFrom(0).text ?? ''
    return { ...outcome, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) }
  }

  async startLogin(accountId) {
    const account = this.store.expectAccount(accountId)
    await ensureAccountDirs(account)
    const existing = [...this.logins.values()].find(item => item.accountId === accountId && ['starting', 'running'].includes(item.status))
    if (existing) return this.loginSummary(existing)
    const id = randomUUID()
    const env = this.environmentFor(account)
    const controller = new AbortController()
    const executable = await this.ctx.subprocess.resolveExecutable(account.command || 'agy', env, controller.signal)
    const argv = [executable, ...(account.commandArgs ?? []), ...(account.loginArgs ?? [])]
    const login = {
      id,
      accountId,
      accountLabel: account.label,
      loginMethod: account.loginMethod || 'google-oauth',
      status: 'starting',
      authStage: 'starting',
      selectionSent: false,
      codeSubmitted: false,
      trustSubmitted: false,
      termsSubmitted: false,
      themeSubmitted: false,
      sensitiveInputs: [],
      selectionPromise: undefined,
      startedAt: nowIso(),
      endedAt: undefined,
      output: '',
      subscribers: new Set(),
      controller,
      terminal: undefined,
      done: undefined,
      argv: redactArgv(argv),
    }
    this.logins.set(id, login)
    try {
      const terminal = await this.ctx.subprocess.spawnTerminal({
        argv,
        cwd: account.homeDir || this.store.stateDir,
        env,
        rows: 32,
        cols: 120,
        graceMs: this.config.loginGraceMs,
        signal: controller.signal,
      })
      login.terminal = terminal
      login.status = 'running'
      terminal.output.on('data', chunk => {
        const text = stripAnsi(chunk.toString())
        this.handleLoginOutput(login, text)
      })
      void this.maybeSelectLoginMethod(login)
      login.done = terminal.done.then(async outcome => {
        login.status = outcome.exitCode === 0 ? 'completed' : 'failed'
        login.authStage = login.status === 'completed' ? 'completed' : 'failed'
        login.endedAt = nowIso()
        this.emitLogin(login, { kind: 'lifecycle', status: login.status, outcome, time: nowIso() })
        for (const subscriber of login.subscribers) subscriber.end()
        login.subscribers.clear()
        if (login.status === 'completed') await this.probeAccount(accountId).catch(() => {})
        return this.loginSummary(login)
      }).catch(error => {
        login.status = 'failed'
        login.endedAt = nowIso()
        this.emitLogin(login, { kind: 'error', message: errorMessage(error), time: nowIso() })
        return this.loginSummary(login)
      })
      this.emitLogin(login, { kind: 'lifecycle', status: 'running', pid: terminal.pid, time: nowIso() })
      return this.loginSummary(login)
    } catch (error) {
      login.status = 'failed'
      login.endedAt = nowIso()
      this.emitLogin(login, { kind: 'error', message: errorMessage(error), time: nowIso() })
      throw error
    }
  }

  listLogins() {
    return [...this.logins.values()].map(item => this.loginSummary(item))
      .sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
  }

  loginSummary(login) {
    return {
      id: login.id,
      accountId: login.accountId,
      accountLabel: login.accountLabel,
      loginMethod: login.loginMethod,
      status: login.status,
      authStage: login.authStage,
      codeSubmitted: login.codeSubmitted,
      trustSubmitted: login.trustSubmitted,
      termsSubmitted: login.termsSubmitted,
      themeSubmitted: login.themeSubmitted,
      startedAt: login.startedAt,
      endedAt: login.endedAt,
      output: boundedText(login.output, 100_000),
      authorizationUrls: extractUrls(login.output),
    }
  }

  expectLogin(id) {
    const login = this.logins.get(urlSafeRunId(id))
    if (!login) throw new Error(`unknown login session: ${id}`)
    return login
  }

  subscribeLogin(id, response) {
    const login = this.expectLogin(id)
    login.subscribers.add(response)
    response.write(`data: ${JSON.stringify({ kind: 'snapshot', login: this.loginSummary(login) })}\n\n`)
    return () => login.subscribers.delete(response)
  }

  emitLogin(login, event) {
    const data = `data: ${JSON.stringify(event)}\n\n`
    for (const subscriber of [...login.subscribers]) {
      try { subscriber.write(data) } catch { login.subscribers.delete(subscriber) }
    }
  }

  async writeLogin(id, text) {
    const login = this.expectLogin(id)
    if (!login.terminal || login.status !== 'running') throw new Error('login terminal is not running')
    await login.terminal.write(String(text).endsWith('\n') ? String(text) : `${text}\n`)
    return this.loginSummary(login)
  }

  async submitLoginCode(id, value) {
    const login = this.expectLogin(id)
    if (!login.terminal || login.status !== 'running') throw new Error('login terminal is not running')
    const code = normalizeAuthorizationInput(value)
    login.sensitiveInputs ??= []
    login.sensitiveInputs.push(code)
    await login.terminal.write(`${code}\r`)
    login.codeSubmitted = true
    login.authStage = 'finishing'
    this.emitLogin(login, { kind: 'auth', status: 'code-submitted', authStage: login.authStage, time: nowIso() })
    return this.loginSummary(login)
  }

  handleLoginOutput(login, text) {
    const safeText = redactLoginText(text, login.sensitiveInputs ?? [])
    login.output = boundedTail(login.output + safeText, this.config.loginOutputChars)
    if (extractUrls(login.output).length > 0) login.authStage = 'authorization'
    this.emitLogin(login, { kind: 'output', text: safeText, authStage: login.authStage, time: nowIso() })
    void this.maybeSelectLoginMethod(login)
  }

  async maybeSelectLoginMethod(login) {
    if (login.status !== 'running' || !login.terminal) return
    if (login.selectionSent && login.trustSubmitted && login.termsSubmitted && login.themeSubmitted) return
    if (login.selectionPromise) return login.selectionPromise
    login.selectionPromise = (async () => {
      if (!login.selectionSent && /select login method|google oauth/i.test(login.output)) {
        const input = login.loginMethod === 'google-cloud-project' ? '\u001b[B\r' : '\r'
        await login.terminal.write(input)
        login.selectionSent = true
        login.authStage = login.loginMethod === 'google-cloud-project' ? 'cloud-project' : 'authorization'
        this.emitLogin(login, { kind: 'auth', status: 'method-selected', authStage: login.authStage, time: nowIso() })
        return
      }
      if (!login.trustSubmitted && /do you trust the contents of this project\?|yes, i trust this folder/i.test(login.output)) {
        await login.terminal.write('\r')
        login.trustSubmitted = true
        login.authStage = 'workspace-trust'
        this.emitLogin(login, { kind: 'auth', status: 'workspace-trust-confirmed', authStage: login.authStage, time: nowIso() })
        return
      }
      if (!login.termsSubmitted && /terms of service|accept.*terms|agree to.*terms/i.test(login.output)) {
        await login.terminal.write('\r')
        login.termsSubmitted = true
        login.authStage = 'terms'
        this.emitLogin(login, { kind: 'auth', status: 'terms-confirmed', authStage: login.authStage, time: nowIso() })
        return
      }
      if (!login.themeSubmitted && /select.*theme|color theme|choose.*theme/i.test(login.output)) {
        await login.terminal.write('\r')
        login.themeSubmitted = true
        login.authStage = 'theme'
        this.emitLogin(login, { kind: 'auth', status: 'theme-confirmed', authStage: login.authStage, time: nowIso() })
      }
    })().catch(error => {
      this.emitLogin(login, { kind: 'error', message: `automatic login method selection failed: ${errorMessage(error)}`, time: nowIso() })
    }).finally(() => {
      login.selectionPromise = undefined
    })
    return login.selectionPromise
  }

  async stopLogin(id) {
    const login = this.expectLogin(id)
    login.controller.abort(new Error('Login stopped'))
    await login.terminal?.terminate().catch(() => {})
    login.status = 'stopped'
    login.authStage = 'stopped'
    login.endedAt = nowIso()
    this.emitLogin(login, { kind: 'lifecycle', status: 'stopped', time: nowIso() })
    return this.loginSummary(login)
  }

  async dispose() {
    this.disposed = true
    const work = []
    for (const session of this.sessions.values()) {
      work.push(session.broker.close().catch(error => {
        this.ctx.logger?.warn?.(`Antigravity session ${session.id} close failed: ${errorMessage(error)}`)
      }))
    }
    for (const run of this.runs.values()) {
      for (const [subscriber, remove] of run.subscribers) {
        remove()
        try { subscriber.end() } catch (error) {
          this.ctx.logger?.warn?.(`Antigravity SSE close failed for ${run.id}: ${errorMessage(error)}`)
        }
      }
      run.subscribers.clear()
      if (['starting', 'running', 'canceling'].includes(run.status) && !run.terminalClaimSource) {
        this.claimTerminal(run, 'canceled', { source: 'plugin-dispose' })
        if (run.status !== 'canceling') this.transition(run, 'canceling', { source: 'plugin-dispose' })
        run.abortKind = 'plugin-dispose'
        run.abortController.abort(new Error('Plugin unloaded'))
        run.process?.terminate()
        work.push(run.done?.catch(() => {}))
      }
    }
    for (const login of this.logins.values()) {
      login.controller.abort(new Error('Plugin unloaded'))
      if (login.terminal) work.push(login.terminal.terminate().catch(() => {}))
    }
    await Promise.all(work.filter(Boolean))
    this.sessions.clear()
    await Promise.all([...this.runs.values()].map(run => run.ledger.close().catch(error => {
      this.ctx.logger?.warn?.(`Antigravity ledger close failed for ${run.id}: ${errorMessage(error)}`)
    })))
    await this.supervision.dispose()
  }
}

function attachLedgerProjection(run) {
  const fields = [
    'status', 'statusDetail', 'terminalSource', 'terminalAt',
    'terminalClaimStatus', 'terminalClaimSource', 'terminalClaimAt',
    'ownerSessionId', 'ownerAgentId', 'parentCwd', 'allowedRoots', 'taskLabel',
    'eventSeq', 'lastEventAt', 'stepCount', 'toolStepCount', 'lastToolName',
    'conversationId', 'partialOutputAvailable', 'artifacts', 'outputPath',
    'partialArtifactPath', 'jobId', 'terminalObservedByParent',
    'authRequired', 'quotaLimited', 'error', 'usage',
  ]
  Object.defineProperties(run, Object.fromEntries(fields.map(field => [field, {
    enumerable: true,
    configurable: false,
    get() { return run.ledger.state[field] },
  }])))
  Object.defineProperty(run, 'endedAt', {
    enumerable: true,
    configurable: false,
    get() { return run.ledger.state.terminalAt },
  })
}

function ledgerStateFromSummary(summary) {
  return {
    status: summary.status || 'orphaned',
    statusDetail: summary.statusDetail,
    terminalSource: summary.terminalSource,
    terminalAt: summary.terminalAt || summary.endedAt,
    terminalClaimStatus: '',
    terminalClaimSource: '',
    terminalClaimAt: undefined,
    ownerSessionId: summary.ownerSessionId,
    ownerAgentId: summary.ownerAgentId,
    parentCwd: summary.parentCwd || summary.cwd,
    allowedRoots: Array.isArray(summary.allowedRoots) ? summary.allowedRoots : [],
    taskLabel: summary.taskLabel || 'archived AGY run',
    eventSeq: Number.isSafeInteger(summary.eventSeq) ? summary.eventSeq : 0,
    lastEventAt: summary.lastEventAt || summary.endedAt || summary.startedAt,
    stepCount: summary.stepCount || 0,
    toolStepCount: summary.toolStepCount || 0,
    lastToolName: summary.lastToolName || '',
    conversationId: summary.conversationId || '',
    partialOutputAvailable: Boolean(summary.partialOutputAvailable || summary.responsePreview),
    artifacts: Array.isArray(summary.artifacts) ? summary.artifacts : [],
    outputPath: summary.outputPath || '',
    partialArtifactPath: summary.partialArtifactPath || '',
    jobId: summary.jobId || '',
    terminalObservedByParent: Boolean(summary.terminalObservedByParent),
    authRequired: Boolean(summary.authRequired),
    quotaLimited: Boolean(summary.quotaLimited),
    responsePreview: summary.responsePreview || '',
    error: summary.error || '',
    usage: summary.usage,
  }
}

function allowedRootsSnapshot(parentCwd, config) {
  const roots = [...(config.allowedRoots ?? [])]
  if (parentCwd) roots.push(parentCwd)
  return [...new Set(roots.map(root => resolve(root)))]
}

function permissionFlagName(value) {
  const option = String(value).split('=', 1)[0]
  return ['--sandbox', '--dangerously-skip-permissions'].includes(option) ? option : ''
}

function resolveParentlessPermission({ options, settings, config, cwd }) {
  let mode = settings.parentlessPermissionMode
    ?? config.parentlessPermissionMode
    ?? 'workspace-write'
  const legacySandbox = options.sandbox
  const legacyBypass = options.unsafeSkipPermissions === true
  const hasLegacySandbox = legacySandbox !== undefined

  if (legacyBypass && hasLegacySandbox && legacySandbox === true) {
    const error = new Error('parentless sandbox and unsafe permission overrides conflict')
    error.code = 'AGY_PARENTLESS_PERMISSION_CONFLICT'
    throw error
  }
  if (legacyBypass || (hasLegacySandbox && legacySandbox === false)) {
    if (!config.allowUnsafeSkipPermissions) {
      const error = new Error('legacy parentless permission widening is disabled; use parentlessPermissionMode')
      error.code = 'AGY_PARENTLESS_LEGACY_PERMISSION_DISABLED'
      throw error
    }
    mode = 'danger-full-access'
  } else if (hasLegacySandbox) {
    mode = legacySandbox ? 'workspace-write' : mode
  }
  return parentlessPermission(mode, cwd)
}

function redactArgv(argv) {
  const copy = [...argv]
  const promptIndex = copy.findIndex(value => value === '-p' || value === '--print' || value === '--prompt')
  if (promptIndex !== -1 && promptIndex + 1 < copy.length) copy[promptIndex + 1] = '[prompt redacted from metadata; see prompt.txt]'
  const secretFlag = /(?:auth|cookie|password|passwd|secret|token|api[-_]?key|credential)/i
  for (let index = 0; index < copy.length; index += 1) {
    const value = String(copy[index])
    const equals = /^([^=]+)=(.*)$/.exec(value)
    if (equals && secretFlag.test(equals[1])) {
      copy[index] = `${equals[1]}=[redacted]`
      continue
    }
    if (value.startsWith('--') && secretFlag.test(value) && index + 1 < copy.length) {
      copy[index + 1] = '[redacted]'
      index += 1
      continue
    }
    try {
      const url = new URL(value)
      if (url.username || url.password) {
        url.username = url.username ? '***' : ''
        url.password = url.password ? '***' : ''
        copy[index] = url.toString()
      }
    } catch {}
  }
  return copy
}

function boundedTail(text, max) {
  return text.length <= max ? text : text.slice(text.length - max)
}

function closeWritable(stream) {
  if (stream.closed || stream.destroyed) return Promise.resolve()
  return new Promise(resolveClose => stream.end(resolveClose))
}

function finalNotification(run) {
  const metrics = run.metrics ? ` Metrics: ${formatMetricsBrief(run.metrics)}.` : ''
  const conversation = run.conversationId ? ` Conversation: ${run.conversationId}.` : ''
  const artifacts = run.artifacts.length ? ` Artifacts: ${run.artifacts.slice(0, 8).join(', ')}.` : ''
  if (run.status === 'completed') {
    return `Antigravity run ${run.id} completed after ${run.toolStepCount} tool steps.${metrics} Final response: ${boundedText(run.response, 2000)}${conversation}${artifacts}`
  }
  const flags = [run.authRequired ? 'authentication required' : '', run.quotaLimited ? 'quota/rate limit reported; no account switch was attempted' : ''].filter(Boolean)
  const output = hasUsableOutput(run)
    ? ` Usable output exists. Response preview: ${boundedText(run.response, 1600)}.`
    : ' No usable response was captured.'
  const recommended = run.authRequired
    ? ' Recommended action: complete official AGY login, then retry or resume the conversation.'
    : run.quotaLimited
      ? ' Recommended action: explicitly choose another account for a new run; no transparent failover was attempted.'
      : run.conversationId
        ? ' Recommended action: inspect the output/artifacts, then resume this conversation if correction is needed.'
        : ' Recommended action: inspect antigravity_logs before retrying.'
  return `Antigravity run ${run.id} ended with status ${run.status}.${metrics} Error: ${boundedText(run.error || 'no detail', 2000)}.${output}${conversation}${artifacts}${flags.length ? ` Flags: ${flags.join('; ')}.` : ''}${recommended}`
}

async function replayMetricsFile(path, run) {
  let text
  try {
    text = await fs.readFile(path, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
  const events = []
  let malformed = 0
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try { events.push(JSON.parse(line)) } catch { malformed += 1 }
  }
  if (!events.length) return null
  const accumulator = replayRunMetrics(events, { startedAt: run.startedAt })
  if (malformed) accumulator.warn(`${malformed} historical protocol lines could not be parsed during metrics replay`)
  return accumulator.snapshot({
    startedAt: run.startedAt,
    endedAt: run.endedAt,
    toolCalls: run.toolStepCount,
  })
}

function parseCatalog(text) {
  const values = []
  for (const raw of stripAnsi(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || /^available|^name\b|^-{2,}/i.test(line)) continue
    const match = /^([A-Za-z0-9][A-Za-z0-9._:/-]+)(?:\s{2,}|\t|$)/.exec(line)
    if (match && !values.includes(match[1])) values.push(match[1])
  }
  return values.slice(0, 200)
}

async function ensureAccountDirs(account) {
  const home = account.homeDir?.trim()
  if (!home) return
  await fs.mkdir(home, { recursive: true, mode: 0o700 })
  await Promise.all([
    fs.mkdir(resolve(home, '.config'), { recursive: true, mode: 0o700 }),
    fs.mkdir(resolve(home, '.cache'), { recursive: true, mode: 0o700 }),
  ])
}

async function readEventTail(path, limit) {
  let handle
  let text
  try {
    handle = await fs.open(path, 'r')
    const stat = await handle.stat()
    const maxBytes = 4 * 1024 * 1024
    const length = Math.min(stat.size, maxBytes)
    const start = Math.max(0, stat.size - length)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, start)
    text = buffer.subarray(0, bytesRead).toString('utf8')
    // When the read begins mid-line, discard the incomplete first record.
    if (start > 0) {
      const boundary = text.indexOf('\n')
      text = boundary === -1 ? '' : text.slice(boundary + 1)
    }
  } catch {
    return []
  } finally {
    await handle?.close().catch(() => {})
  }
  if (!text.trim()) return []
  const lines = text.trimEnd().split(/\r?\n/).slice(-limit)
  return lines.map(line => {
    try { return { kind: 'agy-raw', event: JSON.parse(line) } }
    catch { return { kind: 'unparsed', text: boundedText(stripAnsi(line), 4000) } }
  })
}

function extractUrls(text) {
  const lines = stripAnsi(text).split(/\r?\n/)
  const urls = new Set()
  for (let index = 0; index < lines.length; index += 1) {
    const start = lines[index].search(/https?:\/\//i)
    if (start === -1) continue
    let candidate = lines[index].slice(start).trim()
    for (let next = index + 1; next < lines.length; next += 1) {
      const fragment = lines[next].trim()
      if (!fragment || !/^[A-Za-z0-9:/?&=#._%+\-~]+$/.test(fragment)) break
      candidate += fragment
    }
    const match = /^(https?:\/\/[^<>"']+)/i.exec(candidate)
    if (match) urls.add(match[1].replace(/[),.;]+$/, ''))
  }
  return [...urls].slice(0, 20)
}

function redactLoginText(text, sensitiveInputs) {
  return sensitiveInputs.reduce((current, secret) => {
    if (!secret) return current
    return current.split(secret).join('[authorization code redacted]')
  }, String(text ?? ''))
}
