#!/usr/bin/env node

import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const fakeAgy = resolve(root, 'fake-agy.mjs')
const base = (process.env.DSH_E2E_BASE_URL || 'http://127.0.0.1:3080/agy').replace(/\/$/, '')
const temp = await mkdtemp(resolve(tmpdir(), 'dsh-agy-e2e-'))
const created = []
const proxyProfiles = []
let artifactPath
const tcpServer = net.createServer(socket => socket.end())
await new Promise(resolveListen => tcpServer.listen(0, '127.0.0.1', resolveListen))
const proxyPort = tcpServer.address().port
const original = await request('/api/state')

function assert(condition, message) {
  if (!condition) throw new Error(`E2E assertion failed: ${message}`)
}

async function request(path, options = {}) {
  const response = await fetch(`${base}${path}`, {
    ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) },
    body: options.body && typeof options.body !== 'string' ? JSON.stringify(options.body) : options.body,
  })
  const text = await response.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  if (!response.ok) throw new Error(`${options.method || 'GET'} ${path} -> ${response.status}: ${text}`)
  return data
}

async function waitFor(label, read, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (predicate(last)) return last
    await new Promise(resolveWait => setTimeout(resolveWait, 150))
  }
  throw new Error(`timeout waiting for ${label}: ${JSON.stringify(last)}`)
}

async function createAccount(id, envFile) {
  const account = await request('/api/accounts', {
    method: 'POST',
    body: {
      id,
      label: `E2E ${id}`,
      command: process.execPath,
      commandArgs: [fakeAgy],
      loginMethod: 'google-oauth',
      env: { E2E_ACCOUNT_ID: id, E2E_ENV_FILE: envFile },
      enabled: true,
    },
  })
  created.push(id)
  return account.account
}

async function createProxyProfile() {
  const created = await request('/api/proxies', {
    method: 'POST',
    body: { label: 'E2E proxy pool node', protocol: 'socks5', host: '127.0.0.1', port: String(proxyPort), username: 'e2e-user', password: 'e2e-password', enabled: true },
  })
  proxyProfiles.push(created.proxy.id)
  const checked = await request(`/api/proxies/${encodeURIComponent(created.proxy.id)}/check`, { method: 'POST' })
  assert(checked.profile.health.status === 'reachable', 'proxy pool TCP check succeeds')
  await request('/api/settings', { method: 'PUT', body: { defaultProxyProfileId: created.proxy.id } })
  return created.proxy.id
}

async function runLogin(accountId, callbackMode) {
  const started = await request(`/api/accounts/${encodeURIComponent(accountId)}/login`, { method: 'POST' })
  const loginId = started.login.id
  const ready = await waitFor('automatic OAuth selection', async () => request(`/api/logins/${loginId}`), value => value.login.output.includes('METHOD_SELECTED') && value.login.authorizationUrls.length > 0)
  assert(ready.login.authorizationUrls[0].includes('apps.googleusercontent.com'), 'wrapped OAuth URL is reconstructed completely')
  assert(!ready.login.authorizationUrls[0].includes('%20'), 'wrapped OAuth URL contains no encoded whitespace')
  assert(ready.login.authStage === 'authorization' || ready.login.authStage === 'finishing', 'login stage reaches authorization')
  if (callbackMode === 'get') {
    const callbackUrl = new URL(`${base}/auth/callback`)
    callbackUrl.searchParams.set('login_id', loginId)
    callbackUrl.searchParams.set('code', 'E2E-CODE-GET')
    await request(`/auth/callback${callbackUrl.search}`, { method: 'GET' })
  } else {
    await request(`/api/logins/${loginId}/callback`, { method: 'POST', body: { value: 'https://auth.example.test/callback?code=E2E-CODE-POST&state=e2e' } })
  }
  const completed = await waitFor('login completion', async () => request(`/api/logins/${loginId}`), value => value.login.status === 'completed')
  assert(completed.login.codeSubmitted === true, 'login records code submission')
  assert(completed.login.trustSubmitted === true, 'login auto-confirms the official workspace trust prompt')
  return completed.login
}

