import { timingSafeEqual } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { extname, resolve } from 'node:path'
import { errorMessage, readHeader } from './utils.js'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
}

export function mountWeb(ctx, manager, store, config, uiDir) {
  const disposer = ctx.webServer.register({
    kind: 'prefix',
    path: config.routePrefix,
    handler: async (req, res) => {
      try {
        await routeRequest(req, res, manager, store, config, uiDir)
      } catch (error) {
        sendJson(res, statusOf(error), { error: errorMessage(error) })
      }
    },
  })
  ctx.effect(() => disposer, 'antigravity.webRoute')
}

async function routeRequest(req, res, manager, store, config, uiDir) {
  const url = new URL(req.url ?? config.routePrefix, 'http://localhost')
  if (url.pathname === config.routePrefix && req.method === 'GET') {
    res.writeHead(308, { location: `${config.routePrefix}/` })
    res.end()
    return
  }
  const subpath = url.pathname.slice(config.routePrefix.length) || '/'
  if (!subpath.startsWith('/')) return notFound(res)

  if (!subpath.startsWith('/api/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res)
    if (subpath === '/auth/callback' && req.method === 'GET') {
      authorize(req, config)
      const loginId = url.searchParams.get('login_id') || url.searchParams.get('loginId')
      const code = url.searchParams.get('code') || url.searchParams.get('authorization_code') || url.searchParams.get('url')
      if (!loginId || !code) return sendCallbackPage(res, false, '缺少 login_id 或授权码，请回到插件页面粘贴完整回调 URL。')
      await manager.submitLoginCode(loginId, code)
      return sendCallbackPage(res, true, '授权码已提交给官方 agy CLI，可以关闭此页面。')
    }
    const file = subpath === '/' ? 'index.html' : subpath.slice(1)
    if (!['index.html', 'styles.css', 'app.js'].includes(file)) return notFound(res)
    return sendFile(res, resolve(uiDir, file), req.method === 'HEAD')
  }

  authorize(req, config)
  noStore(res)

  if (subpath === '/api/state' && req.method === 'GET') return sendJson(res, 200, manager.publicState())
  if (subpath === '/api/usage' && req.method === 'GET') {
    const hours = Number(url.searchParams.get('hours') || 24)
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365) throw new Error('hours must be a positive number no greater than 8760')
    const sinceMs = Date.now() - hours * 60 * 60_000
    return sendJson(res, 200, manager.usageSummary({
      sinceMs,
      accountId: url.searchParams.get('accountId') || undefined,
      model: url.searchParams.get('model') || undefined,
    }))
  }
  if (subpath === '/api/proxies' && req.method === 'GET') return sendJson(res, 200, { proxies: manager.publicState().proxyProfiles })
  if (subpath === '/api/proxies' && req.method === 'POST') {
    const profile = await store.upsertProxyProfile(await readJson(req))
    return sendJson(res, 201, { proxy: manager.publicState().proxyProfiles.find(item => item.id === profile.id) })
  }
  if (subpath === '/api/settings' && req.method === 'PUT') {
    const settings = await store.updateSettings(await readJson(req))
    return sendJson(res, 200, { settings })
  }
  if (subpath === '/api/accounts' && req.method === 'POST') {
    const account = await store.upsertAccount(await readJson(req))
    return sendJson(res, 201, { account: manager.publicState().accounts.find(item => item.id === account.id) })
  }
  if (subpath === '/api/logins' && req.method === 'GET') return sendJson(res, 200, { logins: manager.listLogins() })
  if (subpath === '/api/runs' && req.method === 'GET') return sendJson(res, 200, { runs: manager.listRuns() })
  if (subpath === '/api/runs' && req.method === 'POST') {
    const body = await readJson(req)
    const run = await manager.start({
      source: 'dashboard',
      task: body.task,
      accountId: body.accountId,
      cwd: body.cwd,
      model: body.model,
      effort: body.effort,
      agent: body.agent,
      printTimeout: body.printTimeout,
      conversationId: body.conversationId,
      outputPath: body.outputPath,
      sandbox: body.sandbox,
      supervision: body.supervision ?? 'off',
      unsafeSkipPermissions: body.unsafeSkipPermissions === true,
    })
    return sendJson(res, 201, { run: manager.runSummary(run) })
  }

  const accountMatch = /^\/api\/accounts\/([^/]+)(?:\/(probe|login|quota))?$/.exec(subpath)
  if (accountMatch) {
    const id = decodeURIComponent(accountMatch[1])
    const action = accountMatch[2]
    if (!action && req.method === 'PUT') {
      const account = await store.upsertAccount(await readJson(req), id)
      return sendJson(res, 200, { account: manager.publicState().accounts.find(item => item.id === account.id) })
    }
    if (!action && req.method === 'DELETE') {
      await store.deleteAccount(id)
      return sendJson(res, 200, { deleted: id })
    }
    if (action === 'probe' && req.method === 'POST') return sendJson(res, 200, await manager.probeAccount(id))
    if (action === 'login' && req.method === 'POST') return sendJson(res, 201, { login: await manager.startLogin(id) })
    if (action === 'quota' && req.method === 'GET') return sendJson(res, 200, manager.getAccountQuota(id))
    if (action === 'quota' && req.method === 'POST') return sendJson(res, 200, await manager.refreshQuota(id))
  }

  const proxyMatch = /^\/api\/proxies\/([^/]+)(?:\/(check))?$/.exec(subpath)
  if (proxyMatch) {
    const id = decodeURIComponent(proxyMatch[1])
    const action = proxyMatch[2]
    if (!action && req.method === 'PUT') {
      const profile = await store.upsertProxyProfile(await readJson(req), id)
      return sendJson(res, 200, { proxy: manager.publicState().proxyProfiles.find(item => item.id === profile.id) })
    }
    if (!action && req.method === 'DELETE') {
      await store.deleteProxyProfile(id)
      return sendJson(res, 200, { deleted: id })
    }
    if (action === 'check' && req.method === 'POST') return sendJson(res, 200, await manager.checkProxyProfile(id))
  }

  const loginMatch = /^\/api\/logins\/([^/]+)(?:\/(events|input|callback|stop))?$/.exec(subpath)
  if (loginMatch) {
    const id = decodeURIComponent(loginMatch[1])
    const action = loginMatch[2]
    if (!action && req.method === 'GET') return sendJson(res, 200, { login: manager.loginSummary(manager.expectLogin(id)) })
    if (action === 'events' && req.method === 'GET') return sse(res, disposer => manager.subscribeLogin(id, disposer))
    if (action === 'input' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, { login: await manager.writeLogin(id, body.text ?? '') })
    }
    if (action === 'callback' && req.method === 'POST') {
      const body = await readJson(req)
      return sendJson(res, 200, { login: await manager.submitLoginCode(id, body.value ?? body.code ?? body.url ?? body.text ?? '') })
    }
    if (action === 'stop' && req.method === 'POST') return sendJson(res, 200, { login: await manager.stopLogin(id) })
  }

  const runMatch = /^\/api\/runs\/([^/]+)(?:\/(events|cancel|logs|export))?$/.exec(subpath)
  if (runMatch) {
    const id = decodeURIComponent(runMatch[1])
    const action = runMatch[2]
    if (!action && req.method === 'GET') {
      if (url.searchParams.get('wait') === 'true') {
        await manager.waitStatus(id, {
          sinceEvent: url.searchParams.get('since_event') === null ? undefined : Number(url.searchParams.get('since_event')),
          timeoutMs: url.searchParams.get('timeout_ms') === null ? undefined : Number(url.searchParams.get('timeout_ms')),
        })
      }
      return sendJson(res, 200, { run: manager.runSummary(manager.expectRun(id)) })
    }
    if (action === 'events' && req.method === 'GET') {
      const sinceEvent = url.searchParams.get('since_event') ?? req.headers['last-event-id']
      const cursor = sinceEvent === undefined ? undefined : parseEventCursor(sinceEvent)
      return sse(res, disposer => manager.subscribeRun(id, disposer, {
        sinceEvent: cursor,
      }))
    }
    if (action === 'cancel' && req.method === 'POST') return sendJson(res, 200, { run: await manager.cancel(id) })
    if (action === 'logs' && req.method === 'GET') {
      const includeToolPayloads = url.searchParams.get('includeToolPayloads') === 'true'
      const limit = Number(url.searchParams.get('limit') || 100)
      return sendJson(res, 200, await manager.logs(id, { includeToolPayloads, limit }))
    }
    if (action === 'export' && req.method === 'GET') {
      const info = await manager.createExport(id)
      res.writeHead(200, {
        'content-type': 'application/zip',
        'content-disposition': `attachment; filename="antigravity-run-${id}.zip"`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'x-log-warning': encodeURIComponent(info.warning),
      })
      const stream = await manager.openExport(id)
      stream.on('error', error => res.destroy(error))
      stream.pipe(res)
      return
    }
  }

  return methodOrNotFound(req, res)
}

