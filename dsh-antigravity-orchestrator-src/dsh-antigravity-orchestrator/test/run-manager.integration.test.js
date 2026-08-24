import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { PassThrough } from 'node:stream'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { RunManager } from '../lib/runner.js'
import { StateStore } from '../lib/state.js'

const fakeAgy = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'e2e', 'fake-agy.mjs')

function subprocessRuntime() {
  return {
    async resolveExecutable(executable) { return executable },
    spawn(spec) {
      const child = spawn(spec.argv[0], spec.argv.slice(1), {
        cwd: spec.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const done = new Promise((resolveDone, rejectDone) => {
        child.once('error', rejectDone)
        child.once('close', (exitCode, signal) => resolveDone({ exitCode, signal }))
      })
      child.done = done
      if (spec.stdio?.stdin && typeof spec.stdio.stdin === 'object' && Object.hasOwn(spec.stdio.stdin, 'data')) {
        child.stdin.write(spec.stdio.stdin.data)
        child.stdin.end()
      }
      child.waitForExit = async () => { await done; return true }
      child.terminate = () => { child.kill() }
      child.pid = child.pid
      return child
    },
  }
}

function owner(id) {
  return {
    id: `agent-${id}`,
    status: 'running',
    session: { id: `session-${id}`, header: { id: `session-${id}`, cwd: process.cwd() } },
    inject() {},
    steer() {},
    followup() {},
  }
}

function permissionRuntime(mode = 'workspace-write', approval = 'ask') {
  return {
    sandboxPolicy: {
      resolve({ session }) {
        return { mode, workspaceRoot: session.header.cwd, sessionId: session.id }
      },
    },
    approval: {
      config: { policy: approval },
      overrideOf() { return approval },
    },
  }
}

test('RunManager persists an owner-scoped ledger and settles a real fake AGY process', async () => {
  const stateDir = await mkdtemp(resolve(tmpdir(), 'agy-manager-integration-'))
  try {
    const store = await new StateStore(stateDir, { defaultRotationMode: 'manual' }).init()
    await store.upsertAccount({
      id: 'fake',
      label: 'Fake AGY',
      command: process.execPath,
      commandArgs: [fakeAgy],
      runArgs: [],
      env: { E2E_ACCOUNT_ID: 'integration' },
    })
    await store.updateSettings({ defaultAccountId: 'fake', rotationMode: 'manual' })
    const cwd = process.cwd()
    const manager = await new RunManager({ subprocess: subprocessRuntime(), logger: { warn() {} }, ...permissionRuntime() }, store, {
      stateDir,
      allowedRoots: [stateDir, process.cwd()],
      maxEventMemory: 1_000,
      maxStatusWaitMs: 30_000,
      runCheckpointIntervalMs: 1_000,
      disposeGraceMs: 1_000,
      maxRunMs: 60_000,
      watchdogMarginMs: 1_000,
      parentlessPermissionMode: 'workspace-write',
    }).init()
    const firstOwner = owner('a')
    const prepared = await manager.prepare({ task: 'prepare only', accountId: 'fake', cwd, parentAgent: firstOwner, supervision: 'off' })
    assert.equal(manager.runs.size, 0)
    assert.equal(await access(prepared.logDir).then(() => true, () => false), false)
    const run = await manager.start({
      task: 'integration task',
      accountId: 'fake',
      cwd,
      parentAgent: firstOwner,
      supervision: 'off',
    })
    const summary = await run.done
    assert.equal(summary.status, 'completed')
    assert.equal(summary.ownerSessionId, 'session-a')
    assert.ok(summary.eventSeq >= 5)
    assert.equal(summary.metrics.usage.outputTokens, 300)
    const ledgerPath = resolve(summary.logDir, 'run-ledger.ndjson')
    const rows = (await readFile(ledgerPath, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
    assert.deepEqual(rows.map(row => row.seq), rows.map((_, index) => index + 1))
    assert.equal(rows.at(-1).status, 'completed')
    const waited = await manager.waitStatus(run.id, { owner: firstOwner, sinceEvent: 0, timeoutMs: 1_000 })
    assert.equal(waited.reason, 'terminal')
    assert.throws(() => manager.expectRunOwned(run.id, owner('b')), /another parent session/)
    await manager.dispose()
    assert.deepEqual(manager.resourceCounts(), { waiters: 0, subscribers: 0, pendingWrites: 0, activeProcesses: 0 })
  } finally {
    await new Promise(resolve => setTimeout(resolve, 1_000))
    await rm(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('RunManager reuses one official stream-json process for two serialized session turns', async () => {
  const stateDir = await mkdtemp(resolve(tmpdir(), 'agy-session-manager-'))
  try {
    const store = await new StateStore(stateDir, { defaultRotationMode: 'manual' }).init()
    await store.upsertAccount({
      id: 'persistent',
      label: 'Persistent Fake AGY',
      command: process.execPath,
      commandArgs: [fakeAgy],
      runArgs: [],
      env: { E2E_ACCOUNT_ID: 'persistent', E2E_PERSISTENT: '1' },
    })
    await store.updateSettings({ defaultAccountId: 'persistent', rotationMode: 'manual' })
    const cwd = process.cwd()
    const manager = await new RunManager({ subprocess: subprocessRuntime(), logger: { warn() {} }, ...permissionRuntime() }, store, {
      stateDir,
      allowedRoots: [stateDir, process.cwd()],
      maxEventMemory: 1_000,
      maxStatusWaitMs: 30_000,
      runCheckpointIntervalMs: 1_000,
      disposeGraceMs: 1_000,
      maxRunMs: 60_000,
      watchdogMarginMs: 1_000,
      sessionIdleTimeoutMs: 60_000,
    }).init()
    const firstOwner = owner('session-owner')
    const session = await manager.startSession({ accountId: 'persistent', cwd, parentAgent: firstOwner })
    const first = await manager.sendSession(session.sessionId, 'one', firstOwner)
    const firstSummary = await first.done
    const second = await manager.sendSession(session.sessionId, 'two', firstOwner)
    const secondSummary = await second.done
    assert.equal(firstSummary.status, 'completed')
    assert.equal(secondSummary.status, 'completed')
    assert.equal(firstSummary.conversationId, secondSummary.conversationId)
    assert.equal(firstSummary.responsePreview, 'persistent:one')
    assert.equal(secondSummary.responsePreview, 'persistent:two')
    assert.notEqual(first.id, second.id)
    assert.equal(manager.sessions.size, 1)
    await manager.closeSession(session.sessionId, firstOwner)
    await manager.dispose()
    assert.equal(manager.sessions.size, 0)
  } finally {
    await new Promise(resolve => setTimeout(resolve, 1_000))
    await rm(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('failed AGY protocol output remains visible as failed-with-output', async () => {
  const stateDir = await mkdtemp(resolve(tmpdir(), 'agy-failed-output-'))
  try {
    const store = await new StateStore(stateDir, { defaultRotationMode: 'manual' }).init()
    await store.upsertAccount({ id: 'failed', label: 'Failed Fake AGY', command: process.execPath, commandArgs: [fakeAgy], runArgs: [], env: { E2E_ACCOUNT_ID: 'failed', E2E_FAILURE_WITH_OUTPUT: '1' } })
    await store.updateSettings({ defaultAccountId: 'failed', rotationMode: 'manual' })
    const manager = await new RunManager({ subprocess: subprocessRuntime(), logger: { warn() {} }, ...permissionRuntime() }, store, { stateDir, allowedRoots: [stateDir, process.cwd()], maxRunMs: 60_000, watchdogMarginMs: 1_000, disposeGraceMs: 1_000 }).init()
    const run = await manager.start({ task: 'failure output', accountId: 'failed', cwd: process.cwd(), parentAgent: owner('failed-output'), supervision: 'off' })
    const summary = await run.done
    assert.equal(summary.status, 'failed')
    assert.equal(summary.outcomeClass, 'failed-with-output')
    assert.match(summary.responsePreview, /completed:failure output/)
    assert.match(summary.error, /simulated protocol failure/)
    await manager.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('restart reconciliation converts persisted active runs to orphaned without false liveness', async () => {
  const stateDir = await mkdtemp(resolve(tmpdir(), 'agy-orphan-reconcile-'))
  try {
    const store = await new StateStore(stateDir, { defaultRotationMode: 'manual' }).init()
    const runId = 'persisted-active-run'
    const logDir = store.runDir(runId)
    await mkdir(logDir, { recursive: true })
    await store.rememberRun({ id: runId, status: 'running', accountId: 'default', accountLabel: 'Default', cwd: process.cwd(), startedAt: new Date().toISOString(), logDir, stepCount: 2, toolStepCount: 1, ownerSessionId: 'session-a', eventSeq: 0 })
    const manager = await new RunManager({ logger: { warn() {} } }, store, { stateDir, maxEventMemory: 100, maxStatusWaitMs: 10_000, allowedRoots: [process.cwd()] }).init()
    const summary = manager.runSummary(manager.expectRun(runId))
    assert.equal(summary.status, 'orphaned')
    assert.equal(manager.activeCounts().size, 0)
    const ledger = await readFile(resolve(logDir, 'run-ledger.ndjson'), 'utf8')
    assert.match(ledger, /restart-reconciliation/)
    await manager.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

test('never-exit AGY is canceled with no live process, waiter, subscriber, or ledger writer', async () => {
  const stateDir = await mkdtemp(resolve(tmpdir(), 'agy-never-exit-'))
  try {
    const store = await new StateStore(stateDir, { defaultRotationMode: 'manual' }).init()
    await store.upsertAccount({ id: 'never', label: 'Never Fake AGY', command: process.execPath, commandArgs: [fakeAgy], runArgs: [], env: { E2E_ACCOUNT_ID: 'never', E2E_NEVER_EXIT: '1' } })
    await store.updateSettings({ defaultAccountId: 'never', rotationMode: 'manual' })
    const manager = await new RunManager({ subprocess: subprocessRuntime(), logger: { warn() {} }, ...permissionRuntime() }, store, { stateDir, allowedRoots: [stateDir, process.cwd()], maxRunMs: 60_000, watchdogMarginMs: 1_000, disposeGraceMs: 1_000 }).init()
    const run = await manager.start({ task: 'never exit', accountId: 'never', cwd: process.cwd(), parentAgent: owner('never'), supervision: 'off' })
    await new Promise(resolve => setTimeout(resolve, 100))
    const canceled = await manager.cancel(run.id, owner('never'))
    assert.equal(canceled.status, 'canceled')
    assert.deepEqual(manager.resourceCounts(), { waiters: 0, subscribers: 0, pendingWrites: 0, activeProcesses: 0 })
    await manager.dispose()
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})
