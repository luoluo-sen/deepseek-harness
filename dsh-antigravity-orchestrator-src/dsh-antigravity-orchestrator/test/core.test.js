import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { mountWeb } from '../lib/http.js'
import { StateStore } from '../lib/state.js'
import { accountEnvironment, assertAllowedCwd, parseDurationMs, redactProxy, sanitizeForModel } from '../lib/utils.js'
import { createZipArchive } from '../lib/zip.js'

test('account environment isolates home and configures standard proxies', () => {
  const profile = resolve('test-profile-a')
  const env = accountEnvironment({
    homeDir: profile,
    proxy: 'http://user:pass@127.0.0.1:8080',
    env: { CUSTOM: 'ok' },
  })
  assert.equal(env.HOME, profile)
  assert.equal(env.XDG_CONFIG_HOME, resolve(profile, '.config'))
  assert.equal(env.HTTPS_PROXY, 'http://user:pass@127.0.0.1:8080')
  assert.equal(env.https_proxy, env.HTTPS_PROXY)
  assert.equal(env.CUSTOM, 'ok')
  assert.match(redactProxy(env.HTTPS_PROXY), /\*\*\*/)
})

test('workspace authorization accepts descendants and rejects escapes', () => {
  const project = resolve('test-work', 'project')
  const shared = resolve('test-work', 'shared')
  const config = { allowArbitraryCwd: false, allowedRoots: [shared] }
  assert.equal(assertAllowedCwd(resolve(project, 'src'), project, config), resolve(project, 'src'))
  assert.equal(assertAllowedCwd(resolve(shared, 'x'), project, config), resolve(shared, 'x'))
  assert.throws(() => assertAllowedCwd(dirname(resolve('test-work')), project, config), /outside/)
})

test('duration and model sanitization are bounded and redact secrets', () => {
  assert.equal(parseDurationMs('15m'), 900000)
  assert.deepEqual(sanitizeForModel({ token: 'secret', parameters: { path: '/x' }, output: 'hello' }), {
    token: '[redacted]',
    parameters: '[hidden; set include_tool_payloads=true to inspect]',
    output: '[hidden; set include_tool_payloads=true to inspect]',
  })
})