try {
  const firstId = `e2e-first-${Date.now()}`
  const secondId = `e2e-second-${Date.now()}`
  const firstEnv = resolve(temp, 'first-env.jsonl')
  const secondEnv = resolve(temp, 'second-env.jsonl')
  await createAccount(firstId, firstEnv)
  await createAccount(secondId, secondEnv)
  const proxyProfileId = await createProxyProfile()
  await request(`/api/accounts/${encodeURIComponent(firstId)}`, { method: 'PUT', body: { id: firstId, label: `E2E ${firstId}`, proxyMode: 'pool', proxyProfileId } })
  await request(`/api/accounts/${encodeURIComponent(secondId)}`, { method: 'PUT', body: { id: secondId, label: `E2E ${secondId}`, proxyMode: 'pool', proxyProfileId } })
  await request('/api/settings', { method: 'PUT', body: { ...original.settings, rotationMode: 'round-robin', defaultAccountId: firstId } })
  for (const account of original.accounts) {
    await request(`/api/accounts/${encodeURIComponent(account.id)}`, { method: 'PUT', body: { id: account.id, label: account.label, enabled: false } })
  }
  const firstLogin = await runLogin(firstId, 'post')
  const secondLogin = await runLogin(secondId, 'get')
  assert(firstLogin.status === 'completed' && secondLogin.status === 'completed', 'both accounts complete in-page login')
  const firstRun = await request('/api/runs', { method: 'POST', body: { task: 'first rotation run', sandbox: true } })
  const secondRun = await request('/api/runs', { method: 'POST', body: { task: 'second rotation run', sandbox: true } })
  const firstDone = await waitFor('first run', async () => request(`/api/runs/${firstRun.run.id}`), value => ['completed', 'failed'].includes(value.run.status))
  const secondDone = await waitFor('second run', async () => request(`/api/runs/${secondRun.run.id}`), value => ['completed', 'failed'].includes(value.run.status))
  assert(firstDone.run.status === 'completed' && secondDone.run.status === 'completed', 'fake AGY runs complete')
  assert(firstDone.run.accountId !== secondDone.run.accountId, 'round-robin selects distinct accounts')
  for (const done of [firstDone, secondDone]) {
    assert(done.run.metrics.calls.model === 2, 'run summary exposes model-call count')
    assert(done.run.metrics.usage.inputTokens === 1800, 'run summary exposes AGY input tokens')
    assert(done.run.metrics.usage.outputTokens === 300, 'run summary exposes AGY output tokens')
    assert(done.run.metrics.usage.thinkingTokens === 70, 'run summary exposes thinking tokens')
    assert(done.run.metrics.usage.cacheReadTokens === 5000, 'run summary exposes cache-read tokens separately')
    assert(done.run.metrics.throughput.outputTps === 60, 'run summary derives output TPS from AGY response durations')
    assert(done.run.metrics.reconciliation.status === 'matched', 'step usage reconciles with final usage')
    const telemetry = await readFile(resolve(done.run.logDir, 'telemetry.ndjson'), 'utf8')
    assert(telemetry.trim().split(/\r?\n/).length >= 5, 'telemetry ingress observations are persisted')
    assert(!telemetry.includes('rotation run'), 'telemetry log does not duplicate task text')
    const logs = await request(`/api/runs/${encodeURIComponent(done.run.id)}/logs?limit=200`)
    const metricsEvents = logs.events.filter(event => event.kind === 'metrics')
    assert(metricsEvents.length >= 1, 'RunLedger retains live metrics observations')
    assert(metricsEvents.at(-1).metrics.usage.outputTokens === 300, 'latest ledger metrics event keeps final live step usage')
    assert(logs.events.every((event, index) => index === 0 || event.seq > logs.events[index - 1].seq), 'normalized ledger event cursor is monotonic')
  }
  const usage = await request(`/api/usage?hours=24&accountId=${encodeURIComponent(firstDone.run.accountId)}`)
  assert(usage.runs.total === 1, 'usage endpoint filters by account')
  assert(usage.usage.outputTokens === 300 && usage.throughput.outputTps === 60, 'usage endpoint aggregates persisted run metrics')
  const firstEnvText = await readFile(firstEnv, 'utf8')
  const secondEnvText = await readFile(secondEnv, 'utf8')
  for (const text of [firstEnvText, secondEnvText]) {
    assert(text.includes(`127.0.0.1:${proxyPort}`), 'proxy pool node reaches child process')
    assert(text.includes('"HTTP_PROXY"'), 'uppercase proxy variable reaches child process')
    assert(text.includes('"http_proxy"'), 'lowercase proxy variable reaches child process')
  }
  artifactPath = resolve(process.cwd(), '.tmp', `e2e-artifact-${Date.now()}.md`)
  await mkdir(dirname(artifactPath), { recursive: true })
  await writeFile(artifactPath, 'old artifact\n')
  const artifactRun = await request('/api/runs', { method: 'POST', body: { task: 'structured artifact run', outputPath: artifactPath, sandbox: true } })
  const artifactDone = await waitFor('structured artifact run', async () => request(`/api/runs/${artifactRun.run.id}`), value => ['completed', 'failed'].includes(value.run.status))
  assert(artifactDone.run.status === 'completed', 'structured artifact run completes')
  assert(artifactDone.run.outputPath === artifactPath, 'run records authorized output path')
  assert((await readFile(artifactPath, 'utf8')).includes('structured artifact'), 'host atomically materializes structured artifact')
  await unlink(artifactPath).catch(() => {})
  console.log(JSON.stringify({
    ok: true,
    login: { post: firstLogin.status, get: secondLogin.status },
    rotation: [firstDone.run.accountId, secondDone.run.accountId],
    proxy: 'proxy-pool-node',
  }, null, 2))
} finally {
  if (artifactPath) await unlink(artifactPath).catch(() => {})
  for (const id of created) await request(`/api/accounts/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {})
  for (const account of original.accounts) await request(`/api/accounts/${encodeURIComponent(account.id)}`, { method: 'PUT', body: { id: account.id, label: account.label, enabled: account.enabled } }).catch(() => {})
  await request('/api/settings', { method: 'PUT', body: original.settings }).catch(() => {})
  for (const id of proxyProfiles) await request(`/api/proxies/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {})
  const remaining = await request('/api/state').catch(() => ({ accounts: [] }))
  for (const id of created) assert(!remaining.accounts.some(account => account.id === id), `temporary account ${id} was cleaned up`)
  tcpServer.close()
  await rm(temp, { recursive: true, force: true })
}
