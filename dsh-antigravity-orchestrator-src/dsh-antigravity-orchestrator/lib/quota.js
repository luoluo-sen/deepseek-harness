import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import { ProxyAgent } from 'proxy-agent'
import { normalizeQuota } from './utils.js'

const USER_AGENT = 'dsh-antigravity-orchestrator/quota'
const PROJECT_ENDPOINT = 'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:loadCodeAssist'
const MODEL_ENDPOINTS = [
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:fetchAvailableModels',
  'https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
  'https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels',
]
const SUMMARY_ENDPOINTS = [
  'https://daily-cloudcode-pa.sandbox.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
  'https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary',
]
const ENDPOINT_PATHS = {
  project: '/v1internal:loadCodeAssist',
  models: '/v1internal:fetchAvailableModels',
  summary: '/v1internal:retrieveUserQuotaSummary',
}

export async function fetchAccountQuota(account, proxy, options = {}) {
  const credentials = await readOfficialCredentials(account, options)
  const token = credentials.access_token
  const endpoints = endpointSet(options.endpointBase)
  const project = await loadProject(token, proxy, options.timeoutMs, endpoints.project)
  const modelResponse = await fetchModels(token, proxy, project.projectId, options.timeoutMs, endpoints.models)
  const summary = await fetchSummary(token, proxy, project.projectId, options.timeoutMs, endpoints.summary)
  return normalizeQuota({
    status: 'ready',
    models: modelResponse.models,
    groups: summary.groups,
    summaryError: summary.error,
    subscriptionTier: project.subscriptionTier,
    projectId: project.projectId,
    fetchedAt: new Date().toISOString(),
    source: 'google-cloud-code-official-endpoint',
  })
}

function endpointSet(base) {
  const raw = String(base || '').trim()
  if (!raw) return { project: PROJECT_ENDPOINT, models: MODEL_ENDPOINTS, summary: SUMMARY_ENDPOINTS }
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('quotaEndpointBase must use http or https')
  const prefix = raw.replace(/\/+$/, '')
  return {
    project: `${prefix}${ENDPOINT_PATHS.project}`,
    models: [`${prefix}${ENDPOINT_PATHS.models}`],
    summary: [`${prefix}${ENDPOINT_PATHS.summary}`],
  }
}

function parseTokenExpirySafely(rawExpiry, fileMtimeMs = 0) {
  if (typeof rawExpiry === 'string') {
    const text = rawExpiry.trim()
    // Level 1: 美式本地时间精准匹配 (MM/DD/YYYY HH:mm:ss)
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{1,2}):(\d{1,2})$/.exec(text)
    if (match) {
      const [, month, day, year, hour, minute, second] = match
      const parsed = new Date(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second)).getTime()
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
    // Level 2: ISO 8601 备用解析
    const parsedIso = Date.parse(text)
    if (Number.isFinite(parsedIso) && parsedIso > 0) return parsedIso
  } else if (typeof rawExpiry === 'number' && Number.isFinite(rawExpiry) && rawExpiry > 0) {
    return rawExpiry < 1_000_000_000_000 ? rawExpiry * 1000 : rawExpiry
  }

  // Level 3: 致命失败下的 mtime 兜底回退 (假定 1 小时滚动期)
  if (fileMtimeMs > 0) {
    return fileMtimeMs + 3600_000
  }
  return 0
}