function authorize(req, config) {
  const remote = req.socket?.remoteAddress || ''
  const loopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (!config.adminToken) {
    if (!loopback && config.rejectUnauthenticatedRemote) {
      const error = new Error('remote dashboard API access requires adminToken in plugin config')
      error.statusCode = 403
      throw error
    }
    return
  }
  const provided = readHeader(req, 'x-agy-admin-token') || bearerToken(req)
  if (!safeEqual(String(provided || ''), config.adminToken)) {
    const error = new Error('invalid or missing Antigravity dashboard token')
    error.statusCode = 401
    throw error
  }
}

function bearerToken(req) {
  const auth = readHeader(req, 'authorization') || ''
  return auth.startsWith('Bearer ') ? auth.slice(7) : ''
}

function safeEqual(a, b) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

async function readJson(req, maxBytes = 1024 * 1024) {
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > maxBytes) {
      const error = new Error('request body too large')
      error.statusCode = 413
      throw error
    }
    chunks.push(chunk)
  }
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    const error = new Error('invalid JSON request body')
    error.statusCode = 400
    throw error
  }
}

async function sendFile(res, path, headOnly) {
  const data = await fs.readFile(path)
  securityHeaders(res)
  res.writeHead(200, {
    'content-type': MIME[extname(path)] || 'application/octet-stream',
    'content-length': data.length,
    'cache-control': 'no-cache',
  })
  res.end(headOnly ? undefined : data)
}

