import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'

export const PLUGIN_ID = 'dsh-antigravity-orchestrator'
export const VERSION = '0.6.10'

const ANSI_PATTERN = /[\u001B\u009B][[\]()#;?]*(?:(?:(?:[a-zA-Z\d]*(?:;[-a-zA-Z\d\/#&.:=?%@~_]+)*)?\u0007)|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g
const SECRET_KEY_PATTERN = /(authorization|cookie|password|passwd|secret|token|api[_-]?key|credential)/i
const SAFE_USAGE_COUNT_KEYS = new Set([
  'input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens',
  'inputTokens', 'outputTokens', 'thinkingTokens', 'cacheReadTokens', 'totalTokens', 'nonThinkingOutputTokens',
])

export function defaultStateDir() {
  const base = process.env.DSH_HOME?.trim() || resolve(homedir(), '.dsh')
  return resolve(base, 'antigravity-orchestrator')
}

export function normalizeRoutePrefix(value) {
  const raw = String(value || '/agy').trim()
  if (!raw.startsWith('/')) throw new TypeError('routePrefix must start with /')
  if (raw === '/') throw new TypeError('routePrefix cannot claim the web root')
  const normalized = raw.replace(/\/+$/, '')
  if (!/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/-]+$/.test(normalized)) {
    throw new TypeError('routePrefix contains unsupported URL characters')
  }
  return normalized
}

export function slug(value, fallback = 'item') {
  const result = String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  return result || fallback
}

export function stripAnsi(value) {
  return String(value ?? '').replace(ANSI_PATTERN, '')
}

export function boundedText(value, max = 4000) {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n… [truncated ${text.length - max} chars]`
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}

export function nowIso() {
  return new Date().toISOString()
}

export function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error('aborted'))
  return new Promise((resolveSleep, reject) => {
    const timer = setTimeout(resolveSleep, ms)
    timer.unref?.()
    if (signal) {
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(signal.reason ?? new Error('aborted'))
      }, { once: true })
    }
  })
}

export function parseDurationMs(value, fallbackMs = 30 * 60_000) {
  const text = String(value ?? '').trim().toLowerCase()
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(text)
  if (!match) return fallbackMs
  const amount = Number(match[1])
  const factors = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }
  const result = amount * factors[match[2]]
  return Number.isFinite(result) && result > 0 ? Math.floor(result) : fallbackMs
}

export function isPathInside(root, candidate) {
  const base = resolve(root)
  const target = resolve(candidate)
  const rel = relative(base, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

export function assertAllowedCwd(requested, parentCwd, config) {
  const cwd = resolve(requested || parentCwd || process.cwd())
  if (config.allowArbitraryCwd) return cwd
  const roots = []
  if (parentCwd) roots.push(resolve(parentCwd))
  for (const root of config.allowedRoots ?? []) roots.push(resolve(root))
  if (roots.some(root => isPathInside(root, cwd))) return cwd
  throw new Error(`cwd is outside the authorized workspace roots: ${cwd}`)
}

export function redactProxy(proxy) {
  if (!proxy) return ''
  try {
    const url = new URL(proxy)
    if (url.username || url.password) {
      url.username = url.username ? '***' : ''
      url.password = url.password ? '***' : ''
    }
    return url.toString()
  } catch {
    return '<configured>'
  }
}

export function proxyProfileUrl(profile) {
  if (!profile) return ''
  const auth = profile.username
    ? `${encodeURIComponent(profile.username)}:${encodeURIComponent(profile.password || '')}@`
    : ''
  return `${profile.protocol || 'socks5'}://${auth}${profile.host}:${profile.port}`
}

export function effectiveProxy(account, defaultProxy = '', proxyProfiles = [], defaultProxyProfileId = '') {
  if (account.proxyMode === 'disabled') return ''
  if (account.proxyMode === 'pool') {
    return proxyProfileUrl(proxyProfiles.find(profile => profile.id === account.proxyProfileId && profile.enabled !== false))
  }
  if (account.proxyMode === 'inherit') {
    const selected = proxyProfiles.find(profile => profile.id === defaultProxyProfileId && profile.enabled !== false)
    return proxyProfileUrl(selected) || String(defaultProxy || '').trim()
  }
  return String(account.proxy?.trim() || '').trim()
}

export function parseProxyUrl(proxy) {
  const raw = String(proxy || '').trim()
  if (!raw) return { configured: false, protocol: 'socks5', host: '', port: '', username: '', passwordConfigured: false }
  try {
    const url = new URL(raw)
    const protocol = url.protocol.replace(/:$/, '').toLowerCase()
    return {
      configured: true,
      protocol: ['http', 'https', 'socks5', 'socks5h'].includes(protocol) ? protocol : 'socks5',
      host: url.hostname,
      port: url.port,
      username: url.username ? decodeURIComponent(url.username) : '',
      passwordConfigured: Boolean(url.password),
    }
  } catch {
    return { configured: true, protocol: 'socks5', host: '', port: '', username: '', passwordConfigured: true }
  }
}

