/**
 * Value-free HTTP surface and temporary export delivery.
 * @module @deepseek-ai/dsh-antigravity-orchestrator/http
 */

import { timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { WebServer } from '@deepseek-ai/dsh-host-webserver'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createTemporaryExport } from './export.ts'
import { RunId } from './domain/ids.ts'
import type { AntigravityRuntime } from './runtime.ts'

const MAX_REQUEST_BYTES = 1_048_576

/** Register the optional dashboard prefix. */
export function mountHttp(ctx: Context, runtime: AntigravityRuntime, routePrefix: string, adminToken = ''): () => void {
  const web: WebServer | undefined = ctx.get('webServer')
  if (web === undefined) return () => {}
  return web.register({
    kind: 'prefix',
    path: routePrefix,
    handler: async (req, res) => {
      try {
        if (requiresAuthorization(req, routePrefix)) authorize(req, adminToken)
        await route(ctx, req, res, runtime, routePrefix)
      } catch (error) {
        sendJson(res, errorStatus(error), { error: errorMessage(error) })
      }
    },
  })
}

async function route(
  ctx: Context,
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AntigravityRuntime,
  prefix: string,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://localhost')
  const path = url.pathname.slice(prefix.length) || '/'
  if (path === '/' && req.method === 'GET') {
    await sendHtml(res)
    return
  }
  if (req.method === 'GET' && (path === '/app.js' || path === '/styles.css')) {
    await sendStatic(res, path)
    return
  }
  if (path === '/api/state' && req.method === 'GET') {
    sendJson(res, 200, {
      accounts: await runtime.publicAccounts(),
      settings: runtime.store.settings(),
      storage: { domain: 'antigravity_orchestrator', version: 1 },
    })
    return
  }
  if (path === '/api/accounts' && req.method === 'GET') {
    sendJson(res, 200, { accounts: await runtime.publicAccounts() })
    return
  }
  if (path === '/api/runs' && req.method === 'GET') {
    const owner = url.searchParams.get('ownerSessionId')
    if (owner === null || owner.trim().length === 0) {
      sendJson(res, 400, { error: 'ownerSessionId is required' })
      return
    }
    const ownerId = requireLiveOwner(ctx, owner)
    sendJson(res, 200, { runs: runtime.publicRuns(ownerId) })
    return
  }
  if (path === '/api/runs' && req.method === 'POST') {
    const body = await readRequestJson(req)
    const owner = (url.searchParams.get('ownerSessionId') ?? stringField(body, 'ownerSessionId', '')).trim()
    if (owner.length === 0) {
      sendJson(res, 400, { error: 'ownerSessionId is required' })
      return
    }
    requireLiveOwner(ctx, owner)
    const run = runtime.startForOwner(
      stringField(body, 'task', ''),
      owner,
      stringField(body, 'cwd', process.cwd()),
    )
    sendJson(res, 201, { runId: run.id, status: run.snapshot()?.status ?? 'starting' })
    return
  }
  if (path === '/api/usage' && req.method === 'GET') {
    sendJson(res, 200, await runtime.quota(true))
    return
  }
  const exportMatch = /^\/api\/runs\/([^/]+)\/export$/.exec(path)
  if (exportMatch !== null && req.method === 'GET') {
    const owner = url.searchParams.get('ownerSessionId')
    const rawRunId = exportMatch[1]
    if (owner === null || owner.trim().length === 0) {
      sendJson(res, 400, { error: 'ownerSessionId is required' })
      return
    }
    if (rawRunId === undefined) throw new Error('run id is missing from export route')
    const ownerId = requireLiveOwner(ctx, owner)
    const exported = await createTemporaryExport({
      store: runtime.store,
      manager: runtime.manager,
      runId: RunId(rawRunId),
      ownerSessionId: ownerId,
    })
    try {
      const body = await readFile(exported.path)
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-length': body.length,
        'content-disposition': `attachment; filename="${exported.filename}"`,
        'cache-control': 'no-store',
        'x-log-warning': encodeURIComponent(exported.warning),
      })
      res.end(body)
      await exported.complete()
    } catch (error) {
      await exported.fail()
      throw error
    }
    return
  }
  sendJson(res, 404, { error: 'not found' })
}

function authorize(req: IncomingMessage, token: string): void {
  if (token.length === 0) return
  const header = req.headers['x-agy-admin-token']
  const provided = typeof header === 'string' ? header : ''
  const left = Buffer.from(provided)
  const right = Buffer.from(token)
  if (left.length !== right.length || !timingSafeEqual(left, right)) {
    const error = new Error('invalid or missing Antigravity dashboard token')
    Object.assign(error, { statusCode: 401 })
    throw error
  }
}

function requiresAuthorization(req: IncomingMessage, prefix: string): boolean {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname.slice(prefix.length) || '/'
  return path.startsWith('/api/')
}

function requireLiveOwner(ctx: Context, owner: string): ReturnType<typeof SessionId> {
  const ownerId = SessionId(owner)
  const agents = ctx.get('agents')
  if (agents === undefined || agents.get(ownerId) === undefined) {
    const error = new Error('ownerSessionId is not a live Agent session')
    Object.assign(error, { statusCode: 403 })
    throw error
  }
  return ownerId
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(JSON.stringify(value))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(body)
}

async function sendHtml(res: ServerResponse): Promise<void> {
  const body = await readFile(resolve(import.meta.dirname, '../ui/index.html'))
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-cache',
  })
  res.end(body)
}

async function sendStatic(res: ServerResponse, path: string): Promise<void> {
  const file = path === '/app.js' ? 'app.js' : 'styles.css'
  const body = await readFile(resolve(import.meta.dirname, '../ui', file))
  res.writeHead(200, {
    'content-type': file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-cache',
  })
  res.end(body)
}

async function readRequestJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Uint8Array[] = []
  let bytes = 0
  for await (const chunk of req) {
    const buffer = Buffer.from(chunk)
    bytes += buffer.length
    if (bytes > MAX_REQUEST_BYTES) throw new Error('request body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('request body must be an object')
  }
  return value as Record<string, unknown>
}

function stringField(body: Readonly<Record<string, unknown>>, key: string, fallback: string): string {
  const value = body[key]
  if (value === undefined) return fallback
  if (typeof value !== 'string') throw new TypeError(`${key} must be a string`)
  return value
}

function errorStatus(error: unknown): number {
  if (error === null || typeof error !== 'object' || !('statusCode' in error)) return 400
  const statusCode = error.statusCode
  return typeof statusCode === 'number' && Number.isInteger(statusCode) ? statusCode : 400
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown HTTP failure'
}
