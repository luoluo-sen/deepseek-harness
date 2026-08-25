import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { RunManager } from '../lib/runner.js'
import { StateStore } from '../lib/state.js'

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const fakeAgy = resolve(packageRoot, 'e2e', 'fake-agy.mjs')

function owner(id, cwd = process.cwd()) {
  return {
    id: `agent-${id}`,
    session: { id: `session-${id}`, header: { id: `session-${id}`, cwd } },
  }
}

function permissionRuntime(modeRef, approval = 'ask') {
  return {
    sandboxPolicy: {
      resolve({ session }) {
        return { mode: modeRef.value, workspaceRoot: session.header.cwd, sessionId: session.id }
      },
    },
    approval: {
      config: { policy: approval },
      overrideOf() { return approval },
    },
  }
}

function subprocessRuntime(spawnCounter) {
  return {
    async resolveExecutable(executable) { return executable },
    spawn(spec) {
      if (spawnCounter) spawnCounter.count += 1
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
      return child
    },
  }
}

async function createStore(env = {}) {
  const stateDir = await mkdtemp(resolve(tmpdir(), 'agy-permission-inheritance-'))
  const store = await new StateStore(stateDir, { defaultRotationMode: 'manual' }).init()
  await store.upsertAccount({
    id: 'fake',
    label: 'Fake AGY',
    command: process.execPath,
    commandArgs: [fakeAgy],
    runArgs: [],
    env,
  })
  await store.updateSettings({ defaultAccountId: 'fake', rotationMode: 'manual', parentlessPermissionMode: 'workspace-write' })
  return { stateDir, store }
}

function managerFor(stateDir, store, modeRef, approval = 'ask', allowedRoots = [process.cwd()], spawnCounter) {
  return new RunManager({
    subprocess: subprocessRuntime(spawnCounter),
    logger: { warn() {} },
    ...permissionRuntime(modeRef, approval),
  }, store, {
    stateDir,
    allowedRoots,
    maxEventMemory: 1_000,
    maxStatusWaitMs: 30_000,
    runCheckpointIntervalMs: 1_000,
    disposeGraceMs: 1_000,
    maxRunMs: 60_000,
    watchdogMarginMs: 1_000,
    sessionIdleTimeoutMs: 60_000,
    parentlessPermissionMode: 'workspace-write',
  })
}