export function accountEnvironment(account, defaultProxy = '', proxyProfiles = [], defaultProxyProfileId = '') {
  if (process.env.GOOGLE_GEMINI_BASE_URL?.trim()) {
    throw new Error('ambient GOOGLE_GEMINI_BASE_URL is not accepted: Antigravity runs must use the official CLI endpoint configuration')
  }
  const env = { ...(account.env ?? {}) }
  if (Object.keys(env).some(key => key.toUpperCase() === 'GOOGLE_GEMINI_BASE_URL')) {
    throw new Error('GOOGLE_GEMINI_BASE_URL is not accepted: Antigravity runs must use the official CLI endpoint configuration')
  }
  const home = account.homeDir?.trim()
  if (home) {
    env.HOME = home
    env.USERPROFILE = home
    env.XDG_CONFIG_HOME = resolve(home, '.config')
    env.XDG_CACHE_HOME = resolve(home, '.cache')
  }
  const proxy = effectiveProxy(account, defaultProxy, proxyProfiles, defaultProxyProfileId)
  if (proxy) {
    env.HTTP_PROXY = proxy
    env.HTTPS_PROXY = proxy
    env.ALL_PROXY = proxy
    env.http_proxy = proxy
    env.https_proxy = proxy
    env.all_proxy = proxy
    const noProxy = env.NO_PROXY || env.no_proxy || '127.0.0.1,localhost,::1'
    env.NO_PROXY = noProxy
    env.no_proxy = noProxy
  }
  return env
}