test('state persists accounts, round robin, and conversations atomically', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'agy-state-'))
  try {
    const store = await new StateStore(dir).init()
    await store.upsertAccount({ id: 'second', label: 'Second', command: 'agy', commandArgs: [], loginArgs: ['models'], runArgs: [], env: {} })
    await store.updateSettings({ rotationMode: 'round-robin', defaultAccountId: 'default' })
    assert.equal((await store.selectAccount()).id, 'default')
    assert.equal((await store.selectAccount()).id, 'second')
    await store.rememberConversation('conv-1', { accountId: 'second', model: 'model-a' })
    const reloaded = await new StateStore(dir).init()
    assert.equal(reloaded.snapshot().conversations['conv-1'].accountId, 'second')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('state migrates every supported version explicitly and refuses future versions without touching them', async () => {
  for (const version of [1, 2, 3, 4, 5, 6]) {
    const dir = await mkdtemp(resolve(tmpdir(), `agy-state-v${version}-`))
    try {
      await writeFile(resolve(dir, 'state.json'), `${JSON.stringify({
        version,
        settings: { defaultModel: `model-v${version}` },
        accounts: [],
        recentRuns: [{ id: `run-v${version}`, status: 'completed' }],
      })}\n`)
      const store = await new StateStore(dir).init()
      const state = store.snapshot()
      assert.equal(state.version, 7)
      assert.equal(state.settings.defaultModel, `model-v${version}`)
      assert.equal(state.settings.parentlessPermissionMode, 'workspace-write')
      assert.equal(Object.hasOwn(state.settings, 'defaultSandbox'), false)
      assert.equal(state.recentRuns[0].eventSeq, 0)
      assert.deepEqual(state.recentRuns[0].artifacts, [])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  const dir = await mkdtemp(resolve(tmpdir(), 'agy-state-future-'))
  try {
    const path = resolve(dir, 'state.json')
    await writeFile(path, '{"version":999,"sentinel":"keep"}\n')
    await assert.rejects(new StateStore(dir).init(), /unsupported Antigravity state version 999/)
    assert.equal(JSON.parse(await readFile(path, 'utf8')).sentinel, 'keep')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('state migration translates legacy defaultSandbox and marks old run permissions unknown', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'agy-state-permission-migration-'))
  try {
    await writeFile(resolve(dir, 'state.json'), `${JSON.stringify({
      version: 6,
      settings: { defaultSandbox: false },
      accounts: [],
      recentRuns: [{ id: 'legacy-run', status: 'completed', defaultSandbox: false }],
    })}\n`)
    const store = await new StateStore(dir).init()
    const state = store.snapshot()
    assert.equal(state.settings.parentlessPermissionMode, 'danger-full-access')
    assert.equal(Object.hasOwn(state.settings, 'defaultSandbox'), false)
    assert.deepEqual(state.recentRuns[0].permission, { source: 'legacy-unknown' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('public state is lossless JSON and does not expose the routing cursor', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'agy-public-state-'))
  try {
    const store = await new StateStore(dir).init()
    const publicState = store.publicSnapshot()
    assert.equal(Object.hasOwn(publicState.settings, 'rotationCursor'), false)
    assert.equal(publicState.accounts[0].lastUsedAt, null)
    assert.doesNotThrow(() => JSON.stringify(publicState))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('account profiles cannot bypass owned AGY flags or configure a custom model endpoint', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'agy-state-policy-'))
  try {
    const store = await new StateStore(dir).init()
    await assert.rejects(
      store.upsertAccount({ id: 'unsafe', label: 'Unsafe', runArgs: ['--dangerously-skip-permissions'] }),
      /explicit per-run safety gate/,
    )
    await assert.rejects(
      store.upsertAccount({ id: 'endpoint', label: 'Endpoint', env: { GOOGLE_GEMINI_BASE_URL: 'https://example.invalid' } }),
      /does not configure custom model endpoints/,
    )
    const safe = await store.upsertAccount({ id: 'safe', label: 'Safe', runArgs: ['--add-dir', '/work/shared'] })
    assert.deepEqual(safe.runArgs, ['--add-dir', '/work/shared'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('runtime refuses an inherited custom Gemini endpoint', () => {
  const previous = process.env.GOOGLE_GEMINI_BASE_URL
  process.env.GOOGLE_GEMINI_BASE_URL = 'https://example.invalid'
  try {
    assert.throws(
      () => accountEnvironment({ env: {} }),
      /official CLI endpoint configuration/,
    )
  } finally {
    if (previous === undefined) delete process.env.GOOGLE_GEMINI_BASE_URL
    else process.env.GOOGLE_GEMINI_BASE_URL = previous
  }
})

test('ZIP exporter produces a readable archive signature and filenames', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'agy-zip-'))
  try {
    const source = resolve(dir, 'a.txt')
    const archive = resolve(dir, 'logs.zip')
    await writeFile(source, 'hello')
    await createZipArchive([{ path: source, name: 'nested/a.txt' }], archive)
    const data = await readFile(archive)
    assert.equal(data.readUInt32LE(0), 0x04034b50)
    assert.match(data.toString('binary'), /nested\/a\.txt/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

import { RunManager } from '../lib/runner.js'
import { RunLedger, replayRunLedger } from '../lib/run-ledger.js'

test('AGY run uses documented stream-input flags and keeps the prompt off argv', () => {
  const manager = new RunManager({}, { snapshot: () => ({ recentRuns: [] }) }, {})
  const account = { commandArgs: ['--wrapper'], runArgs: ['--custom-safe-flag'] }
  const argv = manager.buildRunArgv('/usr/bin/agy', account, {
    conversationId: 'conv-1',
    model: 'model-slug',
    effort: 'high',
    agent: 'reviewer',
    printTimeout: '15m',
    permission: { agySandbox: true, agySkipPermissions: false },
  })
  assert.deepEqual(argv.slice(0, 6), ['/usr/bin/agy', '--wrapper', '--input-format', 'stream-json', '--output-format', 'stream-json'])
  assert.ok(!argv.includes('review project'))
  assert.equal(
    manager.buildRunInput('review project'),
    '{"event":"user","message":{"content":"review project"}}\n',
  )
  assert.ok(argv.includes('stream-json'))
  assert.ok(argv.includes('--conversation'))
  assert.ok(argv.includes('--sandbox'))
  assert.ok(!argv.includes('--dangerously-skip-permissions'))
  assert.ok(!argv.includes('--mode'))
})

test('RunLedger owns monotonic state, replay, waits, and first-wins terminal settlement', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'agy-ledger-'))
  const path = resolve(dir, 'run-ledger.ndjson')
  try {
    const ledger = new RunLedger({ runId: 'run-1', path, maxEvents: 10 })
    assert.equal(ledger.record({ kind: 'lifecycle', status: 'starting' }).seq, 1)
    assert.equal(ledger.transition('running', { source: 'spawn' }).event.seq, 2)
    const waiting = ledger.wait({ sinceEvent: 2, timeoutMs: 1_000 })
    assert.equal(ledger.record({ kind: 'agy', event: { event: 'step_update' } }, {
      stepCount: 1,
      toolStepCount: 1,
      lastToolName: 'view_file',
    }).seq, 3)
    assert.deepEqual(await waiting, { reason: 'event', eventSeq: 3 })
    const winner = ledger.transition('completed', {
      source: 'agy-result',
      stateDelta: { responsePreview: 'done', partialOutputAvailable: true },
    })
    const loser = ledger.transition('failed', { source: 'process-close' })
    assert.equal(winner.changed, true)
    assert.equal(loser.changed, false)
    assert.equal(ledger.snapshot().status, 'completed')
    assert.equal(ledger.snapshot().terminalSource, 'agy-result')
    assert.equal(ledger.snapshot().eventSeq, 5)
    await ledger.flush()
    assert.deepEqual(ledger.resourceCounts(), { waiters: 0, listeners: 0, pendingWrites: 0 })

    const replayed = await replayRunLedger(path)
    assert.equal(replayed.runId, 'run-1')
    assert.equal(replayed.state.status, 'completed')
    assert.equal(replayed.state.eventSeq, 5)
    assert.equal(replayed.state.toolStepCount, 1)
    assert.equal(replayed.events.at(-1).type, 'terminal-transition-ignored')
    await ledger.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('parent supervision messages use official provenance and terminal delivery is automatic', async () => {
  const manager = new RunManager({}, { snapshot: () => ({ recentRuns: [] }), getSettings: () => ({ minProgressIntervalMs: 1, minProgressToolSteps: 1 }) }, { maxConsecutiveWakes: 3 })
  const calls = []
  const parentAgent = {
    status: 'idle',
    inbox: { remove() {} },
    inject(message) { calls.push({ method: 'inject', message }) },
    steer(message) { calls.push({ method: 'steer', message }) },
    followup(message) { calls.push({ method: 'followup', message }) },
  }
  const run = { id: 'notify-run', parentAgent, supervision: 'milestones', status: 'completed', startedAt: new Date().toISOString(), toolStepCount: 1, eventSeq: 1 }
  await manager.notify(run, 'terminal result', 'terminal')
  assert.deepEqual(calls.map(call => call.method), ['followup'])
  for (const { message } of calls) {
    assert.match(message.id, /^[0-9a-f-]{36}$/i)
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'plugin')
    assert.equal(message.source.plugin, 'dsh-antigravity-orchestrator')
    assert.equal(message.source.form, 'notice')
    assert.equal(message.content[0].type, 'text')
    assert.ok(Object.isFrozen(message))
    assert.ok(Object.isFrozen(message.content))
  }
})

test('dashboard serves local assets and protects API calls with the configured token', async () => {
  let route
  let removeRoute
  const ctx = {
    webServer: {
      register(value) {
        route = value
        return () => { route = undefined }
      },
    },
    effect(factory) {
      removeRoute = factory()
      return removeRoute
    },
  }
  const manager = {
    publicState: () => ({ accounts: [], settings: {}, runtime: { activeRuns: 0 } }),
    listRuns: () => [],
    listLogins: () => [],
  }
  const store = { updateSettings: async value => value }
  mountWeb(ctx, manager, store, {
    routePrefix: '/agy',
    adminToken: 'unit-test-token',
    rejectUnauthenticatedRemote: true,
  }, resolve(process.cwd(), 'ui'))

  const server = createServer((req, res) => route.handler(req, res))
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
  const address = server.address()
  const origin = `http://127.0.0.1:${address.port}`
  try {
    const page = await fetch(`${origin}/agy`)
    assert.equal(page.status, 200)
    assert.match(await page.text(), /Antigravity Orchestrator/)

    const rejected = await fetch(`${origin}/agy/api/state`)
    assert.equal(rejected.status, 401)

    const accepted = await fetch(`${origin}/agy/api/state`, {
      headers: { 'x-agy-admin-token': 'unit-test-token' },
    })
    assert.equal(accepted.status, 200)
    assert.deepEqual(await accepted.json(), manager.publicState())
  } finally {
    removeRoute?.()
    await new Promise(resolveClose => server.close(resolveClose))
  }
})
