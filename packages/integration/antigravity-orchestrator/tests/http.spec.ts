import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import * as Plugin from '../src/index.ts'

interface TestResponse {
  headers: Record<string, unknown>
  status: number
  body: Uint8Array
  writeHead(status: number, headers: Record<string, unknown>): void
  end(body?: Uint8Array): void
}

type RouteHandler = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>

interface TestWebServer {
  route: { handler: RouteHandler } | undefined
  register(route: { handler: RouteHandler }): () => void
}

function response(): TestResponse {
  return {
    headers: {},
    status: 0,
    body: Uint8Array.from([]),
    writeHead(status: number, headers: Record<string, unknown>) {
      this.status = status
      this.headers = headers
    },
    end(body?: Uint8Array) { this.body = body ?? Uint8Array.from([]) },
  }
}

async function harness(token = '') {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const seams = {
    subprocess: { resolveExecutable: vi.fn(async () => 'agy'), spawn: vi.fn() },
    credentials: {
      resolve: vi.fn(async () => undefined),
      describe: vi.fn(async () => ({ configured: false, writable: true })),
    },
    subagents: { registerProvider: vi.fn(() => () => {}) },
    tools: { register: vi.fn(() => () => {}) },
    agents: {
      get: vi.fn((id: { toString(): string }) => id.toString() === 'owner-http' ? {} : undefined),
    },
  }
  for (const [name, value] of Object.entries(seams)) ctx.provide(name, value as never)
  const web: TestWebServer = {
    route: undefined,
    register: vi.fn((registered: { handler: RouteHandler }) => {
      web.route = registered
      return () => {}
    }),
  }
  ctx.provide('webServer', web as never)
  await Plugin.apply(ctx, { routePrefix: '/agy', adminToken: token })
  return { ctx, web }
}

function registeredHandler(web: TestWebServer): RouteHandler {
  if (web.route === undefined) throw new Error('HTTP route was not registered')
  return web.route.handler
}

describe('HTTP public surface', () => {
  it('serves the complete dashboard document at the mounted root', async () => {
    const h = await harness()
    const output = response()
    await registeredHandler(h.web)(
      { url: '/agy/', method: 'GET', headers: {} } as IncomingMessage,
      output as unknown as ServerResponse,
    )
    expect(output.status).toBe(200)
    const html = Buffer.from(output.body).toString('utf8')
    expect(html).toContain('<title>Antigravity 控制面</title>')
    expect(html).toContain('id="run-form"')
    expect(html).toContain('id="storage-health"')
    await h.ctx.fiber.dispose()
  })

  it('serves value-free state and rejects a missing admin token', async () => {
    const h = await harness('admin-secret')
    const handler = registeredHandler(h.web)
    const page = response()
    await handler(
      { url: '/agy/', method: 'GET', headers: {} } as IncomingMessage,
      page as unknown as ServerResponse,
    )
    expect(page.status).toBe(200)
    const denied = response()
    await handler(
      { url: '/agy/api/state', method: 'GET', headers: {} } as IncomingMessage,
      denied as unknown as ServerResponse,
    )
    expect(denied.status).toBe(401)

    const allowed = response()
    await handler(
      {
        url: '/agy/api/state',
        method: 'GET',
        headers: { 'x-agy-admin-token': 'admin-secret' },
      } as unknown as IncomingMessage,
      allowed as unknown as ServerResponse,
    )
    expect(allowed.status).toBe(200)
    const body: unknown = JSON.parse(Buffer.from(allowed.body).toString('utf8'))
    expect(body).toMatchObject({ storage: { domain: 'antigravity_orchestrator', version: 1 } })
    expect(JSON.stringify(body)).not.toContain('token')
    await h.ctx.fiber.dispose()
  })

  it('accepts owner identity in the POST body used by the dashboard form', async () => {
    const h = await harness()
    const run = { id: 'run-http', snapshot: () => ({ status: 'starting' }) }
    const startForOwner = vi.fn(() => run as never)
    h.ctx.antigravityRuntime.startForOwner = startForOwner
    const request = {
      url: '/agy/api/runs',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ ownerSessionId: 'owner-http', task: 'run', cwd: 'C:/workspace' }))
      },
    }
    const output = response()
    await registeredHandler(h.web)(request as unknown as IncomingMessage, output as unknown as ServerResponse)
    expect(output.status).toBe(201)
    expect(startForOwner).toHaveBeenCalledWith('run', 'owner-http', 'C:/workspace')
    await h.ctx.fiber.dispose()
  })

  it('rejects a request that names a non-live owner session', async () => {
    const h = await harness()
    const output = response()
    await registeredHandler(h.web)(
      { url: '/agy/api/runs?ownerSessionId=owner-other', method: 'GET', headers: {} } as IncomingMessage,
      output as unknown as ServerResponse,
    )
    expect(output.status).toBe(403)
    await h.ctx.fiber.dispose()
  })
})