export function normalizeAuthorizationInput(value) {
  const raw = String(value ?? '').trim()
  if (!raw) throw new Error('authorization code or callback URL is required')
  let candidate = raw
  try {
    const parsedJson = JSON.parse(raw)
    if (parsedJson && typeof parsedJson === 'object') {
      candidate = parsedJson.code || parsedJson.authorization_code || parsedJson.url || raw
    }
  } catch {}
  if (/^https?:\/\//i.test(candidate)) {
    const url = new URL(candidate)
    candidate = url.searchParams.get('code') || url.searchParams.get('authorization_code') || url.hash.replace(/^#/, '')
  }
  candidate = String(candidate).trim().replace(/^code=/i, '').trim()
  if (!candidate || candidate.length > 4096) throw new Error('authorization code is empty or too long')
  return candidate
}

export function publicProxyProfile(profile, isDefault = false) {
  return withoutUndefined({
    id: profile.id,
    label: profile.label,
    enabled: profile.enabled !== false,
    protocol: profile.protocol,
    host: profile.host,
    port: profile.port,
    username: profile.username || '',
    passwordConfigured: Boolean(profile.password),
    health: profile.health || { status: 'unknown' },
    isDefault,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  })
}

export function normalizeQuota(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const models = Array.isArray(value.models) ? value.models.map(model => {
    const remaining = Number(model?.remainingPercentage)
    return withoutUndefined({
      name: String(model?.name || '').trim(),
      displayName: model?.displayName ?? null,
      remainingPercentage: Number.isFinite(remaining) ? Math.max(0, Math.min(100, Math.round(remaining))) : null,
      resetTime: model?.resetTime ?? null,
      supportsImages: model?.supportsImages ?? null,
      supportsThinking: model?.supportsThinking ?? null,
      recommended: model?.recommended ?? null,
    })
  }).filter(model => model.name) : []
  const groups = Array.isArray(value.groups) ? value.groups.map(group => withoutUndefined({
    displayName: String(group?.displayName || '').trim(),
    description: group?.description ?? null,
    buckets: Array.isArray(group?.buckets) ? group.buckets.map(bucket => {
      const remaining = Number(bucket?.remainingFraction)
      const percentage = bucket?.remainingPercentage === undefined
        ? (Number.isFinite(remaining) ? Math.max(0, Math.min(100, Math.round(remaining * 100))) : null)
        : Number(bucket.remainingPercentage)
      return withoutUndefined({
        bucketId: String(bucket?.bucketId || '').trim(),
        window: bucket?.window ?? null,
        remainingPercentage: Number.isFinite(percentage) ? Math.max(0, Math.min(100, Math.round(percentage))) : null,
        resetTime: bucket?.resetTime ?? null,
        displayName: bucket?.displayName ?? null,
        description: bucket?.description ?? null,
      })
    }) : [],
  })) : []
  return withoutUndefined({
    status: String(value.status || (models.length || groups.length ? 'ready' : 'unknown')),
    fetchedAt: value.fetchedAt ?? null,
    source: value.source ?? null,
    subscriptionTier: value.subscriptionTier ?? null,
    projectId: value.projectId ?? null,
    models,
    groups,
    summaryError: value.summaryError ?? null,
    error: value.error ?? null,
  })
}

export function publicQuota(value) {
  return normalizeQuota(value)
}

export function publicAccount(account, activeRuns = 0, defaultProxy = '', proxyProfiles = [], defaultProxyProfileId = '') {
  const envKeys = Object.keys(account.env ?? {}).sort()
  const proxy = effectiveProxy(account, defaultProxy, proxyProfiles, defaultProxyProfileId)
  return withoutUndefined({
    id: account.id,
    label: account.label,
    enabled: account.enabled !== false,
    command: account.command || 'agy',
    commandArgs: [...(account.commandArgs ?? [])],
    loginArgs: [...(account.loginArgs ?? [])],
    runArgs: [...(account.runArgs ?? [])],
    homeDir: account.homeDir || '',
    proxy: redactProxy(proxy),
    proxyConfigured: Boolean(proxy),
    proxyMode: account.proxyMode || (account.proxy?.trim() ? 'direct' : 'inherit'),
    proxySource: account.proxyMode === 'disabled' ? 'disabled' : account.proxyMode === 'pool' ? 'pool' : (account.proxy?.trim() ? 'account' : (proxy ? 'global' : 'none')),
    proxyProfileId: account.proxyProfileId || '',
    proxyDetails: parseProxyUrl(proxy),
    envKeys,
    defaultModel: account.defaultModel || '',
    defaultEffort: account.defaultEffort || '',
    defaultAgent: account.defaultAgent || '',
    loginMethod: account.loginMethod || 'google-oauth',
    models: [...(account.models ?? [])],
    agents: [...(account.agents ?? [])],
    quota: publicQuota(account.quota),
    health: account.health ?? { status: 'unknown' },
    lastUsedAt: account.lastUsedAt ?? null,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    activeRuns,
    isolationNote: account.homeDir
      ? 'HOME/config directories are isolated; the native OS keyring may still be shared by the CLI.'
      : 'Uses the host user profile and native OS keyring.',
  })
}

export function sanitizeForModel(value, options = {}, depth = 0) {
  const { maxString = 3000, includeToolPayloads = false } = options
  if (depth > 8) return '[depth limit]'
  if (value === null || value === undefined) return value
  if (typeof value === 'string') return boundedText(stripAnsi(value), maxString)
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) return value.slice(0, 100).map(item => sanitizeForModel(item, options, depth + 1))
  if (typeof value !== 'object') return String(value)
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (SECRET_KEY_PATTERN.test(key) && !(SAFE_USAGE_COUNT_KEYS.has(key) && typeof item === 'number')) {
      out[key] = '[redacted]'
      continue
    }
    if (!includeToolPayloads && key === 'parameters') {
      out[key] = '[hidden; set include_tool_payloads=true to inspect]'
      continue
    }
    if (!includeToolPayloads && key === 'output') {
      out[key] = '[hidden; set include_tool_payloads=true to inspect]'
      continue
    }
    out[key] = sanitizeForModel(item, options, depth + 1)
  }
  return out
}

export function stableHash(value) {
  return createHash('sha256').update(String(value)).digest('hex')
}

export function maskToken(token) {
  if (!token) return ''
  if (token.length < 8) return '********'
  return `${token.slice(0, 3)}…${token.slice(-3)}`
}

export function readHeader(req, name) {
  const value = req.headers[String(name).toLowerCase()]
  return Array.isArray(value) ? value[0] : value
}

export function textBlocksToString(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw new Error('Antigravity task requires at least one text block')
  }
  const text = blocks
    .filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
  if (!text) throw new Error('Antigravity task must contain non-empty text')
  return text
}

export function urlSafeRunId(value) {
  const id = String(value ?? '')
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) throw new Error('invalid run id')
  return id
}

/**
 * Remove undefined properties and array items before values cross DSH tool
 * boundaries. JSON.stringify drops object properties but DSH validates the
 * original object, so cleaning must happen before registration output.
 */
export function withoutUndefined(value) {
  if (Array.isArray(value)) {
    const items = []
    for (const item of value) {
      const cleaned = withoutUndefined(item)
      if (cleaned !== undefined) items.push(cleaned)
    }
    return items
  }
  if (value && typeof value === 'object') {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return value
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue
      out[key] = withoutUndefined(item)
    }
    return out
  }
  return value
}

export function json(value) {
  return JSON.stringify(value, null, 2)
}