export async function readOfficialCredentials(account, options = {}) {
  const home = account.homeDir?.trim() || homedir()
  const candidates = [
    resolve(home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    resolve(home, '.gemini', 'antigravity', 'antigravity-oauth-token'),
    resolve(home, '.gemini', 'oauth_creds.json'),
    resolve(home, '.config', 'gemini', 'oauth_creds.json'),
  ]
  let lastError
  for (const path of candidates) {
    try {
      const [content, stat] = await Promise.all([
        fs.readFile(path, 'utf8'),
        fs.stat(path).catch(() => null),
      ])
      const raw = JSON.parse(content)

      const tokenObj = (raw.token && typeof raw.token === 'object') ? raw.token : raw
      const accessToken = tokenObj.access_token || raw.access_token

      if (typeof accessToken !== 'string' || !accessToken.trim()) {
        throw new Error('oauth credential file has no access token')
      }

      const rawExpiry = tokenObj.expiry ?? tokenObj.expiry_date ?? tokenObj.expiryDate ?? raw.expiry_date
      const expiry = parseTokenExpirySafely(rawExpiry, stat?.mtimeMs ?? 0)

      if (expiry && expiry < Date.now() + 60_000) {
        if (typeof options.refreshCredentials === 'function') {
          await options.refreshCredentials()
          return readOfficialCredentials(account, { ...options, refreshCredentials: undefined })
        }
        throw new Error('official AGY access token is expired; complete browser login again')
      }

      return {
        access_token: accessToken,
        token_type: tokenObj.token_type || raw.token_type || 'Bearer',
        expiry_date: expiry,
        source_path: path,
        raw,
      }
    } catch (error) {
      if (!lastError || /expired|access token/i.test(error.message || '')) lastError = error
    }
  }
  throw new Error(`official AGY OAuth credentials unavailable: ${lastError?.message || 'oauth_creds.json not found'}`)
}

async function loadProject(token, proxy, timeoutMs, endpoint) {
  const response = await requestJson(endpoint, token, { metadata: { ideType: 'ANTIGRAVITY' } }, proxy, timeoutMs)
  const paid = response.paidTier || {}
  const current = response.currentTier || {}
  const allowed = Array.isArray(response.allowedTiers) ? response.allowedTiers : []
  const ineligible = Array.isArray(response.ineligibleTiers) && response.ineligibleTiers.length > 0
  const subscriptionTier = paid.name || paid.id || (!ineligible ? (current.name || current.id) : (allowed.find(item => item.isDefault)?.name || allowed.find(item => item.isDefault)?.id)) || null
  return { projectId: response.cloudaicompanionProject || null, subscriptionTier }
}

async function fetchModels(token, proxy, projectId, timeoutMs, endpoints) {
  const payload = projectId ? { project: projectId } : {}
  let lastError
  for (const endpoint of endpoints) {
    let response
    try {
      response = await requestJson(endpoint, token, payload, proxy, timeoutMs, true)
    } catch (error) {
      lastError = error
      continue
    }
    const models = normalizeModels(response.models)
    if (models.length || response.models) return { models }
    lastError = new Error(`quota endpoint returned no models: ${endpoint}`)
  }
  throw lastError || new Error('quota model endpoint failed')
}

async function fetchSummary(token, proxy, projectId, timeoutMs, endpoints) {
  const payload = projectId ? { project: projectId } : {}
  let lastError
  for (const endpoint of endpoints) {
    try {
      const response = await requestJson(endpoint, token, payload, proxy, timeoutMs, true)
      if (!Array.isArray(response.groups)) return { groups: [], error: 'quota summary response did not contain groups' }
      return {
        groups: response.groups.map(group => ({
          displayName: group.displayName || '',
          description: group.description || null,
          buckets: Array.isArray(group.buckets) ? group.buckets.map(bucket => ({
            bucketId: bucket.bucketId || '',
            window: bucket.window || '',
            remainingFraction: Number(bucket.remainingFraction ?? 0),
            resetTime: bucket.resetTime || null,
            displayName: bucket.displayName || null,
            description: bucket.description || null,
          })) : [],
        })),
        error: null,
      }
    } catch (error) { lastError = error }
  }
  return { groups: [], error: lastError?.message || 'quota summary endpoint failed' }
}

function normalizeModels(rawModels) {
  if (!rawModels || typeof rawModels !== 'object') return []
  return Object.entries(rawModels).flatMap(([name, info]) => {
    const quota = info?.quotaInfo
    if (!quota || !/^(gemini|claude|gpt|image|imagen)/i.test(name)) return []
    return [{
      name,
      displayName: info.displayName || null,
      remainingPercentage: fractionToPercentage(quota.remainingFraction),
      resetTime: quota.resetTime || null,
      supportsImages: info.supportsImages ?? null,
      supportsThinking: info.supportsThinking ?? null,
      recommended: info.recommended ?? null,
    }]
  }).sort((left, right) => left.name.localeCompare(right.name))
}

function fractionToPercentage(value) {
  const fraction = Number(value)
  return Number.isFinite(fraction) ? Math.max(0, Math.min(100, Math.round(fraction * 100))) : null
}

/** Build the quota HTTP agent from the account's already-resolved proxy URL. */
export function createQuotaProxyAgent(proxy) {
  const url = String(proxy || '').trim()
  return url ? new ProxyAgent({ getProxyForUrl: () => url }) : undefined
}

function requestJson(endpoint, token, body, proxy, timeoutMs = 30_000, allowForbiddenWithoutProject = false) {
  return new Promise((resolveResponse, rejectResponse) => {
    const url = new URL(endpoint)
    const payload = Buffer.from(JSON.stringify(body))
    const agent = createQuotaProxyAgent(proxy)
    const transport = url.protocol === 'http:' ? http : https
    const request = transport.request(url, {
      method: 'POST',
      agent,
      timeout: timeoutMs,
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'content-length': payload.length,
        'user-agent': USER_AGENT,
      },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed
        try { parsed = text ? JSON.parse(text) : {} } catch { parsed = {} }
        if (response.statusCode >= 200 && response.statusCode < 300) return resolveResponse(parsed)
        if (allowForbiddenWithoutProject && response.statusCode === 403 && body.project) {
          return requestJson(endpoint, token, {}, proxy, timeoutMs, false).then(resolveResponse, rejectResponse)
        }
        const error = new Error(`quota endpoint ${response.statusCode}: ${String(parsed.error?.message || text).slice(0, 500)}`)
        error.statusCode = response.statusCode
        rejectResponse(error)
      })
    })
    request.on('timeout', () => request.destroy(new Error('quota request timed out')))
    request.on('error', rejectResponse)
    request.end(payload)
  })
}
