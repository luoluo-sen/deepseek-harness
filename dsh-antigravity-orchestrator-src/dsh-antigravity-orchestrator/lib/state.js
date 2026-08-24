import { promises as fs } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { normalizeQuota, nowIso, publicAccount, publicProxyProfile, slug, withoutUndefined } from './utils.js'

const STATE_VERSION = 7

export class UnsupportedStateVersionError extends Error {
  constructor(version) {
    super(`unsupported Antigravity state version ${String(version)}; refusing to downgrade or overwrite newer state`)
    this.name = 'UnsupportedStateVersionError'
    this.version = version
  }
}
const OWNED_RUN_FLAGS = new Set([
  '-p', '--print', '--prompt', '--input-format', '--output-format',
  '-c', '--continue', '--conversation', '--model', '--effort', '--agent',
  '--print-timeout', '--sandbox', '--dangerously-skip-permissions',
])
const SENSITIVE_ARG_PATTERN = /(?:auth|cookie|password|passwd|secret|token|api[-_]?key|credential)/i
const FORBIDDEN_ENV = new Set(['GOOGLE_GEMINI_BASE_URL'])

function initialState(seed = {}) {
  const now = nowIso()
  const defaultAccount = {
    id: 'default',
    label: 'Default Google account',
    enabled: true,
    command: 'agy',
    commandArgs: [],
    // Bare `agy` is the documented interactive authentication entrypoint.
    // Profiles may override this with another official CLI command.
    loginArgs: [],
    loginMethod: seed.loginMethod || 'google-oauth',
    runArgs: [],
    homeDir: '',
    proxy: '',
    proxyMode: 'inherit',
    env: {},
    defaultModel: '',
    defaultEffort: '',
    defaultAgent: '',
    models: [],
    agents: [],
    quota: null,
    health: { status: 'unknown', checkedAt: null, message: 'Not probed yet' },
    createdAt: now,
    updatedAt: now,
  }
  return {
    version: STATE_VERSION,
    settings: {
      rotationMode: seed.defaultRotationMode || 'round-robin',
      defaultAccountId: 'default',
      defaultModel: seed.defaultModel || '',
      defaultEffort: seed.defaultEffort || 'high',
      defaultAgent: seed.defaultAgent || '',
      parentlessPermissionMode: seed.parentlessPermissionMode
        ?? (seed.defaultSandbox === false ? 'danger-full-access' : 'workspace-write'),
      defaultSupervision: seed.defaultSupervision || 'milestones',
      defaultWakeParent: seed.defaultWakeParent === true,
      notifyEveryToolSteps: Number.isSafeInteger(seed.notifyEveryToolSteps) ? seed.notifyEveryToolSteps : 5,
      minProgressIntervalMs: Number.isSafeInteger(seed.minProgressIntervalMs) ? seed.minProgressIntervalMs : 60_000,
      minProgressToolSteps: Number.isSafeInteger(seed.minProgressToolSteps) ? seed.minProgressToolSteps : 10,
      printTimeout: seed.printTimeout || '30m',
      taskPreamble: seed.taskPreamble || '',
      taskSuffix: seed.taskSuffix || '',
      persistPrompts: seed.persistPrompts !== false,
      rotationCursor: 0,
      defaultProxyProfileId: seed.defaultProxyProfileId || '',
      updatedAt: now,
    },
    accounts: [defaultAccount],
    proxyProfiles: [],
    conversations: {},
    recentRuns: [],
  }
}

