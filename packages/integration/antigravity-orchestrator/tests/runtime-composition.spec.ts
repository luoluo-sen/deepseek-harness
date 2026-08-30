import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Storage from '@deepseek-ai/dsh-storage'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'
import * as Plugin from '../src/index.ts'

function seams() {
  const subprocess = {
    resolveExecutable: vi.fn(async () => 'agy'),
    spawn: vi.fn(() => { throw new Error('executor must not start during boot') }),
  }
  const credentials = {
    resolve: vi.fn(async () => undefined),
    describe: vi.fn(async () => ({ configured: false, writable: true })),
  }
  const subagents = { registerProvider: vi.fn(() => () => {}) }
  const tools = { register: vi.fn(() => () => {}) }
  const agents = {}
  return { subprocess, credentials, subagents, tools, agents }
}

async function harness() {
  const ctx = new Context()
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const facility = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', facility)
  ctx.provide('storageDomain', facility)
  const services = seams()
  ctx.provide('subprocess', services.subprocess as never)
  ctx.provide('credentials', services.credentials as never)
  ctx.provide('subagents', services.subagents as never)
  ctx.provide('tools', services.tools as never)
  ctx.provide('agents', services.agents as never)
  return { ctx, services }
}

describe('runtime composition and HMR', () => {
  it('loads the package entry over the real Storage Domain and disposes every contribution', async () => {
    const h = await harness()
    await Plugin.apply(h.ctx, { routePrefix: '/agy-test', quotaMode: 'disabled' })
    const runtime = h.ctx.get('antigravityRuntime')!
    expect(h.services.subagents.registerProvider).toHaveBeenCalledOnce()
    expect(h.services.tools.register).toHaveBeenCalledTimes(3)
    expect(h.ctx.antigravityStore.settings().quotaMode).toBe('disabled')
    const injections: IndexInjection[] = []
    h.ctx.emit('webserver/index-inject', injections)
    expect(injections).toContainEqual({
      kind: 'global',
      name: '__DSH_ANTIGRAVITY_ROUTE__',
      value: '/agy-test',
    })
    const counts = runtime.manager.resourceCounts()
    expect(counts.runs).toBe(0)
    expect(counts.executions).toBe(0)
    expect(counts.waiters).toBe(0)
    await h.ctx.fiber.dispose()
    expect(h.ctx.get('antigravityRuntime')).toBeUndefined()
    expect(h.ctx.get('antigravityStore')).toBeUndefined()
    expect(h.services.subagents.registerProvider.mock.results[0]?.value).toBeTypeOf('function')
  })
})
