#!/usr/bin/env node

import { createServer } from 'node:http'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fetchAccountQuota } from '../lib/quota.js'

const temp = await mkdtemp(resolve(tmpdir(), 'dsh-agy-quota-e2e-'))
const credentialDir = resolve(temp, '.gemini')
await mkdir(credentialDir, { recursive: true })
await writeFile(resolve(credentialDir, 'oauth_creds.json'), JSON.stringify({
  access_token: 'E2E_ACCESS_TOKEN',
  expiry_date: Date.now() + 3_600_000,
}))

const requests = []
const server = createServer(async (req, res) => {
  const body = await readBody(req)
  requests.push({ path: req.url, authorization: req.headers.authorization, body })
  res.setHeader('content-type', 'application/json')
  if (req.url === '/v1internal:loadCodeAssist') {
    return respond(res, 200, { cloudaicompanionProject: 'e2e-project', currentTier: { name: 'Free' } })
  }
  if (req.url === '/v1internal:fetchAvailableModels') {
    return respond(res, 200, {
      models: {
        'gemini-e2e-pro': { displayName: 'Gemini E2E Pro', quotaInfo: { remainingFraction: 0.73, resetTime: '2030-01-01T00:00:00Z' }, supportsThinking: true },
        'internal-only': { quotaInfo: { remainingFraction: 0.01 } },
      },
    })
  }
  if (req.url === '/v1internal:retrieveUserQuotaSummary') {
    return respond(res, 200, { groups: [{ displayName: 'Daily', buckets: [{ bucketId: 'daily', window: '24h', remainingFraction: 0.42, resetTime: '2030-01-01T00:00:00Z' }] }] })
  }
  respond(res, 404, { error: { message: 'not found' } })
})

function respond(res, status, value) {
  res.statusCode = status
  res.end(JSON.stringify(value))
}

function readBody(req) {
  return new Promise(resolveBody => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      try { resolveBody(text ? JSON.parse(text) : {}) } catch { resolveBody({}) }
    })
  })
}

await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen))
const address = server.address()
const base = `http://127.0.0.1:${address.port}`

try {
  const quota = await fetchAccountQuota({ homeDir: temp }, '', { endpointBase: base, timeoutMs: 5_000 })
  if (quota.status !== 'ready') throw new Error(`unexpected quota status: ${quota.status}`)
  if (quota.models.length !== 1 || quota.models[0].remainingPercentage !== 73) throw new Error('model quota normalization failed')
  if (quota.groups[0].buckets[0].remainingPercentage !== 42) throw new Error('summary quota normalization failed')
  if (quota.projectId !== 'e2e-project' || quota.subscriptionTier !== 'Free') throw new Error('project/tier normalization failed')
  if (JSON.stringify(quota).includes('E2E_ACCESS_TOKEN')) throw new Error('access token crossed the quota result boundary')
  const expected = ['/v1internal:loadCodeAssist', '/v1internal:fetchAvailableModels', '/v1internal:retrieveUserQuotaSummary']
  if (JSON.stringify(requests.map(item => item.path)) !== JSON.stringify(expected)) throw new Error(`unexpected endpoint order: ${JSON.stringify(requests)}`)
  if (!requests.every(item => item.authorization === 'Bearer E2E_ACCESS_TOKEN')) throw new Error('authorization header was not sent to official endpoints')
  console.log(JSON.stringify({ ok: true, models: quota.models.length, remaining: quota.models[0].remainingPercentage, summary: quota.groups[0].buckets[0].remainingPercentage }))
} finally {
  server.close()
  await rm(temp, { recursive: true, force: true })
}