function migrate(raw, seed) {
  if (!raw || typeof raw !== 'object') return initialState(seed)
  let version = raw.version ?? 1
  if (!Number.isSafeInteger(version) || version < 1 || version > STATE_VERSION) {
    throw new UnsupportedStateVersionError(version)
  }
  let migrated = structuredClone(raw)
  while (version < STATE_VERSION) {
    const migrateVersion = STATE_MIGRATIONS.get(version)
    if (!migrateVersion) throw new UnsupportedStateVersionError(version)
    migrated = migrateVersion(migrated)
    version = migrated.version
  }
  const base = initialState(seed)
  const migratedSettings = { ...(migrated.settings ?? {}) }
  if (!migratedSettings.parentlessPermissionMode) {
    migratedSettings.parentlessPermissionMode = migratedSettings.defaultSandbox === false
      ? 'danger-full-access'
      : base.settings.parentlessPermissionMode
  }
  delete migratedSettings.defaultSandbox
  return withoutUndefined({
    ...base,
    ...migrated,
    settings: { ...base.settings, ...migratedSettings },
    accounts: normalizeAccounts(migrated.accounts, base.accounts, seed),
    proxyProfiles: normalizeProxyProfiles(migrated.proxyProfiles),
    conversations: migrated.conversations && typeof migrated.conversations === 'object' ? migrated.conversations : {},
    recentRuns: Array.isArray(migrated.recentRuns) ? migrated.recentRuns.map(normalizeRunSummary) : [],
    version: STATE_VERSION,
  })
}

const STATE_MIGRATIONS = new Map([
  [1, migrateVersion1To2],
  [2, migrateVersion2To3],
  [3, migrateVersion3To4],
  [4, migrateVersion4To5],
  [5, migrateVersion5To6],
  [6, migrateVersion6To7],
])

function migrateVersion1To2(state) {
  return {
    ...state,
    version: 2,
    conversations: state.conversations && typeof state.conversations === 'object' ? state.conversations : {},
    recentRuns: Array.isArray(state.recentRuns) ? state.recentRuns : [],
  }
}

function migrateVersion2To3(state) {
  return {
    ...state,
    version: 3,
    proxyProfiles: Array.isArray(state.proxyProfiles) ? state.proxyProfiles : [],
    settings: {
      ...(state.settings ?? {}),
      defaultProxyProfileId: state.settings?.defaultProxyProfileId || '',
    },
  }
}

function migrateVersion3To4(state) {
  return {
    ...state,
    version: 4,
    accounts: Array.isArray(state.accounts)
      ? state.accounts.map(account => ({ loginMethod: 'google-oauth', quota: null, ...account }))
      : state.accounts,
  }
}

function migrateVersion4To5(state) {
  return {
    ...state,
    version: 5,
    recentRuns: Array.isArray(state.recentRuns)
      ? state.recentRuns.map(summary => ({ ...summary, metrics: summary.metrics ?? null }))
      : [],
  }
}

function migrateVersion5To6(state) {
  return {
    ...state,
    version: 6,
    settings: {
      ...(state.settings ?? {}),
      minProgressIntervalMs: state.settings?.minProgressIntervalMs ?? 60_000,
      minProgressToolSteps: state.settings?.minProgressToolSteps ?? 10,
    },
    recentRuns: Array.isArray(state.recentRuns) ? state.recentRuns.map(normalizeRunSummary) : [],
  }
}

function migrateVersion6To7(state) {
  const settings = { ...(state.settings ?? {}) }
  settings.parentlessPermissionMode = settings.parentlessPermissionMode
    ?? (settings.defaultSandbox === false ? 'danger-full-access' : 'workspace-write')
  delete settings.defaultSandbox
  return {
    ...state,
    version: 7,
    settings,
  }
}

function normalizeRunSummary(summary) {
  if (!summary || typeof summary !== 'object') return summary
  return withoutUndefined({
    ...summary,
    eventSeq: Number.isSafeInteger(summary.eventSeq) && summary.eventSeq >= 0 ? summary.eventSeq : 0,
    ownerSessionId: typeof summary.ownerSessionId === 'string' && summary.ownerSessionId ? summary.ownerSessionId : undefined,
    jobId: typeof summary.jobId === 'string' && summary.jobId ? summary.jobId : undefined,
    artifacts: Array.isArray(summary.artifacts) ? summary.artifacts.map(String) : [],
    permission: normalizePermissionSummary(summary.permission),
    partialOutputAvailable: Boolean(summary.partialOutputAvailable || summary.responsePreview),
    terminalObservedByParent: Boolean(summary.terminalObservedByParent),
  })
}