test('parent modes map to exact AGY flags and reject read-only/custom tuples before spawn', async () => {
  const cases = [
    { mode: 'danger-full-access', approval: 'never', flag: '--dangerously-skip-permissions', absent: '--sandbox' },
    { mode: 'workspace-write', approval: 'ask', flag: '--sandbox', absent: '--dangerously-skip-permissions' },
  ]
  for (const item of cases) {
    const { stateDir, store } = await createStore()
    const modeRef = { value: item.mode }
    const manager = await managerFor(stateDir, store, modeRef, item.approval).init()
    try {
      const prepared = await manager.prepare({ task: item.mode, accountId: 'fake', cwd: process.cwd(), parentAgent: owner(item.mode) })
      assert.equal(prepared.argv.filter(value => value === item.flag).length, 1)
      assert.equal(prepared.argv.includes(item.absent), false)
      assert.equal(prepared.permission.dshSandboxMode, item.mode)
      assert.equal(prepared.permission.dshApprovalPolicy, item.approval)
    } finally {
      await manager.dispose()
      await rm(stateDir, { recursive: true, force: true })
    }
  }

  const { stateDir, store } = await createStore()
  const modeRef = { value: 'read-only' }
  const spawnCounter = { count: 0 }
  const manager = await managerFor(stateDir, store, modeRef, 'ask', [process.cwd()], spawnCounter).init()
  try {
    await assert.rejects(
      () => manager.prepare({ task: 'read-only', accountId: 'fake', cwd: process.cwd(), parentAgent: owner('read-only') }),
      error => error.code === 'AGY_DSH_READ_ONLY_UNSUPPORTED',
    )
    assert.equal(spawnCounter.count, 0)
    modeRef.value = 'danger-full-access'
    await assert.rejects(
      () => manager.prepare({ task: 'custom', accountId: 'fake', cwd: process.cwd(), parentAgent: owner('custom') }),
      error => error.code === 'AGY_DSH_CUSTOM_PERMISSION_UNSUPPORTED',
    )
  } finally {
    await manager.dispose()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('parent-owned legacy overrides are rejected and capture wins the archive-hydration race', async () => {
  const { stateDir, store } = await createStore()
  const modeRef = { value: 'workspace-write' }
  const manager = await managerFor(stateDir, store, modeRef, 'ask').init()
  try {
    await assert.rejects(
      () => manager.prepare({ task: 'override', accountId: 'fake', cwd: process.cwd(), parentAgent: owner('override'), sandbox: false }),
      error => error.code === 'AGY_DSH_PERMISSION_OVERRIDE_REJECTED',
    )

    let release
    manager.archiveHydration = new Promise(resolveHydration => { release = resolveHydration })
    const preparing = manager.prepare({ task: 'race', accountId: 'fake', cwd: process.cwd(), parentAgent: owner('race') })
    await Promise.resolve()
    modeRef.value = 'danger-full-access'
    release()
    const prepared = await preparing
    assert.equal(prepared.permission.dshSandboxMode, 'workspace-write')
    assert.equal(prepared.argv.includes('--sandbox'), true)
    assert.equal(prepared.argv.includes('--dangerously-skip-permissions'), false)
  } finally {
    await manager.dispose()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('a full-access AGY echo mismatch fails closed and records safe permission facts', async () => {
  const { stateDir, store } = await createStore({ E2E_ACCOUNT_ID: 'echo-mismatch', E2E_PERMISSION_MODE: 'request-review' })
  const modeRef = { value: 'danger-full-access' }
  const manager = await managerFor(stateDir, store, modeRef, 'never').init()
  try {
    const run = await manager.start({ task: 'echo mismatch', accountId: 'fake', cwd: process.cwd(), parentAgent: owner('echo'), supervision: 'off' })
    const summary = await run.done
    assert.equal(summary.status, 'failed')
    assert.match(summary.error, /AGY_PERMISSION_ECHO_MISMATCH/)
    assert.equal(summary.permission.source, 'dsh-parent-snapshot')
    assert.equal(summary.permission.dshSandboxMode, 'danger-full-access')
    assert.equal(Object.hasOwn(summary.permission, 'token'), false)
    assert.equal(Object.hasOwn(summary.permission, 'argv'), false)
  } finally {
    await manager.dispose()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('persistent turns keep the session-creation permission snapshot after a parent switch', async () => {
  const { stateDir, store } = await createStore({ E2E_ACCOUNT_ID: 'persistent-inheritance', E2E_PERSISTENT: '1' })
  const modeRef = { value: 'workspace-write' }
  const manager = await managerFor(stateDir, store, modeRef, 'ask').init()
  const parent = owner('persistent-inheritance')
  try {
    const session = await manager.startSession({ accountId: 'fake', cwd: process.cwd(), parentAgent: parent })
    modeRef.value = 'danger-full-access'
    const turn = await manager.sendSession(session.sessionId, 'keep snapshot', parent)
    const summary = await turn.done
    assert.equal(summary.permission.dshSandboxMode, 'workspace-write')
    assert.equal(summary.permission.agySandbox, true)
    assert.equal(summary.permission.agySkipPermissions, false)
    await manager.closeSession(session.sessionId, parent)
  } finally {
    await manager.dispose()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('full access does not bypass host cwd ownership checks', async () => {
  const { stateDir, store } = await createStore()
  const modeRef = { value: 'danger-full-access' }
  const manager = await managerFor(stateDir, store, modeRef, 'never').init()
  try {
    await assert.rejects(
      () => manager.prepare({ task: 'outside', accountId: 'fake', cwd: tmpdir(), parentAgent: owner('ownership') }),
      /outside the authorized workspace roots/,
    )
  } finally {
    await manager.dispose()
    await rm(stateDir, { recursive: true, force: true })
  }
})

test('Full access can write inside the authorized workspace while workspace-write denies an outside write', async () => {
  const full = await createStore()
  const fullTarget = resolve(full.stateDir, 'full-access-write.txt')
  await full.store.upsertAccount({
    id: 'fake',
    label: 'Fake AGY',
    command: process.execPath,
    commandArgs: [fakeAgy],
    runArgs: [],
    env: { E2E_ACCOUNT_ID: 'full-write', E2E_WRITE_PATH: fullTarget },
  })
  const fullMode = { value: 'danger-full-access' }
  const fullManager = await managerFor(full.stateDir, full.store, fullMode, 'never', [full.stateDir]).init()
  try {
    const run = await fullManager.start({ task: 'full write', accountId: 'fake', cwd: full.stateDir, parentAgent: owner('full-write', full.stateDir), supervision: 'off' })
    const summary = await run.done
    assert.equal(summary.status, 'completed')
    assert.equal(await readFile(fullTarget, 'utf8'), 'fake AGY authorized write\n')
    const final = JSON.parse(await readFile(resolve(summary.logDir, 'final.json'), 'utf8'))
    assert.equal(final.permission.dshSandboxMode, 'danger-full-access')
    const dashboardRun = fullManager.publicState().recentRuns.find(item => item.id === summary.id)
    assert.equal(dashboardRun.permission.dshSandboxMode, 'danger-full-access')
  } finally {
    await fullManager.dispose()
    await rm(full.stateDir, { recursive: true, force: true })
  }

  const confined = await createStore()
  const outsideTarget = resolve(confined.stateDir, '..', `agy-outside-${Date.now()}.txt`)
  await confined.store.upsertAccount({
    id: 'fake',
    label: 'Fake AGY',
    command: process.execPath,
    commandArgs: [fakeAgy],
    runArgs: [],
    env: { E2E_ACCOUNT_ID: 'workspace-write', E2E_WRITE_PATH: outsideTarget },
  })
  const confinedMode = { value: 'workspace-write' }
  const confinedManager = await managerFor(confined.stateDir, confined.store, confinedMode, 'ask', [confined.stateDir]).init()
  try {
    const run = await confinedManager.start({ task: 'confined write', accountId: 'fake', cwd: confined.stateDir, parentAgent: owner('workspace-write', confined.stateDir), supervision: 'off' })
    const summary = await run.done
    assert.equal(summary.status, 'failed')
    assert.match(summary.error, /sandbox denied write outside authorized workspace/)
    assert.equal(await readFile(outsideTarget, 'utf8').then(() => true, () => false), false)
  } finally {
    await confinedManager.dispose()
    await rm(confined.stateDir, { recursive: true, force: true })
    await rm(outsideTarget, { force: true }).catch(() => {})
  }
})