function sendJson(res, status, value) {
  if (res.headersSent) return
  const body = Buffer.from(JSON.stringify(value))
  securityHeaders(res)
  noStore(res)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
  })
  res.end(body)
}

function sse(res, subscribe) {
  securityHeaders(res)
  noStore(res)
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  res.write(`data: ${JSON.stringify({ kind: 'connected', time: new Date().toISOString() })}\n\n`)
  const remove = subscribe(res)
  const keepalive = setInterval(() => res.write(': keepalive\n\n'), 15_000)
  keepalive.unref?.()
  res.once('close', () => {
    clearInterval(keepalive)
    remove?.()
  })
}

function securityHeaders(res) {
  res.setHeader('content-security-policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'")
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
  res.setHeader('x-frame-options', 'SAMEORIGIN')
}

function sendCallbackPage(res, success, message) {
  const title = success ? '授权码已提交' : '授权回调需要处理'
  const body = `<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{font:16px system-ui;margin:4rem;line-height:1.6}main{max-width:42rem;padding:2rem;border:1px solid #ddd;border-radius:12px}strong{color:${success ? '#087f5b' : '#b42318'}}</style><main><h1>${title}</h1><p><strong>${message}</strong></p><script>window.opener?.postMessage({type:'agy-auth-callback',success:${success}}, '*')</script></main>`
  const data = Buffer.from(body)
  securityHeaders(res)
  res.writeHead(success ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'content-length': data.length, 'cache-control': 'no-store' })
  res.end(data)
}

function noStore(res) {
  res.setHeader('cache-control', 'no-store')
}

function statusOf(error) {
  return Number.isInteger(error?.statusCode) ? error.statusCode : 400
}

function notFound(res) {
  sendJson(res, 404, { error: 'not found' })
}

function methodNotAllowed(res) {
  sendJson(res, 405, { error: 'method not allowed' })
}

function methodOrNotFound(req, res) {
  if (['GET', 'POST', 'PUT', 'DELETE'].includes(req.method)) return notFound(res)
  return methodNotAllowed(res)
}

function parseEventCursor(value) {
  const cursor = Number(value)
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    const error = new Error('since_event must be a non-negative safe integer')
    error.statusCode = 400
    throw error
  }
  return cursor
}