function normalizePermissionSummary(permission) {
  if (!permission || typeof permission !== 'object' || Array.isArray(permission)) {
    return { source: 'legacy-unknown' }
  }
  const source = ['dsh-parent-snapshot', 'parentless-config', 'legacy-unknown'].includes(permission.source)
    ? permission.source
    : 'legacy-unknown'
  return withoutUndefined({
    source,
    dshSandboxMode: ['read-only', 'workspace-write', 'danger-full-access'].includes(permission.dshSandboxMode)
      ? permission.dshSandboxMode
      : undefined,
    dshApprovalPolicy: ['ask', 'never'].includes(permission.dshApprovalPolicy)
      ? permission.dshApprovalPolicy
      : undefined,
    workspaceRoot: typeof permission.workspaceRoot === 'string' ? permission.workspaceRoot : undefined,
    sessionId: typeof permission.sessionId === 'string' ? permission.sessionId : undefined,
    agySandbox: typeof permission.agySandbox === 'boolean' ? permission.agySandbox : undefined,
    agySkipPermissions: typeof permission.agySkipPermissions === 'boolean' ? permission.agySkipPermissions : undefined,
    expectedAgyPermissionMode: typeof permission.expectedAgyPermissionMode === 'string' ? permission.expectedAgyPermissionMode : undefined,
    agyPermissionMode: typeof permission.agyPermissionMode === 'string' ? permission.agyPermissionMode : undefined,
    capturedAt: typeof permission.capturedAt === 'string' ? permission.capturedAt : undefined,
  })
}

function normalizeAccounts(value, fallback, seed) {
  if (!Array.isArray(value) || value.length === 0) return fallback
  return value.map(account => ({
    ...fallback[0],
    ...account,
    loginMethod: ['google-oauth', 'google-cloud-project'].includes(account.loginMethod)
      ? account.loginMethod
      : (seed.loginMethod || 'google-oauth'),
    proxyMode: ['inherit', 'pool', 'direct', 'disabled'].includes(account.proxyMode)
      ? account.proxyMode
      : (account.proxy ? 'direct' : 'inherit'),
    proxyProfileId: typeof account.proxyProfileId === 'string' ? account.proxyProfileId : '',
    quota: normalizeQuota(account.quota),
  }))
}

function normalizeProxyProfiles(value) {
  if (!Array.isArray(value)) return []
  return value.filter(item => item && typeof item === 'object').map(item => ({
    id: String(item.id || '').trim(),
    label: String(item.label || item.id || 'Proxy').trim(),
    enabled: item.enabled !== false,
    protocol: ['http', 'https', 'socks5', 'socks5h'].includes(item.protocol) ? item.protocol : 'socks5',
    host: String(item.host || '').trim(),
    port: String(item.port || '').trim(),
    username: String(item.username || ''),
    password: String(item.password || ''),
    health: item.health || { status: 'unknown', message: 'Not checked yet' },
    createdAt: item.createdAt || nowIso(),
    updatedAt: item.updatedAt || nowIso(),
  })).filter(item => item.id && item.host && item.port)
}

export class StateStore {
  constructor(stateDir, seed = {}) {
    this.stateDir = resolve(stateDir)
    this.path = resolve(this.stateDir, 'state.json')
    this.runsDir = resolve(this.stateDir, 'runs')
    this.seed = seed
    this.state = initialState(seed)
    this.writeTail = Promise.resolve()
  }

  async init() {
    await fs.mkdir(this.stateDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(this.runsDir, { recursive: true, mode: 0o700 })
    try {
      const raw = JSON.parse(await fs.readFile(this.path, 'utf8'))
      this.state = migrate(raw, this.seed)
    } catch (error) {
      if (error instanceof UnsupportedStateVersionError) throw error
      if (error?.code !== 'ENOENT') {
        const corrupt = `${this.path}.corrupt-${Date.now()}`
        await fs.rename(this.path, corrupt).catch(() => {})
      }
      this.state = initialState(this.seed)
    }
    await this.save()
    return this
  }

  snapshot() {
    return structuredClone(this.state)
  }

  publicSnapshot(activeRunsByAccount = new Map(), defaultProxy = '') {
    const { rotationCursor: _rotationCursor, ...publicSettings } = this.state.settings
    return withoutUndefined({
      version: this.state.version,
      settings: publicSettings,
      accounts: this.state.accounts.map(account => publicAccount(account, activeRunsByAccount.get(account.id) ?? 0, defaultProxy, this.state.proxyProfiles, this.state.settings.defaultProxyProfileId)),
      proxyProfiles: this.state.proxyProfiles.map(profile => publicProxyProfile(profile, profile.id === this.state.settings.defaultProxyProfileId)),
      conversations: Object.values(this.state.conversations)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, 100),
      recentRuns: this.state.recentRuns.slice(0, 100),
    })
  }

  async save() {
    // A transient write error must reject that caller without permanently
    // poisoning every later state mutation in this hot-reloadable service.
    this.writeTail = this.writeTail.catch(() => {}).then(async () => {
      const temp = `${this.path}.tmp-${process.pid}-${Date.now()}`
      await fs.mkdir(dirname(this.path), { recursive: true, mode: 0o700 })
      await fs.writeFile(temp, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 })
      await fs.rename(temp, this.path)
    })
    return this.writeTail
  }

  getSettings() {
    return this.state.settings
  }

  async updateSettings(patch) {
    const allowed = [
      'rotationMode', 'defaultAccountId', 'defaultModel', 'defaultEffort', 'defaultAgent',
      'parentlessPermissionMode', 'defaultSupervision', 'defaultWakeParent', 'notifyEveryToolSteps', 'printTimeout',
      'minProgressIntervalMs', 'minProgressToolSteps',
      'taskPreamble', 'taskSuffix', 'persistPrompts',
      'defaultProxyProfileId',
    ]
    const next = { ...this.state.settings }
    if (Object.hasOwn(patch, 'defaultSandbox') && !Object.hasOwn(patch, 'parentlessPermissionMode')) {
      next.parentlessPermissionMode = patch.defaultSandbox === false ? 'danger-full-access' : 'workspace-write'
    }
    for (const key of allowed) {
      if (Object.hasOwn(patch, key)) next[key] = patch[key]
    }
    if (!['manual', 'round-robin', 'least-recently-used'].includes(next.rotationMode)) throw new Error('rotationMode must be manual, round-robin, or least-recently-used')
    if (!['', 'low', 'medium', 'high'].includes(next.defaultEffort)) throw new Error('defaultEffort must be low, medium, high, or blank')
    if (!['workspace-write', 'danger-full-access'].includes(next.parentlessPermissionMode)) {
      throw new Error('parentlessPermissionMode must be workspace-write or danger-full-access')
    }
    if (!['off', 'errors', 'milestones', 'verbose'].includes(next.defaultSupervision)) {
      throw new Error('defaultSupervision must be off, errors, milestones, or verbose')
    }
    if (!Number.isSafeInteger(next.notifyEveryToolSteps) || next.notifyEveryToolSteps < 1 || next.notifyEveryToolSteps > 100) {
      throw new Error('notifyEveryToolSteps must be an integer from 1 to 100')
    }
    if (!Number.isSafeInteger(next.minProgressIntervalMs) || next.minProgressIntervalMs < 1_000 || next.minProgressIntervalMs > 3_600_000) {
      throw new Error('minProgressIntervalMs must be an integer from 1000 to 3600000')
    }
    if (!Number.isSafeInteger(next.minProgressToolSteps) || next.minProgressToolSteps < 1 || next.minProgressToolSteps > 1_000) {
      throw new Error('minProgressToolSteps must be an integer from 1 to 1000')
    }
    const account = this.state.accounts.find(item => item.id === next.defaultAccountId && item.enabled !== false)
    if (!account) throw new Error('defaultAccountId must name an enabled account')
    if (next.defaultProxyProfileId) this.expectProxyProfile(next.defaultProxyProfileId)
    next.updatedAt = nowIso()
    this.state.settings = next
    await this.save()
    return next
  }

  listAccounts() {
    return this.state.accounts
  }

  getAccount(id) {
    return this.state.accounts.find(account => account.id === id)
  }

  expectAccount(id) {
    const account = this.getAccount(id)
    if (!account) throw new Error(`unknown Antigravity account: ${id}`)
    return account
  }

  async upsertAccount(input, id) {
    const now = nowIso()
    const accountId = id || slug(input.id || input.label, `account-${this.state.accounts.length + 1}`)
    const existingIndex = this.state.accounts.findIndex(account => account.id === accountId)
    const existing = existingIndex === -1 ? undefined : this.state.accounts[existingIndex]
    const next = {
      id: accountId,
      label: String(input.label ?? existing?.label ?? accountId).trim() || accountId,
      enabled: input.enabled ?? existing?.enabled ?? true,
      command: String(input.command ?? existing?.command ?? 'agy').trim() || 'agy',
      commandArgs: normalizeArgumentArray(input.commandArgs ?? existing?.commandArgs ?? [], 'commandArgs', true),
      loginArgs: normalizeArgumentArray(input.loginArgs ?? existing?.loginArgs ?? [], 'loginArgs', false),
      loginMethod: normalizeLoginMethod(input.loginMethod ?? existing?.loginMethod ?? 'google-oauth'),
      runArgs: normalizeArgumentArray(input.runArgs ?? existing?.runArgs ?? [], 'runArgs', true),
      homeDir: String(input.homeDir ?? existing?.homeDir ?? '').trim(),
      proxy: input.proxy === undefined ? (existing?.proxy ?? '') : normalizeProxyUrl(input.proxy),
      proxyMode: normalizeProxyMode(input.proxyMode ?? existing?.proxyMode ?? (existing?.proxy ? 'direct' : 'inherit')),
      proxyProfileId: normalizeProxyProfileId(input.proxyProfileId ?? existing?.proxyProfileId ?? ''),
      env: normalizeEnv(input.env === undefined ? (existing?.env ?? {}) : input.env),
      defaultModel: String(input.defaultModel ?? existing?.defaultModel ?? '').trim(),
      defaultEffort: String(input.defaultEffort ?? existing?.defaultEffort ?? '').trim(),
      defaultAgent: String(input.defaultAgent ?? existing?.defaultAgent ?? '').trim(),
      models: existing?.models ?? [],
      agents: existing?.agents ?? [],
      quota: existing?.quota ?? null,
      health: existing?.health ?? { status: 'unknown', checkedAt: null, message: 'Not probed yet' },
      lastUsedAt: existing?.lastUsedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    if (!['', 'low', 'medium', 'high'].includes(next.defaultEffort)) {
      throw new Error('account defaultEffort must be low, medium, high, or blank')
    }
    if (next.proxyMode === 'pool') this.expectProxyProfile(next.proxyProfileId)
    if (existingIndex === -1) this.state.accounts.push(next)
    else this.state.accounts[existingIndex] = next
    if (!this.state.settings.defaultAccountId) this.state.settings.defaultAccountId = next.id
    await this.save()
    return next
  }

  async deleteAccount(id) {
    if (this.state.accounts.length <= 1) throw new Error('at least one account must remain')
    const before = this.state.accounts.length
    this.state.accounts = this.state.accounts.filter(account => account.id !== id)
    if (this.state.accounts.length === before) throw new Error(`unknown account: ${id}`)
    if (this.state.settings.defaultAccountId === id) {
      this.state.settings.defaultAccountId = this.state.accounts.find(account => account.enabled !== false)?.id ?? this.state.accounts[0].id
    }
    await this.save()
  }

  listProxyProfiles() {
    return this.state.proxyProfiles
  }

  getProxyProfile(id) {
    return this.state.proxyProfiles.find(profile => profile.id === id)
  }

  expectProxyProfile(id) {
    const profile = this.getProxyProfile(id)
    if (!profile) throw new Error(`unknown proxy profile: ${id}`)
    return profile
  }

  async upsertProxyProfile(input, id) {
    const now = nowIso()
    const profileId = id || slug(input.id || input.label, `proxy-${this.state.proxyProfiles.length + 1}`)
    const existingIndex = this.state.proxyProfiles.findIndex(profile => profile.id === profileId)
    const existing = existingIndex === -1 ? undefined : this.state.proxyProfiles[existingIndex]
    const next = {
      id: profileId,
      label: String(input.label ?? existing?.label ?? profileId).trim() || profileId,
      enabled: input.enabled ?? existing?.enabled ?? true,
      protocol: normalizeProxyProtocol(input.protocol ?? existing?.protocol ?? 'socks5'),
      host: String(input.host ?? existing?.host ?? '').trim(),
      port: String(input.port ?? existing?.port ?? '').trim(),
      username: String(input.username ?? existing?.username ?? ''),
      password: input.password === undefined ? (existing?.password ?? '') : String(input.password ?? ''),
      health: existing?.health ?? { status: 'unknown', message: 'Not checked yet' },
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    validateProxyFields(next)
    if (existingIndex === -1) this.state.proxyProfiles.push(next)
    else this.state.proxyProfiles[existingIndex] = next
    await this.save()
    return next
  }

  async deleteProxyProfile(id) {
    this.expectProxyProfile(id)
    if (this.state.settings.defaultProxyProfileId === id) throw new Error('cannot delete the default proxy profile; choose another default first')
    if (this.state.accounts.some(account => account.proxyMode === 'pool' && account.proxyProfileId === id)) {
      throw new Error('cannot delete a proxy profile assigned to an account')
    }
    this.state.proxyProfiles = this.state.proxyProfiles.filter(profile => profile.id !== id)
    await this.save()
  }

  async setProxyProfileHealth(id, health) {
    const profile = this.expectProxyProfile(id)
    profile.health = { ...health, checkedAt: nowIso() }
    profile.updatedAt = nowIso()
    await this.save()
    return profile
  }

  async setAccountHealth(id, health, extra = {}) {
    const account = this.expectAccount(id)
    account.health = { ...health, checkedAt: nowIso() }
    if (extra.models) account.models = [...extra.models]
    if (extra.agents) account.agents = [...extra.agents]
    account.updatedAt = nowIso()
    await this.save()
  }

  async setAccountQuota(id, quota) {
    const account = this.expectAccount(id)
    account.quota = normalizeQuota(quota)
    account.updatedAt = nowIso()
    await this.save()
    return account.quota
  }

  async selectAccount(explicitId) {
    const account = this.previewAccount(explicitId)
    await this.commitAccountSelection(account.id, explicitId === undefined)
    return account
  }

  /** Resolve the account that would be selected without advancing routing or timestamps. */
  previewAccount(explicitId) {
    if (explicitId) {
      const account = this.expectAccount(explicitId)
      if (account.enabled === false) throw new Error(`Antigravity account is disabled: ${explicitId}`)
      return account
    }
    const enabled = this.state.accounts.filter(account => account.enabled !== false)
    if (!enabled.length) throw new Error('no enabled Antigravity accounts')
    let account
    if (this.state.settings.rotationMode === 'round-robin') {
      const healthy = enabled.filter(account => !['auth-required', 'error', 'quota-limited'].includes(account.health?.status))
      const candidates = healthy.length ? healthy : enabled
      const index = this.state.settings.rotationCursor % candidates.length
      account = candidates[index]
    } else if (this.state.settings.rotationMode === 'least-recently-used') {
      account = [...enabled].sort((left, right) => String(left.lastUsedAt || '').localeCompare(String(right.lastUsedAt || '')))[0]
    } else {
      account = enabled.find(item => item.id === this.state.settings.defaultAccountId) ?? enabled[0]
    }
    return account
  }

  async commitAccountSelection(id, advanceRotation = false) {
    const account = this.expectAccount(id)
    if (advanceRotation && this.state.settings.rotationMode === 'round-robin') {
      const enabled = this.state.accounts.filter(item => item.enabled !== false)
      const healthy = enabled.filter(item => !['auth-required', 'error', 'quota-limited'].includes(item.health?.status))
      const candidates = healthy.length ? healthy : enabled
      const index = candidates.findIndex(item => item.id === id)
      if (index !== -1) this.state.settings.rotationCursor = (index + 1) % candidates.length
    }
    account.lastUsedAt = nowIso()
    account.updatedAt = nowIso()
    await this.save()
  }

  async markAccountUsed(id) {
    const account = this.expectAccount(id)
    account.lastUsedAt = nowIso()
    account.updatedAt = nowIso()
    await this.save()
  }

  async rememberConversation(conversationId, data) {
    if (!conversationId) return
    this.state.conversations[conversationId] = {
      conversationId,
      ...(this.state.conversations[conversationId] ?? {}),
      ...data,
      updatedAt: nowIso(),
    }
    await this.save()
  }

  async rememberRun(summary) {
    this.state.recentRuns = [summary, ...this.state.recentRuns.filter(item => item.id !== summary.id)].slice(0, 200)
    await this.save()
  }

  async patchRunSummary(id, patch) {
    const index = this.state.recentRuns.findIndex(run => run.id === id)
    if (index === -1) return false
    this.state.recentRuns[index] = withoutUndefined({ ...this.state.recentRuns[index], ...patch })
    await this.save()
    return true
  }

  runDir(id) {
    return resolve(this.runsDir, id)
  }
}

function normalizeStringArray(value) {
  if (!Array.isArray(value)) throw new Error('expected an array of strings')
  return value.map(item => String(item)).filter(Boolean).slice(0, 100)
}

function normalizeLoginMethod(value) {
  const method = String(value || 'google-oauth').trim()
  if (!['google-oauth', 'google-cloud-project'].includes(method)) {
    throw new Error('loginMethod must be google-oauth or google-cloud-project')
  }
  return method
}

function normalizeProxyMode(value) {
  const mode = String(value || 'inherit').trim()
  if (!['inherit', 'pool', 'direct', 'disabled'].includes(mode)) {
    throw new Error('proxyMode must be inherit, pool, direct, or disabled')
  }
  return mode
}

function normalizeProxyProfileId(value) {
  return String(value || '').trim()
}

function normalizeProxyProtocol(value) {
  const protocol = String(value || 'socks5').trim().toLowerCase()
  if (!['http', 'https', 'socks5', 'socks5h'].includes(protocol)) throw new Error('proxy protocol must be http, https, socks5, or socks5h')
  return protocol
}

function validateProxyFields(profile) {
  if (!profile.host) throw new Error('proxy host is required')
  if (!/^\d{1,5}$/.test(profile.port) || Number(profile.port) < 1 || Number(profile.port) > 65535) throw new Error('proxy port must be from 1 to 65535')
}

function normalizeProxyUrl(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  let url
  try { url = new URL(raw) } catch { throw new Error('proxy must be a valid URL') }
  if (!['http:', 'https:', 'socks5:', 'socks5h:'].includes(url.protocol)) {
    throw new Error('proxy protocol must be http, https, socks5, or socks5h')
  }
  if (!url.hostname || !url.port) throw new Error('proxy must include host and port')
  return url.toString()
}

function normalizeArgumentArray(value, name, rejectOwnedFlags) {
  const args = normalizeStringArray(value)
  for (const arg of args) {
    const option = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (arg === '--dangerously-skip-permissions') {
      throw new Error(`${name} cannot contain --dangerously-skip-permissions; use the explicit per-run safety gate`)
    }
    if (rejectOwnedFlags && OWNED_RUN_FLAGS.has(option)) {
      throw new Error(`${name} cannot override plugin-owned AGY flag ${option}`)
    }
    if (SENSITIVE_ARG_PATTERN.test(option)) {
      throw new Error(`${name} cannot carry credential-shaped flags; use the protected env map or a trusted wrapper configuration`)
    }
    try {
      const url = new URL(arg)
      if (url.username || url.password) {
        throw new Error(`${name} cannot carry URL credentials; use the dedicated proxy field or env map`)
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith(`${name} cannot`)) throw error
    }
  }
  return args
}

function normalizeEnv(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('env must be an object')
  const env = {}
  for (const [key, item] of Object.entries(value)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error(`invalid environment variable name: ${key}`)
    if (FORBIDDEN_ENV.has(key.toUpperCase())) {
      throw new Error(`${key} is not accepted: this plugin does not configure custom model endpoints`)
    }
    env[key] = String(item)
  }
  return env
}
